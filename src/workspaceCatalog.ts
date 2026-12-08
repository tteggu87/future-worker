import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export interface WorkspaceCatalogEntry {
  key: string;
  name: string;
  root: string;
}

export interface WorkspaceProject {
  workspace_id: string;
  alias?: string;
  name: string;
  root: string;
}

const CATALOG_LIMIT_BYTES = 256 * 1024;
const CATALOG_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export function workspaceIdForRoot(realRoot: string): string {
  return `ws_${createHash("sha256").update(realRoot).digest("hex").slice(0, 24)}`;
}

export function loadWorkspaceCatalog(filename: string, allowedRoots: readonly string[]): WorkspaceCatalogEntry[] {
  const file = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  let text: string;
  try {
    const metadata = fs.fstatSync(file);
    if (!metadata.isFile() || metadata.size > CATALOG_LIMIT_BYTES) throw new Error("Workspace catalog must be a file up to 256 KiB.");
    const bytes = Buffer.alloc(CATALOG_LIMIT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(file, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > CATALOG_LIMIT_BYTES) throw new Error("Workspace catalog exceeds 256 KiB.");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    fs.closeSync(file);
  }

  const keys = new Set<string>();
  const roots = new Set<string>();
  const catalog: WorkspaceCatalogEntry[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const [key, name, rawRoot, ...extra] = line.split("\t");
    const invalid = (reason: string) => new Error(`Invalid workspace catalog row ${index + 1}: ${reason}.`);
    if (!CATALOG_KEY.test(key) || !name?.trim() || name.length > 128 || CONTROL_CHARS.test(name) ||
        !rawRoot || CONTROL_CHARS.test(rawRoot) || !path.isAbsolute(rawRoot) || extra.length) {
      throw invalid("expected project key, display name, and absolute root separated by tabs");
    }
    let root: string;
    try {
      root = fs.realpathSync.native(rawRoot);
      if (!fs.statSync(root).isDirectory()) throw invalid("root is not a directory");
    } catch {
      throw invalid("root directory is unavailable");
    }
    if (!allowedRoots.includes(root)) throw invalid("root is not explicitly allowed");
    if (keys.has(key.toLowerCase())) throw invalid("duplicate project key");
    if (roots.has(root)) throw invalid("duplicate root");
    keys.add(key.toLowerCase());
    roots.add(root);
    catalog.push({ key, name: name.trim(), root });
  }
  return catalog;
}

export function workspaceProjects(
  allowedRoots: readonly string[],
  catalog: readonly WorkspaceCatalogEntry[] = []
): WorkspaceProject[] {
  const metadata = new Map(catalog.map((entry) => [entry.root, entry]));
  const counts = new Map<string, number>();
  for (const root of allowedRoots) {
    const entry = metadata.get(root);
    const key = (entry?.key ?? path.basename(root).trim()).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return allowedRoots.map((root) => {
    const entry = metadata.get(root);
    const name = entry?.name ?? (path.basename(root) || "Workspace");
    const basename = path.basename(root).trim().toLowerCase();
    const alias = entry?.key ?? (basename && !CONTROL_CHARS.test(basename) && counts.get(basename) === 1 ? basename : undefined);
    return { workspace_id: workspaceIdForRoot(root), ...(alias ? { alias } : {}), name, root };
  });
}
