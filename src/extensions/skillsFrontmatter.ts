import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceConfig } from "../config.js";
import { isSubpath, type PathGuard } from "../guard.js";
import { redactPathsInText, type PathRedactions } from "../pathLabels.js";
import { hasSecretValue } from "../redact.js";
import { workspaceIdForRoot } from "../workspaceCatalog.js";

export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
export const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
export const MAX_POLICY_BYTES = 64 * 1024;
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const GLOBAL_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/;
export const PRIVATE_NAME = /^(?:node_modules|credentials(?:[._@-]|$)|secrets?(?:[._@-]|$)|id_(?:rsa|ed25519)(?:[._@-]|$))|\.(?:key|pem|p12|pfx|kdbx)$/i;
export const GLOBAL_CACHE_NAME = /^(?:__pycache__|venv|dist|build|coverage)$/i;
export const GLOBAL_CACHE_EXT = /\.(?:pyc|pyo)$/i;
export const GLOBAL_SKIPPED_MEDIA_EXT = /\.(?:mp4|mov|webm|mkv|avi|mp3|wav|ogg|woff2?|ttf|otf|pdf|zip)$/i;
export const UTF8 = { fatal: true, ignoreBOM: true };

export type CatalogConfig = Pick<WorkspaceConfig,
  "allowedRoots" | "blockedGlobs" | "contextDir" | "exposeAbsolutePaths" | "skillCatalogFile" | "skillsDir">;

export type SkillScope = "global" | "workspace";

export interface SkillManifestEntry {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: Array<{ uri: string; digest: string; size: number }>;
}

export interface SkillCatalogWarning {
  directory: string;
  reason: string;
}

export type SkillResource = { text: string; mimeType: string } | { blob: string; mimeType: string };

export interface PublishedFile {
  subpath: string;
  uri: string;
  digest: string;
  bytes: Buffer;
  resource: SkillResource;
}

export interface PublishedEntry {
  scope: SkillScope;
  workspaceRoot?: string;
  directory: string;
  manifest: SkillManifestEntry;
  files: Map<string, PublishedFile>;
}

export function decodeUtf8(bytes: Buffer): string {
  return new TextDecoder("utf-8", UTF8).decode(bytes);
}

export function readRegularFile(filename: string, limit: number, operatorFile = false): Buffer {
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

function parseSimpleYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlFrontmatterBlock(text: string): { fields: Record<string, unknown>; body: string } | undefined {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  if (match[1].length > 16 * 1024) throw new Error("SKILL.md frontmatter exceeds 16 KiB");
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
  return { fields: value, body: text.slice(match[0].length) };
}

function parseFrontmatter(text: string, directoryName: string): SkillManifestEntry["frontmatter"] {
  const parsed = parseYamlFrontmatterBlock(text);
  if (!parsed) throw new Error("SKILL.md needs bounded YAML frontmatter");
  const { name, description } = parsed.fields;
  if (typeof name !== "string" || name !== directoryName || name.length > 64 || !SKILL_NAME.test(name) ||
      typeof description !== "string" || !description.trim() || [...description].length > 1024) {
    throw new Error("Skill frontmatter must describe the matching skill directory");
  }
  return parsed.fields as SkillManifestEntry["frontmatter"];
}

function fallbackDescription(body: string, fallback: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^#+\s*/, "").trim();
    if (!cleaned) continue;
    const chars = [...cleaned];
    return chars.length > 240 ? chars.slice(0, 240).join("") + "…" : cleaned;
  }
  return fallback;
}

