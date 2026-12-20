import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText, type PathRedactions } from "../pathLabels.js";
import { hasSecretValue } from "../redact.js";
import { workspaceIdForRoot } from "../workspaceCatalog.js";

const MAX_SKILL_FILES = 512;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
const MAX_POLICY_BYTES = 64 * 1024;
const PAGE_SIZE = 4;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PRIVATE_NAME = /^(?:node_modules|credentials(?:[._-]|$)|secrets?(?:[._-]|$)|id_(?:rsa|ed25519)(?:[._-]|$))|\.(?:key|pem|p12|pfx|kdbx)$/i;
const UTF8 = { fatal: true, ignoreBOM: true };
type CatalogConfig = Pick<WorkspaceConfig,
  "allowedRoots" | "blockedGlobs" | "contextDir" | "exposeAbsolutePaths" | "geminiProfile" | "skillCatalogFile">;
const catalogPolicy = z.strictObject({
  version: z.literal(1),
  skills: z.array(z.strictObject({
    workspaceRoot: z.string().min(1).max(4096),
    directory: z.string().min(1).max(512)
  })).max(32)
});

export interface SkillManifestEntry {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: Array<{ uri: string; digest: string; size: number }>;
}

export type SkillResource = { text: string; mimeType: string } | { blob: string; mimeType: string };

interface PublishedFile {
  subpath: string;
  uri: string;
  digest: string;
  bytes: Buffer;
  resource: SkillResource;
}

interface PublishedEntry {
  workspaceRoot: string;
  directory: string;
  manifest: SkillManifestEntry;
  files: Map<string, PublishedFile>;
}

interface LoadPublishedSkillOptions {
  name: string;
  path?: string;
  source?: string;
  subpath?: string;
  maxBytes: number;
  listFiles?: boolean;
}

interface LoadedPublishedSkill {
  skill: { name: string; description: string; source: "workspace"; path: string };
  bytes: number;
  totalBytes: number;
  truncated: boolean;
  text: string;
  resource: { uri: string; digest: string; mime_type: string; blob?: string };
  files?: Array<{ path: string; uri: string; digest: string; size: number; mime_type: string }>;
}

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", UTF8).decode(bytes);
}

function readRegularFile(filename: string, limit: number, operatorFile = false): Buffer {
  const before = fs.lstatSync(filename);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit ||
      (operatorFile && process.platform !== "win32" && (before.uid !== process.getuid?.() || (before.mode & 0o077) !== 0))) {
    throw new Error("Invalid file type, ownership, or size");
  }
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    const sameFile = (stat: fs.Stats) => stat.isFile() && before.dev === stat.dev && before.ino === stat.ino &&
      before.size === stat.size && before.mtimeMs === stat.mtimeMs && before.ctimeMs === stat.ctimeMs && stat.nlink === 1;
    if (!sameFile(opened)) throw new Error("File changed while opening");
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== opened.size || !sameFile(fs.fstatSync(fd)) || !sameFile(fs.lstatSync(filename))) {
      throw new Error("File changed while publishing");
    }
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function readPolicy(config: CatalogConfig, filename: string): z.infer<typeof catalogPolicy> {
  try {
    if (!path.isAbsolute(filename)) throw new Error();
    const canonical = path.join(fs.realpathSync.native(path.dirname(filename)), path.basename(filename));
    if (config.allowedRoots.some((root) => isSubpath(canonical, root))) throw new Error();
    return catalogPolicy.parse(JSON.parse(decode(readRegularFile(canonical, MAX_POLICY_BYTES, true))));
  } catch {
    throw new WorkspaceError("Skill catalog must be an owner-only version 1 JSON regular file outside all registered workspaces.");
  }
}

function parseSimpleYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseFrontmatter(text: string, directoryName: string): SkillManifestEntry["frontmatter"] {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match || match[1].length > 16 * 1024) throw new Error("SKILL.md needs bounded YAML frontmatter");
  const value: Record<string, unknown> = {};
  const lines = match[1].split(/\r?\n/);
  let currentBlockKey: string | undefined;
  let blockLines: string[] = [];
  const flushBlock = () => {
    if (currentBlockKey) {
      value[currentBlockKey] = blockLines.join("\n").trim();
      currentBlockKey = undefined;
      blockLines = [];
    }
  };
  for (const line of lines) {
    if (currentBlockKey) {
      if (/^[ \t]+/.test(line) || line.trim() === "") {
        blockLines.push(line.replace(/^[ \t]{1,2}/, ""));
        continue;
      }
      flushBlock();
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, rest] = kv;
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      currentBlockKey = key;
      blockLines = [];
    } else {
      value[key] = parseSimpleYamlScalar(rest);
    }
  }
  flushBlock();

  const { name, description } = value;
  if (typeof name !== "string" || name !== directoryName || name.length > 64 || !SKILL_NAME.test(name) ||
      typeof description !== "string" || !description.trim() || [...description].length > 1024) {
    throw new Error("Skill frontmatter must describe the matching skill directory");
  }
  return value as SkillManifestEntry["frontmatter"];
}

function readResource(bytes: Buffer, filename: string, pathLabels: PathRedactions): SkillResource {
  const ext = path.extname(filename).toLowerCase();
  const binMimes: Record<string, [string, string]> = {
    ".png": ["image/png", "89504e470d0a1a0a"],
    ".jpg": ["image/jpeg", "ffd8ff"],
    ".jpeg": ["image/jpeg", "ffd8ff"],
    ".gif": ["image/gif", "47494638"]
  };
  const bin = binMimes[ext];
  if (bin) {
    const [mimeType, hex] = bin;
    if (!bytes.subarray(0, hex.length / 2).equals(Buffer.from(hex, "hex"))) throw new Error("Image asset is malformed");
    const literal = bytes.toString("latin1");
    if (hasSecretValue(literal) || redactPathsInText(literal, pathLabels) !== literal) throw new Error("Asset contains private content");
    return { blob: bytes.toString("base64"), mimeType };
  }
  const text = decode(bytes);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || hasSecretValue(text) ||
      redactPathsInText(text, pathLabels) !== text) {
    throw new Error("Skill contains private or unsupported content");
  }
  const textMimes: Record<string, string> = {
    ".md": "text/markdown",
    ".json": "application/json",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".csv": "text/csv"
  };
  return { text, mimeType: textMimes[ext] ?? "text/plain" };
}

