import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { minimatch } from "minimatch";
import type { WorkspaceConfig } from "./config.js";
import { expandHome } from "./config.js";
import { workspaceIdForRoot } from "./workspaceCatalog.js";

export { workspaceIdForRoot } from "./workspaceCatalog.js";

export interface Workspace {
  id: string;
  root: string;
  openedAt: string;
}

export class WorkspaceRegistry {
  private readonly workspaces = new Map<string, Workspace>();

  findByRoot(root: string): Workspace | undefined {
    return [...this.workspaces.values()].find((workspace) => workspace.root === root);
  }

  get(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  register(workspace: Workspace): Workspace {
    const existing = this.workspaces.get(workspace.id);
    if (existing) return existing;
    this.workspaces.set(workspace.id, workspace);
    return workspace;
  }
}

export class WorkspaceError extends Error {
  constructor(message: string, readonly failureKind?: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export const CodexProError = WorkspaceError;
export type CodexProError = WorkspaceError;

export function isSubpath(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function normalizeRelPath(relPath: string): string {
  const normalized = relPath.split(path.sep).join("/");
  if (normalized === "") return ".";
  return normalized;
}

export function displayPath(absPath: string, root: string): string {
  const rel = path.relative(root, absPath) || ".";
  return normalizeRelPath(rel);
}

function maybeRealpath(existingPath: string): string | undefined {
  try {
    return fs.realpathSync.native(existingPath);
  } catch {
    return undefined;
  }
}

function isDirectory(existingPath: string): boolean {
  try {
    return fs.statSync(existingPath).isDirectory();
  } catch {
    return false;
  }
}

function closestExistingParent(absPath: string): string {
  let current = path.resolve(absPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export class WorkspaceManager {
  private readonly workspaces = new Map<string, Workspace>();
  private selectedWorkspaceId?: string;

  constructor(
    private readonly config: WorkspaceConfig,
    private readonly registry = new WorkspaceRegistry()
  ) {}

  requiresWorkspaceId(): boolean {
    return this.config.geminiProfile && (this.config.allowedRoots.length > 1 || this.config.requireWorkspaceId === true);
  }

  private allowsRoot(root: string): boolean {
    return this.config.allowedRoots.some((allowedRoot) =>
      this.config.geminiProfile ? root === allowedRoot : isSubpath(root, allowedRoot));
  }

  private rootAvailable(root: string): boolean {
    return this.allowsRoot(root) && maybeRealpath(root) === root && isDirectory(root);
  }

  private assertAvailable(workspace: Workspace): Workspace {
    if (!this.rootAvailable(workspace.root)) {
      throw new WorkspaceError("Workspace is no longer available. Choose an allowed project with list_workspaces.");
    }
    return workspace;
  }

  defaultWorkspace(): Workspace {
    const existing = [...this.workspaces.values()].find((workspace) => workspace.root === this.config.defaultRoot);
    return existing ? this.assertAvailable(existing) : this.openWorkspace(undefined, { select: false });
  }

  selectDefaultWorkspace(): Workspace {
    const workspace = this.defaultWorkspace();
    this.selectedWorkspaceId = workspace.id;
    return workspace;
  }

  selectWorkspace(id: string): Workspace {
    const workspace = this.getWorkspace(id);
    this.selectedWorkspaceId = workspace.id;
    return workspace;
  }

  openWorkspace(rootInput?: string, options: { select?: boolean; expectedRoot?: string } = {}): Workspace {
    const input = rootInput === options.expectedRoot ? rootInput : rootInput?.trim();
    const expectedRoot = options.expectedRoot ?? (input ? undefined : this.config.defaultRoot);
    const resolved = path.resolve(input ? expandHome(input) : this.config.defaultRoot);
    const unavailable = "Workspace root is unavailable. Choose an allowed project with list_workspaces.";
    const realRoot = maybeRealpath(resolved);
    if (!realRoot) {
      throw new WorkspaceError(this.config.exposeAbsolutePaths ? `Workspace root does not exist: ${resolved}` : unavailable);
    }
    if (!isDirectory(realRoot)) {
      throw new WorkspaceError(this.config.exposeAbsolutePaths ? `Workspace root is not a directory: ${resolved}` : unavailable);
    }
    if (expectedRoot !== undefined && expectedRoot !== realRoot) {
      throw new WorkspaceError("Workspace is no longer available. Choose an allowed project with list_workspaces.");
    }
    if (!this.allowsRoot(realRoot)) {
      throw new WorkspaceError(
        this.config.exposeAbsolutePaths
          ? `Workspace root is outside allowed roots: ${realRoot}\nAllowed roots:\n${this.config.allowedRoots.map((r) => `- ${r}`).join("\n")}`
          : unavailable
      );
    }

    const existing = this.registry.findByRoot(realRoot);
    if (existing) {
      this.workspaces.set(existing.id, existing);
      if (options.select !== false) this.selectedWorkspaceId = existing.id;
      return existing;
    }

    const id = workspaceIdForRoot(realRoot);
    const workspace = this.registry.register({ id, root: realRoot, openedAt: new Date().toISOString() });
    this.workspaces.set(id, workspace);
    if (options.select !== false) this.selectedWorkspaceId = id;
    return workspace;
  }

  getWorkspace(id?: string): Workspace {
    if (!id) {
      if (this.requiresWorkspaceId()) {
        throw new WorkspaceError("workspace_id is required for this connection. Use list_workspaces to choose a project.");
      }
      if (this.selectedWorkspaceId) {
        const selected = this.workspaces.get(this.selectedWorkspaceId);
        if (selected) return this.assertAvailable(selected);
      }
      return this.selectDefaultWorkspace();
    }
    const workspace = this.workspaces.get(id) ?? this.registry.get(id);
    if (workspace) {
      this.assertAvailable(workspace);
      this.workspaces.set(id, workspace);
      return workspace;
    }
    const configuredRoot = this.config.allowedRoots.find((allowedRoot) => workspaceIdForRoot(allowedRoot) === id);
    if (configuredRoot) {
      return this.openWorkspace(configuredRoot, { select: false, expectedRoot: configuredRoot });
    }
    throw new WorkspaceError("Unknown workspace_id. Use list_workspaces to choose a project.");
  }

  listWorkspaces(): Workspace[] {
    return [...this.workspaces.values()].filter((workspace) => this.rootAvailable(workspace.root));
  }

  currentWorkspaceId(): string | undefined {
    if (this.requiresWorkspaceId()) return undefined;
    if (!this.selectedWorkspaceId) {
      return this.rootAvailable(this.config.defaultRoot) ? this.selectDefaultWorkspace().id : undefined;
    }
    const selected = this.workspaces.get(this.selectedWorkspaceId);
    return selected && this.rootAvailable(selected.root) ? selected.id : undefined;
  }
}

export class PathGuard {
  constructor(private readonly config: Pick<WorkspaceConfig, "blockedGlobs" | "contextDir" | "geminiProfile" | "exposeAbsolutePaths">) {}

  isBlockedRelativePath(relPath: string): boolean {
    const rel = normalizeRelPath(relPath).replace(/^\.\//, "");
    if (!rel || rel === ".") return false;
    if (this.config.geminiProfile) {
      const context = this.config.contextDir?.toLowerCase();
      const candidate = rel.toLowerCase();
      if (context && (candidate === context || candidate.startsWith(context + "/"))) return true;
    }
    const nocase = this.config.geminiProfile && process.platform !== "linux";
    return this.config.blockedGlobs.some((glob) =>
      minimatch(rel, glob, { dot: true, nocase, matchBase: false }) ||
      minimatch(path.basename(rel), glob, { dot: true, nocase, matchBase: true })
    );
  }

  assertNotBlocked(relPath: string): void {
    if (this.isBlockedRelativePath(relPath)) {
      throw new WorkspaceError(`Path is blocked by safety rules: ${relPath}`);
    }
  }

  resolve(workspace: Workspace, inputPath = ".", options: { forWrite?: boolean } = {}): { absPath: string; relPath: string } {
    const expanded = expandHome(inputPath || ".");
    if (process.platform === "win32" && this.config.geminiProfile) {
      const name = expanded.replace(/^[a-z]:[\\/]/i, "");
      if (/^[\\/]/.test(name) || name.split(/[\\/]+/).some((part) =>
        part !== "." && part !== ".." && (/[<>:"|?*\u0000-\u001f]|[. ]$/.test(part) ||
          /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i.test(part))
      )) throw new WorkspaceError("Unsupported Windows workspace path.");
    }
    const pathDetail = !this.config.exposeAbsolutePaths && path.isAbsolute(expanded) ? "[path]" : inputPath;
    const candidate = path.isAbsolute(expanded) ? expanded : path.join(workspace.root, expanded);
    let absPath = path.resolve(candidate);
    const realTarget = maybeRealpath(absPath);
    let relPath = displayPath(absPath, workspace.root);

    if (!isSubpath(absPath, workspace.root)) {
      if (realTarget && isSubpath(realTarget, workspace.root)) {
        absPath = realTarget;
        relPath = displayPath(realTarget, workspace.root);
      } else if (options.forWrite) {
        const parent = closestExistingParent(path.dirname(absPath));
        const realParent = maybeRealpath(parent);
        if (!realParent || !isSubpath(realParent, workspace.root)) {
          throw new WorkspaceError(`Path escapes workspace root: ${pathDetail}`);
        }
        absPath = path.resolve(realParent, path.relative(parent, absPath));
        relPath = displayPath(absPath, workspace.root);
      } else {
        throw new WorkspaceError(`Path escapes workspace root: ${pathDetail}`);
      }
    }

    this.assertNotBlocked(relPath);

    if (realTarget) {
      if (!isSubpath(realTarget, workspace.root)) {
        throw new WorkspaceError(`Path resolves outside workspace root through a symlink: ${pathDetail}`);
      }
      const realRel = displayPath(realTarget, workspace.root);
      this.assertNotBlocked(realRel);
      if (this.config.geminiProfile) this.assertSingleLinkFile(fs.statSync(realTarget));

    }

    if (options.forWrite) {
      try {
        if (fs.lstatSync(absPath).isSymbolicLink()) {
          throw new WorkspaceError(`Refusing to write through a symlink: ${pathDetail}`);
        }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
      }
      const parent = closestExistingParent(path.dirname(absPath));
      const realParent = maybeRealpath(parent);
      if (realParent && !isSubpath(realParent, workspace.root)) {
        throw new WorkspaceError(`Write path resolves through a parent outside the workspace: ${pathDetail}`);
      }
      if (realParent) {
        const realParentRel = displayPath(realParent, workspace.root);
        this.assertNotBlocked(realParentRel);
      }
    }

    return { absPath, relPath };
  }

  assertSingleLinkFile(stat: fs.Stats): void {
    if (this.config.geminiProfile && stat.isFile() && stat.nlink !== 1) {
      throw new WorkspaceError("Gemini cannot access a hard-linked workspace file.");
    }
  }

  async assertTextFile(absPath: string, maxBytes: number): Promise<void> {
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) {
      throw new WorkspaceError(`Not a file: ${absPath}`);
    }
    this.assertSingleLinkFile(stat);
    if (stat.size > maxBytes) {
      throw new WorkspaceError(`File is too large (${stat.size} bytes). Limit: ${maxBytes} bytes.`);
    }
    if (stat.size === 0) return;
    const handle = await fsp.open(absPath, "r");
    try {
      const sample = Buffer.alloc(Math.min(64 * 1024, stat.size));
      let offset = 0;
      while (offset < stat.size) {
        const { bytesRead } = await handle.read(sample, 0, sample.length, offset);
        if (bytesRead === 0) break;
        if (sample.subarray(0, bytesRead).includes(0)) {
          throw new WorkspaceError("Refusing to read binary file.");
        }
        offset += bytesRead;
      }
    } finally {
      await handle.close();
    }
  }
}

export function sharedGeminiBlockedGlobs(blocked: readonly string[], contextDir: string): string[] {
  return [...blocked, ".codex", ".codex/**", "**/.codex/**", contextDir, `${contextDir}/**`];
}

export function userHome(): string {
  return os.homedir();
}