function parseGlobalFrontmatter(text: string, directoryName: string): SkillManifestEntry["frontmatter"] {
  const parsed = parseYamlFrontmatterBlock(text);
  const fields: Record<string, unknown> = parsed ? { ...parsed.fields } : {};
  const rawName = typeof fields.name === "string" ? fields.name.trim() : "";
  const name = rawName && rawName.length <= 64 && GLOBAL_SKILL_NAME.test(rawName) ? rawName : directoryName;
  if (!GLOBAL_SKILL_NAME.test(name)) throw new Error("Unsupported skill name");
  const rawDesc = typeof fields.description === "string" ? fields.description.trim() : "";
  const description = rawDesc
    ? ([...rawDesc].length > 1024 ? [...rawDesc].slice(0, 1024).join("") : rawDesc)
    : fallbackDescription(parsed ? parsed.body : text, name);
  fields.name = name;
  fields.description = description;
  return fields as SkillManifestEntry["frontmatter"];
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
  const text = decodeUtf8(bytes);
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

export function snapshotEntry(
  config: CatalogConfig, guard: PathGuard, pathLabels: PathRedactions,
  workspaceRoot: string, directory: string, catalogBudget: number
): { entry: PublishedEntry; used: number; absDirectory: string } {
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
  return { entry: { scope: "workspace", workspaceRoot: root, directory, manifest, files }, used, absDirectory };
}

export function snapshotGlobalSkill(
  absSkillsDir: string, directoryName: string, pathLabels: PathRedactions, catalogBudget: number
): { entry: PublishedEntry; used: number } {
  if (!GLOBAL_SKILL_NAME.test(directoryName)) throw new Error("Unsupported skill directory name");
  const absDirectory = path.join(absSkillsDir, directoryName);
  const dirStat = fs.lstatSync(absDirectory);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || fs.realpathSync.native(absDirectory) !== absDirectory) {
    throw new Error("Skill directories must not contain links");
  }

  const rawFiles = new Map<string, Omit<PublishedFile, "uri">>();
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
        if (child.name.startsWith(".") || PRIVATE_NAME.test(child.name) || GLOBAL_CACHE_NAME.test(child.name)) continue;
        if (!child.isDirectory() && (GLOBAL_CACHE_EXT.test(child.name) || GLOBAL_SKIPPED_MEDIA_EXT.test(child.name))) continue;
        const subpath = subdir ? subdir + "/" + child.name : child.name;
        if (!SAFE_SEGMENT.test(child.name) || subpath.length > 512) throw new Error("Unsupported skill file path");
        if (child.isDirectory()) { visit(subpath, depth + 1); continue; }
        if (!child.isFile() || rawFiles.size >= MAX_SKILL_FILES) throw new Error("Unsupported file or skill file count exceeds limit");
        const filename = path.join(absDirectory, subpath);
        if (fs.realpathSync.native(filename) !== filename) throw new Error("Skill files must not contain links");
        const bytes = readRegularFile(filename, budget - used);
        if (fs.realpathSync.native(filename) !== filename) throw new Error("Skill source changed while publishing");
        const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        rawFiles.set(subpath, { subpath, digest, bytes, resource: readResource(bytes, filename, pathLabels) });
        used += bytes.length;
      }
    } finally {
      directoryHandle.closeSync();
    }
  };
  visit("", 0);
  const skillFile = rawFiles.get("SKILL.md");
  if (!skillFile || !("text" in skillFile.resource)) throw new Error("Global skill requires SKILL.md");
  const frontmatter = parseGlobalFrontmatter(skillFile.resource.text, directoryName);
  const prefix = `skill://future-worker/global/${frontmatter.name}/`;
  const files = new Map<string, PublishedFile>();
  for (const [subpath, item] of rawFiles.entries()) {
    files.set(subpath, { ...item, uri: prefix + subpath });
  }
  const manifest: SkillManifestEntry = {
    uri: prefix + "SKILL.md",
    frontmatter,
    resources: [...files.values()].sort((a, b) => a.subpath.localeCompare(b.subpath))
      .map(({ uri, digest, bytes }) => ({ uri, digest, size: bytes.length }))
  };
  return { entry: { scope: "global", directory: directoryName, manifest, files }, used };
}