function snapshotEntry(
  config: CatalogConfig, guard: PathGuard, pathLabels: PathRedactions,
  workspaceRoot: string, directory: string, catalogBudget: number
): { entry: PublishedEntry; used: number } {
  if (!path.isAbsolute(workspaceRoot)) throw new Error("Expected an absolute workspace root");
  const root = fs.realpathSync.native(workspaceRoot);
  if (!config.allowedRoots.includes(root)) throw new Error("Workspace is not registered");
  const segments = directory.split("/");
  const name = segments[segments.length - 1];
  if (!SKILL_NAME.test(name) || name.length > 64 || !segments.every((part, index) =>
    SAFE_SEGMENT.test(part) || (index === 0 && segments[1] === "skills" && [".codex", ".agents"].includes(part))
  )) throw new Error("Expected a literal skill directory in the workspace");

  const absDirectory = path.join(root, ...segments);
  const contextDir = config.contextDir.replace(/^\.\//, "").replace(/\/$/, "");
  const sharedRoots = config.allowedRoots.filter((other) => root !== other && isSubpath(other, root));
  const assertRelativePath = (rel: string): void => {
    guard.assertNotBlocked(rel);
    const abs = path.join(root, rel);
    if (rel === contextDir || rel.startsWith(contextDir + "/") || sharedRoots.some((other) => isSubpath(abs, other))) {
      throw new Error("Skill source crosses a protected workspace boundary");
    }
  };
  let checked = root;
  for (const part of segments) {
    checked = path.join(checked, part);
    assertRelativePath(path.relative(root, checked));
    if (!fs.lstatSync(checked).isDirectory() || fs.realpathSync.native(checked) !== checked) {
      throw new Error("Skill directories must not contain links");
    }
  }

  const prefix = `skill://future-worker/workspaces/${workspaceIdForRoot(root)}/${name}/`;
  const files = new Map<string, PublishedFile>();
  const budget = Math.min(MAX_SKILL_BYTES, catalogBudget);
  let used = 0;
  let visited = 0;
  const visit = (subdir: string, depth: number): void => {
    if (depth > 16) throw new Error("Skill directory exceeds depth limit");
    const absSubdir = path.join(absDirectory, subdir);
    if (fs.realpathSync.native(absSubdir) !== absSubdir) throw new Error("Skill directories must not contain links");
    const directoryHandle = fs.opendirSync(absSubdir);
    try {
      for (let child = directoryHandle.readSync(); child; child = directoryHandle.readSync()) {
        if (++visited > MAX_SKILL_FILES * 4) throw new Error("Skill directory exceeds entry limit");
        if (child.name.startsWith(".") || PRIVATE_NAME.test(child.name)) continue;
        const subpath = subdir ? subdir + "/" + child.name : child.name;
        if (!SAFE_SEGMENT.test(child.name) || subpath.length > 512) throw new Error("Unsupported skill file path");
        const rel = directory + "/" + subpath;
        assertRelativePath(rel);
        if (child.isDirectory()) { visit(subpath, depth + 1); continue; }
        if (!child.isFile() || files.size >= MAX_SKILL_FILES) throw new Error("Unsupported file or skill file count exceeds limit");
        const filename = path.join(root, rel);
        if (fs.realpathSync.native(filename) !== filename) throw new Error("Skill files must not contain links");
        const bytes = readRegularFile(filename, budget - used);
        if (fs.realpathSync.native(filename) !== filename) throw new Error("Skill source changed while publishing");
        const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        files.set(subpath, { subpath, uri: prefix + subpath, digest, bytes, resource: readResource(bytes, filename, pathLabels) });
        used += bytes.length;
      }
    } finally {
      directoryHandle.closeSync();
    }
  };
  visit("", 0);
  const skillFile = files.get("SKILL.md");
  if (!skillFile || !("text" in skillFile.resource)) throw new Error("Published skill requires SKILL.md");
  const manifest = {
    uri: skillFile.uri,
    frontmatter: parseFrontmatter(skillFile.resource.text, name),
    resources: [...files.values()].sort((a, b) => a.subpath.localeCompare(b.subpath))
      .map(({ uri, digest, bytes }) => ({ uri, digest, size: bytes.length }))
  };
  return { entry: { workspaceRoot: root, directory, manifest, files }, used };
}

export class PublishedSkills {
  constructor(private readonly entries: readonly PublishedEntry[] = []) {}

  get size(): number { return this.entries.length; }

  forWorkspace(workspace: Pick<Workspace, "root">): PublishedSkills {
    return new PublishedSkills(this.entries.filter((entry) => entry.workspaceRoot === workspace.root));
  }

  summaries() {
    return this.entries.map(({ manifest: { uri, frontmatter: { name, description } } }) => ({ uri, name, description }));
  }

  list(cursor?: string): { skills: SkillManifestEntry[]; nextCursor?: string } {
    const start = cursor === undefined ? 0 : Number(cursor);
    if (cursor !== undefined && (!/^[1-9][0-9]{0,2}$/.test(cursor) || start % PAGE_SIZE !== 0 || start >= this.entries.length)) {
      throw new WorkspaceError("Unknown skill catalog cursor");
    }
    const end = start + PAGE_SIZE;
    return {
      skills: this.entries.slice(start, end).map((entry) => structuredClone(entry.manifest)),
      ...(end < this.entries.length ? { nextCursor: String(end) } : {})
    };
  }

  get(uri: string): SkillManifestEntry | undefined {
    const match = this.entries.find((entry) => entry.manifest.uri === uri);
    return match ? structuredClone(match.manifest) : undefined;
  }

  read(uri: string): SkillResource | undefined {
    for (const entry of this.entries) {
      const prefix = entry.manifest.uri.slice(0, -"SKILL.md".length);
      if (!uri.startsWith(prefix)) continue;
      const resource = entry.files.get(uri.slice(prefix.length))?.resource;
      if (resource) return { ...resource };
    }
    return undefined;
  }

  load(workspace: Workspace, options: LoadPublishedSkillOptions): LoadedPublishedSkill {
    if (options.source && options.source !== "workspace") throw new WorkspaceError("Published skills use workspace source.");
    const entry = this.entries.find((candidate) => candidate.workspaceRoot === workspace.root &&
      candidate.manifest.frontmatter.name === options.name.trim() &&
      (!options.path || options.path.trim() === `$WORKSPACE/${candidate.directory}/SKILL.md`));
    if (!entry) throw new WorkspaceError("Published skill not found in this workspace.");
    const file = entry.files.get(options.subpath ?? "SKILL.md");
    if (!file) throw new WorkspaceError("Published skill resource not found.");
    const wanted = file.bytes.subarray(0, options.maxBytes);
    if ("blob" in file.resource && wanted.length !== file.bytes.length) {
      throw new WorkspaceError("Published binary skill asset exceeds max_bytes. Use the MCP resource URI instead.");
    }
    const text = "text" in file.resource
      ? new TextDecoder("utf-8", UTF8).decode(wanted, { stream: wanted.length < file.bytes.length })
      : "Binary supporting file.";
    const bytes = "text" in file.resource ? Buffer.byteLength(text) : wanted.length;
    return {
      skill: {
        name: entry.manifest.frontmatter.name,
        description: entry.manifest.frontmatter.description,
        source: "workspace",
        path: `$WORKSPACE/${entry.directory}/${file.subpath}`
      },
      text,
      bytes,
      totalBytes: file.bytes.length,
      truncated: bytes !== file.bytes.length,
      resource: {
        uri: file.uri,
        digest: file.digest,
        mime_type: file.resource.mimeType,
        ...("blob" in file.resource ? { blob: file.resource.blob } : {})
      },
      ...(options.listFiles ? {
        files: entry.manifest.resources.map((resource) => {
          const path = resource.uri.slice(entry.manifest.uri.length - "SKILL.md".length);
          return { path, ...resource, mime_type: entry.files.get(path)!.resource.mimeType };
        })
      } : {})
    };
  }
}

const publishedCatalogs = new WeakMap<CatalogConfig, PublishedSkills>();
const emptyCatalog = new PublishedSkills();

export function loadPublishedSkills(config: CatalogConfig, workspace?: Pick<Workspace, "root">): PublishedSkills {
  if (!config.skillCatalogFile) return emptyCatalog;
  let catalog = publishedCatalogs.get(config);
  if (!catalog) {
    const policy = readPolicy(config, config.skillCatalogFile);
    const guard = new PathGuard(config as WorkspaceConfig);
    const labels = pathRedactions(config as WorkspaceConfig);
    const entries: PublishedEntry[] = [];
    let remaining = MAX_CATALOG_BYTES;
    for (const [index, item] of policy.skills.entries()) {
      try {
        const { entry, used } = snapshotEntry(config, guard, labels, item.workspaceRoot, item.directory, remaining);
        if (entries.some((previous) => previous.manifest.uri === entry.manifest.uri)) throw new Error("Duplicate skill");
        remaining -= used;
        entries.push(entry);
      } catch {
        throw new WorkspaceError(`Skill catalog entry ${index + 1} has an invalid workspace, path, file, or frontmatter.`);
      }
    }
    catalog = new PublishedSkills(entries.sort((a, b) => a.manifest.uri.localeCompare(b.manifest.uri)));
    publishedCatalogs.set(config, catalog);
  }
  return workspace ? catalog.forWorkspace(workspace) : catalog;
}
