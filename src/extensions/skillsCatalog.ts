import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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
const MAX_CACHE_ENTRIES = 64;
const PAGE_SIZE = 4;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GLOBAL_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/;
const PRIVATE_NAME = /^(?:node_modules|credentials(?:[._@-]|$)|secrets?(?:[._@-]|$)|id_(?:rsa|ed25519)(?:[._@-]|$))|\.(?:key|pem|p12|pfx|kdbx)$/i;
const GLOBAL_CACHE_NAME = /^(?:__pycache__|venv|dist|build|coverage)$/i;
const GLOBAL_CACHE_EXT = /\.(?:pyc|pyo)$/i;
const GLOBAL_SKIPPED_MEDIA_EXT = /\.(?:mp4|mov|webm|mkv|avi|mp3|wav|ogg|woff2?|ttf|otf|pdf|zip)$/i;
const UTF8 = { fatal: true, ignoreBOM: true };

type CatalogConfig = Pick<WorkspaceConfig,
  "allowedRoots" | "blockedGlobs" | "contextDir" | "exposeAbsolutePaths" | "geminiProfile" | "skillCatalogFile" | "skillsDir">;

const catalogPolicy = z.strictObject({
  version: z.literal(1),
  skills: z.array(z.strictObject({
    workspaceRoot: z.string().min(1).max(4096),
    directory: z.string().min(1).max(512)
  })).max(32).default([]),
  globalAllowlist: z.array(z.string().regex(GLOBAL_SKILL_NAME)).max(64).optional()
});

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

interface PublishedFile {
  subpath: string;
  uri: string;
  digest: string;
  bytes: Buffer;
  resource: SkillResource;
}

interface PublishedEntry {
  scope: SkillScope;
  workspaceRoot?: string;
  directory: string;
  manifest: SkillManifestEntry;
  files: Map<string, PublishedFile>;
}

interface LoadPublishedSkillOptions {
  name: string;
  path?: string;
  source?: SkillScope;
  subpath?: string;
  maxBytes: number;
  listFiles?: boolean;
}

