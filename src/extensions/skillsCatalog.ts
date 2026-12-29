import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { pathRedactions } from "../pathLabels.js";
import {
  GLOBAL_CACHE_EXT,
  GLOBAL_CACHE_NAME,
  GLOBAL_SKILL_NAME,
  MAX_CATALOG_BYTES,
  MAX_POLICY_BYTES,
  MAX_SKILL_FILES,
  PRIVATE_NAME,
  UTF8,
  decodeUtf8,
  readRegularFile,
  snapshotEntry,
  snapshotGlobalSkill,
  type CatalogConfig,
  type PublishedEntry,
  type SkillCatalogWarning,
  type SkillManifestEntry,
  type SkillResource,
  type SkillScope
} from "./skillsFrontmatter.js";
import { resolveSkillMatch } from "./skillsMatcher.js";

export type { SkillCatalogWarning, SkillManifestEntry, SkillResource, SkillScope };

const MAX_CACHE_ENTRIES = 64;
const PAGE_SIZE = 4;

const catalogPolicy = z.strictObject({
  version: z.literal(1),
  skills: z.array(z.strictObject({
    workspaceRoot: z.string().min(1).max(4096),
    directory: z.string().min(1).max(512)
  })).max(32).default([]),
  globalAllowlist: z.array(z.string().regex(GLOBAL_SKILL_NAME)).max(64).optional()
});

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

function readPolicy(config: CatalogConfig, filename: string): z.infer<typeof catalogPolicy> {
  try {
    if (!path.isAbsolute(filename)) throw new Error();
    const canonical = path.join(fs.realpathSync.native(path.dirname(filename)), path.basename(filename));
    if (config.allowedRoots.some((root) => isSubpath(canonical, root))) throw new Error();
    return catalogPolicy.parse(JSON.parse(decodeUtf8(readRegularFile(canonical, MAX_POLICY_BYTES, true))));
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