export interface LoadedPublishedSkill {
  skill: {
    name: string;
    description: string;
    source: SkillScope;
    path: string;
    directory: string;
    has_scripts?: boolean;
  };
  match_kind: "exact" | "fuzzy";
  requested_name?: string;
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

export function resolveSkillsDir(rawDir: string, allowedRoots: readonly string[] = []): string {
  try {
    if (!path.isAbsolute(rawDir)) throw new Error("Skills directory must be an absolute path.");
    const stat = fs.lstatSync(rawDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Skills directory must be a real directory.");
    const real = fs.realpathSync.native(rawDir);
    if (real === path.parse(real).root) throw new Error("Skills directory cannot be the filesystem root.");
    try {
      const homeReal = fs.realpathSync.native(os.homedir());
      if (isSubpath(homeReal, real)) {
        throw new Error("Skills directory cannot be the home directory or an ancestor of it.");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("home directory")) throw error;
    }
    if (allowedRoots.some((root) => isSubpath(real, root) || isSubpath(root, real))) {
      throw new Error("Skills directory must be separate from registered workspaces.");
    }
    return real;
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError(error instanceof Error ? error.message : "Skills directory is unavailable.");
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

function snapshotGlobalSkill(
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

function normalizeSkillQuery(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
}

function compactSkillQuery(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function skillTokens(value: string): string[] {
  return value.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function formatAmbiguousError(query: string, matches: readonly PublishedEntry[]): WorkspaceError {
  const list = matches.slice(0, 8)
    .map((m) => `${m.manifest.frontmatter.name} [${m.scope}] (${m.manifest.frontmatter.description})`)
    .join("; ");
  const uniqueNames = new Set(matches.map((m) => m.manifest.frontmatter.name.toLowerCase()));
  const hint = uniqueNames.size === 1
    ? 'Specify workspace_id or source ("workspace" or "global") to disambiguate.'
    : "Specify the exact skill name.";
  return new WorkspaceError(`Multiple skills match "${query}": ${list}. ${hint}`);
}

function resolveSkillMatch(
  candidates: readonly PublishedEntry[],
  rawQuery: string
): { entry: PublishedEntry; matchKind: "exact" | "fuzzy" } {
  const query = rawQuery.trim();
  const queryLower = query.toLowerCase();

  // 1. Exact name match (case-insensitive)
  const exact = candidates.filter((c) => c.manifest.frontmatter.name.toLowerCase() === queryLower);
  if (exact.length === 1) return { entry: exact[0], matchKind: "exact" };
  if (exact.length > 1) throw formatAmbiguousError(query, exact);

  const queryNorm = normalizeSkillQuery(query);
  const queryCompact = compactSkillQuery(query);

  // 2. Normalized exact match (e.g. visual_qa -> visual-qa, "visual qa" -> visual-qa)
  const normalized = candidates.filter((c) => {
    const name = c.manifest.frontmatter.name;
    return normalizeSkillQuery(name) === queryNorm || (queryCompact.length > 0 && compactSkillQuery(name) === queryCompact);
  });
  if (normalized.length === 1) return { entry: normalized[0], matchKind: "fuzzy" };
  if (normalized.length > 1) throw formatAmbiguousError(query, normalized);

  // 3a. Hyphen-delimited suffix or prefix match (e.g. frontend-design -> gemini-frontend-design)
  if (queryNorm.length >= 2) {
    const boundary = candidates.filter((c) => {
      const norm = normalizeSkillQuery(c.manifest.frontmatter.name);
      return norm.endsWith("-" + queryNorm) || norm.startsWith(queryNorm + "-");
    });
    if (boundary.length === 1) return { entry: boundary[0], matchKind: "fuzzy" };
    if (boundary.length > 1) throw formatAmbiguousError(query, boundary);
  }

  // 3b. All query tokens match skill name tokens (exact or prefix)
  const qTokens = skillTokens(query);
  if (queryNorm.length >= 2 && qTokens.length > 0) {
    const tokenMatches = candidates.filter((c) => {
      const cTokens = skillTokens(c.manifest.frontmatter.name);
      return qTokens.every((qt) => cTokens.some((ct) => ct === qt || (qt.length >= 3 && ct.startsWith(qt))));
    });
    if (tokenMatches.length === 1) return { entry: tokenMatches[0], matchKind: "fuzzy" };
    if (tokenMatches.length > 1) throw formatAmbiguousError(query, tokenMatches);
  }

  // 3c. Substring match on compact name
  if (queryCompact.length >= 3) {
    const subMatches = candidates.filter((c) => compactSkillQuery(c.manifest.frontmatter.name).includes(queryCompact));
    if (subMatches.length === 1) return { entry: subMatches[0], matchKind: "fuzzy" };
    if (subMatches.length > 1) throw formatAmbiguousError(query, subMatches);
  }

  // 4. Typo fallback via Levenshtein distance
  if (queryNorm.length >= 4) {
    const maxDist = queryNorm.length >= 7 ? 2 : 1;
    let bestDist = maxDist + 1;
    let best: PublishedEntry[] = [];
    for (const candidate of candidates) {
      const dist = levenshtein(normalizeSkillQuery(candidate.manifest.frontmatter.name), queryNorm);
      if (dist < bestDist) {
        bestDist = dist;
        best = [candidate];
      } else if (dist === bestDist && dist <= maxDist) {
        best.push(candidate);
      }
    }
    if (best.length === 1) return { entry: best[0], matchKind: "fuzzy" };
    if (best.length > 1) throw formatAmbiguousError(query, best);
  }

  const available = candidates.slice(0, 20).map((c) => c.manifest.frontmatter.name).join(", ");
  throw new WorkspaceError(
    available
      ? `Skill "${query}" not found. Available skills: ${available}.`
      : `Skill "${query}" not found. No skills are currently available.`
  );
}

export class PublishedSkills {
  constructor(
    private readonly entries: readonly PublishedEntry[] = [],
    public readonly warnings: readonly SkillCatalogWarning[] = []
  ) {}

  get size(): number { return this.entries.length; }

  forWorkspace(workspace: Pick<Workspace, "root">): PublishedSkills {
    return new PublishedSkills(
      this.entries.filter((entry) => entry.scope === "workspace" && entry.workspaceRoot === workspace.root),
      this.warnings
    );
  }

  forGlobal(): PublishedSkills {
    return new PublishedSkills(
      this.entries.filter((entry) => entry.scope === "global"),
      this.warnings
    );
  }

  forScope(workspace?: Pick<Workspace, "root">): PublishedSkills {
    const wsEntries = workspace
      ? this.entries.filter((entry) => entry.scope === "workspace" && entry.workspaceRoot === workspace.root)
      : [];
    const wsNames = new Set(wsEntries.map((entry) => entry.manifest.frontmatter.name.toLowerCase()));
    const globalEntries = this.entries.filter(
      (entry) => entry.scope === "global" && !wsNames.has(entry.manifest.frontmatter.name.toLowerCase())
    );
    const merged = [...wsEntries, ...globalEntries].sort((a, b) =>
      a.manifest.frontmatter.name.localeCompare(b.manifest.frontmatter.name)
    );
    return new PublishedSkills(merged, this.warnings);
  }

  summaries() {
    return this.entries.map(({ scope, manifest: { uri, frontmatter: { name, description } } }) => ({
      uri, name, description, scope
    }));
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

  load(workspace: Workspace | undefined, options: LoadPublishedSkillOptions): LoadedPublishedSkill {
    const scoped = this.forScope(workspace).entries.filter((candidate) => {
      if (options.source && candidate.scope !== options.source) return false;
      if (options.path) {
        const expected = candidate.scope === "global"
          ? `$SKILLS/${candidate.directory}/SKILL.md`
          : `$WORKSPACE/${candidate.directory}/SKILL.md`;
        if (options.path.trim() !== expected) return false;
      }
      return true;
    });
    const { entry, matchKind } = resolveSkillMatch(scoped, options.name);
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
    const hasScripts = [...entry.files.keys()].some((key) => key.startsWith("scripts/"));
    const virtualPath = entry.scope === "global"
      ? `$SKILLS/${entry.directory}/${file.subpath}`
      : `$WORKSPACE/${entry.directory}/${file.subpath}`;
    return {
      skill: {
        name: entry.manifest.frontmatter.name,
        description: entry.manifest.frontmatter.description,
        source: entry.scope,
        path: virtualPath,
        directory: entry.directory,
        ...(hasScripts ? { has_scripts: true } : {})
      },
      match_kind: matchKind,
      ...(matchKind === "fuzzy" ? { requested_name: options.name.trim() } : {}),
      bytes,
      totalBytes: file.bytes.length,
      truncated: bytes !== file.bytes.length,
      text,
      resource: {
        uri: file.uri,
        digest: file.digest,
        mime_type: file.resource.mimeType,
        ...("blob" in file.resource ? { blob: file.resource.blob } : {})
      },
      ...(options.listFiles ? {
        files: entry.manifest.resources.map((resource) => {
          const relPath = resource.uri.slice(entry.manifest.uri.length - "SKILL.md".length);
          return { path: relPath, ...resource, mime_type: entry.files.get(relPath)!.resource.mimeType };
        })
      } : {})
    };
  }
}

function statSignature(absPath: string): string {
  try {
    const stat = fs.lstatSync(absPath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
  } catch {
    return "missing";
  }
}

function directoryTreeSignature(absDir: string): string | undefined {
  const hash = createHash("sha256");
  let visited = 0;
  let truncated = false;
  const walk = (currentAbs: string, relPrefix: string, depth: number): void => {
    if (truncated) return;
    if (depth > 16 || visited > MAX_SKILL_FILES * 8) {
      truncated = true;
      return;
    }
    let names: string[];
    try {
      names = fs.readdirSync(currentAbs).sort();
    } catch {
      hash.update(`${relPrefix}|unreadable\n`);
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || PRIVATE_NAME.test(name) || GLOBAL_CACHE_NAME.test(name)) continue;
      const childAbs = path.join(currentAbs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(childAbs, { bigint: true });
      } catch {
        continue;
      }
      if (++visited > MAX_SKILL_FILES * 8) {
        truncated = true;
        break;
      }
      if (stat.isDirectory()) {
        hash.update(`d|${rel}|${stat.dev}:${stat.ino}:${stat.mtimeNs}\n`);
        walk(childAbs, rel, depth + 1);
      } else if (stat.isFile()) {
        if (GLOBAL_CACHE_EXT.test(name)) continue;
        hash.update(`f|${rel}|${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`);
      }
    }
  };
  hash.update(`root|${statSignature(absDir)}\n`);
  walk(absDir, "", 0);
  return truncated ? undefined : hash.digest("hex");
}

interface CachedCatalog {
  signature: string;
  catalog: PublishedSkills;
  watchedWorkspaceDirs: string[];
}

const catalogCache = new Map<string, CachedCatalog>();
const emptyCatalog = new PublishedSkills();

function computeCatalogSignature(
  config: CatalogConfig,
  resolvedSkillsDir: string | undefined,
  watchedWorkspaceDirs: readonly string[]
): string | undefined {
  const hash = createHash("sha256");
  if (config.skillCatalogFile) {
    hash.update(`policy|${config.skillCatalogFile}|${statSignature(config.skillCatalogFile)}\n`);
    for (const dir of watchedWorkspaceDirs) {
      const dirSig = directoryTreeSignature(dir);
      if (dirSig === undefined) return undefined;
      hash.update(`wsdir|${dir}|${dirSig}\n`);
    }
  }
  if (resolvedSkillsDir) {
    const skillsSig = directoryTreeSignature(resolvedSkillsDir);
    if (skillsSig === undefined) return undefined;
    hash.update(`skillsdir|${resolvedSkillsDir}|${skillsSig}\n`);
  }
  return hash.digest("hex");
}

export function loadPublishedSkills(config: CatalogConfig, workspace?: Pick<Workspace, "root">): PublishedSkills {
  if (!config.skillCatalogFile && !config.skillsDir) return emptyCatalog;
  const warnings: SkillCatalogWarning[] = [];
  let resolvedSkillsDir: string | undefined;
  if (config.skillsDir) {
    try {
      resolvedSkillsDir = resolveSkillsDir(config.skillsDir, config.allowedRoots);
    } catch (error) {
      warnings.push({
        directory: "[skills]",
        reason: error instanceof Error ? error.message : "Skills directory is unavailable."
      });
    }
  }
  const cacheKey = JSON.stringify([config.skillCatalogFile ?? "", resolvedSkillsDir ?? config.skillsDir ?? "", ...config.allowedRoots]);
  const cached = catalogCache.get(cacheKey);
  if (cached) {
    const currentSignature = computeCatalogSignature(config, resolvedSkillsDir, cached.watchedWorkspaceDirs);
    if (currentSignature !== undefined && currentSignature === cached.signature) {
      return workspace ? cached.catalog.forScope(workspace) : cached.catalog;
    }
  }

  const guard = new PathGuard(config as WorkspaceConfig);
  const labels = pathRedactions({
    allowedRoots: config.allowedRoots,
    skillsDir: resolvedSkillsDir ?? config.skillsDir
  });
  const entries: PublishedEntry[] = [];
  const watchedWorkspaceDirs: string[] = [];
  let remaining = MAX_CATALOG_BYTES;

  let globalAllowlist: Set<string> | undefined;
  if (config.skillCatalogFile) {
    const policy = readPolicy(config, config.skillCatalogFile);
    if (policy.globalAllowlist !== undefined) {
      globalAllowlist = new Set(policy.globalAllowlist.map((name) => name.toLowerCase()));
    }
    for (const [index, item] of policy.skills.entries()) {
      try {
        const { entry, used, absDirectory } = snapshotEntry(config, guard, labels, item.workspaceRoot, item.directory, remaining);
        if (entries.some((previous) => previous.manifest.uri === entry.manifest.uri)) throw new Error("Duplicate skill");
        remaining -= used;
        entries.push(entry);
        watchedWorkspaceDirs.push(absDirectory);
      } catch {
        throw new WorkspaceError(`Skill catalog entry ${index + 1} has an invalid workspace, path, file, or frontmatter.`);
      }
    }
  }

  const globalSigBefore = resolvedSkillsDir ? directoryTreeSignature(resolvedSkillsDir) : undefined;
  if (resolvedSkillsDir) {
    const globalNames = new Set<string>();
    const children = fs.readdirSync(resolvedSkillsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (child.name.startsWith(".") || PRIVATE_NAME.test(child.name) || GLOBAL_CACHE_NAME.test(child.name)) continue;
      if (!child.isDirectory()) continue;
      if (globalAllowlist !== undefined && !globalAllowlist.has(child.name.toLowerCase())) continue;
      const skillMdPath = path.join(resolvedSkillsDir, child.name, "SKILL.md");
      let hasSkillMd = false;
      try {
        const stat = fs.lstatSync(skillMdPath);
        hasSkillMd = stat.isFile() && !stat.isSymbolicLink();
      } catch {
        hasSkillMd = false;
      }
      if (!hasSkillMd) continue;
      try {
        const { entry, used } = snapshotGlobalSkill(resolvedSkillsDir, child.name, labels, remaining);
        const key = entry.manifest.frontmatter.name.toLowerCase();
        if (globalNames.has(key)) {
          warnings.push({ directory: child.name, reason: `Duplicate global skill name "${entry.manifest.frontmatter.name}"` });
          continue;
        }
        globalNames.add(key);
        remaining -= used;
        entries.push(entry);
      } catch (error) {
        warnings.push({
          directory: child.name,
          reason: error instanceof Error ? error.message : "Invalid global skill"
        });
      }
    }
  }

  const catalog = new PublishedSkills(
    entries.sort((a, b) => a.manifest.uri.localeCompare(b.manifest.uri)),
    warnings
  );
  const globalConsistent = !resolvedSkillsDir || (globalSigBefore !== undefined && globalSigBefore === directoryTreeSignature(resolvedSkillsDir));
  const signature = globalConsistent ? computeCatalogSignature(config, resolvedSkillsDir, watchedWorkspaceDirs) : undefined;
  if (signature !== undefined) {
    if (catalogCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }
    catalogCache.set(cacheKey, { signature, catalog, watchedWorkspaceDirs });
  }
  return workspace ? catalog.forScope(workspace) : catalog;
}
