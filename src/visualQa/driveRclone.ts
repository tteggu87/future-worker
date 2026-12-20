import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readGeminiPrivateFile } from "../extensions/geminiJobState.js";
import { WorkspaceError } from "../guard.js";
import { codexProHome } from "../profileStore.js";
import { captureVisualCommandOutput } from "./process.js";

const id = /^[a-zA-Z0-9_-]{5,200}$/;
const safeName = /^[a-z0-9][a-z0-9_-]{0,127}(?:\.(?:json|webp))?$/;
const remoteName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const folderMime = "application/vnd.google-apps.folder";
const maxJsonBytes = 512 * 1024;
const maxListingBytes = 4 * 1024 * 1024;
const bindingTtlMs = 5 * 60_000;
const checkedBindings = new Map<string, number>();
export const visualDriveBindingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sink: z.literal("gdrive-rclone"),
  remote: z.string().max(512).refine(value => {
    const [remote, folderPath, extra] = value.split(":");
    return extra === undefined && remoteName.test(remote!) && Boolean(folderPath) &&
      folderPath!.split("/").every(piece => safeName.test(piece) && !piece.includes("."));
  }),
  folderId: z.string().regex(id).refine(value => value !== "appDataFolder"),
  rcloneConfig: z.string().min(1).max(4096).refine(value => path.isAbsolute(value), "Use an absolute rclone config path.").optional(),
  defaultRetention: z.int().min(1).max(50).default(5)
});

export type VisualDriveBinding = z.infer<typeof visualDriveBindingSchema>;
export type VisualDriveFile = { id: string; bytes: Buffer };
export type VisualDriveAsset = { fileName: string; bytes: number; sha256: string };

export interface VisualDriveSink {
  folder(parentId: string, name: string, signal: AbortSignal): Promise<string | undefined>;
  ensureFolder(parentId: string, name: string, signal: AbortSignal): Promise<string>;
  read(parentId: string, name: string, signal: AbortSignal): Promise<VisualDriveFile | undefined>;
  write(parentId: string, name: string, filename: string, expected: VisualDriveFile | undefined, signal: AbortSignal): Promise<string>;
  uploadAssets(parentId: string, directory: string, assets: readonly VisualDriveAsset[], signal: AbortSignal): Promise<Record<string, string>>;
  moveFolder(parentId: string, from: string, to: string, expectedId: string, signal: AbortSignal): Promise<void>;
  trashFolder(parentId: string, name: string, expectedId: string, signal: AbortSignal): Promise<void>;
}

export type ConnectVisualDrive = (binding: VisualDriveBinding, signal: AbortSignal, stateDirectory: string) => Promise<VisualDriveSink>;

const metadataSchema = z.object({
  id: z.string().regex(id),
  name: z.string().max(1024),
  mimeType: z.string(),
  parents: z.array(z.string().regex(id)).max(1).optional(),
  size: z.string().regex(/^\d{1,15}$/).optional(),
  sha256Checksum: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  md5Checksum: z.string().regex(/^[0-9a-f]{32}$/i).optional(),
  trashed: z.boolean().optional(),
  shortcutDetails: z.unknown().optional()
});
type DriveMetadata = z.infer<typeof metadataSchema>;

function fail(message: string): WorkspaceError {
  return new WorkspaceError(message);
}

function inWorkspace(filename: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const relative = path.relative(root, filename);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  });
}

export function loadVisualDriveBinding(filename: string): VisualDriveBinding {
  try {
    const bytes = readGeminiPrivateFile(filename, 16 * 1024, () => fail("Visual Drive binding permissions are invalid."), 0o600);
    return visualDriveBindingSchema.parse(JSON.parse(bytes));
  } catch {
    throw fail("Visual Drive binding is missing or invalid. Use a private, operator-owned binding.json.");
  }
}

export function findVisualRcloneExecutable(roots: readonly string[]): string {
  const filename = process.platform === "win32" ? "rclone.exe" : "rclone";
  for (const entry of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    try {
      const candidate = fs.realpathSync.native(path.join(entry, filename));
      if (inWorkspace(candidate, roots) || !fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next host PATH entry.
    }
  }
  throw fail("An rclone executable outside the workspace is required for Visual Drive.");
}

function rcloneEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const names = [
    "HOME", "XDG_CONFIG_HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR",
    "TMPDIR", "TMP", "TEMP", "RCLONE_CONFIG", "RCLONE_CONFIG_PASS"
  ];
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function privateConfig(filename: string, roots: readonly string[]): string {
  const failure = () => fail("rclone requires a private, operator-owned configuration outside the allowed workspaces.");
  let fd: number | undefined;
  try {
    if (!path.isAbsolute(filename)) throw failure();
    const canonical = path.join(fs.realpathSync.native(path.dirname(filename)), path.basename(filename));
    if (inWorkspace(canonical, roots)) throw failure();
    const posix = typeof process.getuid === "function";
    const parent = fs.statSync(path.dirname(canonical));
    if (posix && (parent.uid !== process.getuid!() || (parent.mode & 0o022))) throw failure();
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(canonical, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() ||
        (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600)) ||
        stat.nlink !== 1 || stat.size > 1024 * 1024) throw failure();
    return canonical;
  } catch {
    throw failure();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

type Rclone = (args: string[], signal: AbortSignal, maxBuffer?: number) => Promise<Buffer>;

function command(binary: string, env: NodeJS.ProcessEnv, stateDirectory: string, prefix: string[] = []): Rclone {
  return async (args, signal, maxOutputBytes = maxListingBytes) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const output = await captureVisualCommandOutput([
      binary, ...prefix, ...args, "--retries", "1", "--low-level-retries", "1",
      "--contimeout", "5s", "--timeout", "15s", "--max-duration", "25s", "--cutoff-mode", "HARD"
    ], {
      env,
      cwd: stateDirectory,
      processStateDir: stateDirectory,
      signal: deadline,
      maxOutputBytes
    });
    signal.throwIfAborted();
    if (deadline.aborted) throw fail("The Visual Drive operation exceeded its time budget.");
    if (output.truncated || output.code !== 0 || /search result incomplete/i.test(output.stderr.toString("utf8"))) {
      throw fail("The Visual Drive operation failed. Verify the rclone Drive remote and its permissions.");
    }
    return output.stdout;
  };
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw fail("rclone returned invalid Drive metadata.");
  }
}

function digest(bytes: Buffer, algorithm: "sha256" | "md5" = "sha256"): string {
  return createHash(algorithm).update(bytes).digest("hex");
}

function assertSegment(name: string): void {
  if (!safeName.test(name)) throw fail("Invalid Visual Drive object name.");
}

function assertId(value: string): void {
  if (!id.test(value) || value === "appDataFolder") throw fail("Invalid Visual Drive object ID.");
}

function assertDirect(file: DriveMetadata, parentId: string, name: string, mimeType: string): void {
  if (file.name !== name || file.parents?.[0] !== parentId || file.trashed || file.shortcutDetails || file.mimeType !== mimeType) {
    throw fail("A Visual Drive path has an unexpected type or parent, or is a shortcut.");
  }
}

function verifyBytes(file: DriveMetadata, bytes: Buffer): void {
  const hashMatches = file.sha256Checksum
    ? file.sha256Checksum.toLowerCase() === digest(bytes)
    : file.md5Checksum?.toLowerCase() === digest(bytes, "md5");
  if (Number(file.size) !== bytes.length || !hashMatches) throw fail("Visual Drive file content could not be verified.");
}

class RcloneDrive implements VisualDriveSink {
  constructor(private readonly remote: string, private readonly run: Rclone) {}

  private async query(query: string, signal: AbortSignal): Promise<DriveMetadata[]> {
    const raw = parseJson(await this.run(["backend", "query", this.remote, query], signal));
    const parsed = z.array(metadataSchema).safeParse(raw === null ? [] : raw);
    if (!parsed.success) throw fail("rclone returned invalid Drive metadata.");
    return parsed.data;
  }

  private scope(parentId: string): [string, string] {
    assertId(parentId);
    return ["--drive-root-folder-id", parentId];
  }

  private async child(parentId: string, name: string, signal: AbortSignal): Promise<DriveMetadata | undefined> {
    assertId(parentId);
    assertSegment(name);
    const matches = await this.query(`'${parentId}' in parents and name = '${name}' and trashed = false`, signal);
    if (matches.length > 1) throw fail("Visual Drive has duplicate objects at an approved path.");
    return matches[0];
  }

  async checkBinding(binding: VisualDriveBinding, signal: AbortSignal): Promise<void> {
    const [name, folderPath] = binding.remote.split(":");
    let parentId: string | undefined;
    for (const segment of folderPath!.split("/")) {
      let match: DriveMetadata;
      if (parentId) {
        const item = await this.child(parentId, segment, signal);
        if (!item) throw fail("Visual Drive binding path was not found.");
        match = item;
      } else {
        const listed = parseJson(await this.run(["lsjson", name + ":", "--original", "--drive-skip-shortcuts=false"], signal));
        const items = z.array(z.object({
          Name: z.string(), ID: z.string().optional(), OrigID: z.string().optional(), IsDir: z.boolean()
        })).safeParse(listed);
        const visible = items.success ? items.data.filter(item => item.Name === segment) : [];
        const first = visible[0];
        if (visible.length !== 1 || !first?.ID || !id.test(first.ID) || !first.IsDir ||
            (first.OrigID !== undefined && first.OrigID !== first.ID)) {
          throw fail("Visual Drive binding path is missing, duplicated, or a shortcut.");
        }
        const candidates = await this.query(`name = '${segment}' and trashed = false`, signal);
        const item = candidates.find(entry => entry.id === first.ID);
        if (!item?.parents?.[0]) throw fail("Visual Drive binding path has no verifiable parent.");
        parentId = item.parents[0];
        const siblings = candidates.filter(entry => entry.parents?.[0] === parentId);
        if (siblings.length !== 1) throw fail("Visual Drive binding path is duplicated.");
        match = item;
      }
      assertDirect(match, parentId, segment, folderMime);
      parentId = match.id;
    }
    if (parentId !== binding.folderId) throw fail("The configured Visual Drive path does not match its approved root folder ID.");
  }

  async folder(parentId: string, name: string, signal: AbortSignal): Promise<string | undefined> {
    const existing = await this.child(parentId, name, signal);
    if (!existing) return undefined;
    assertDirect(existing, parentId, name, folderMime);
    return existing.id;
  }

  async ensureFolder(parentId: string, name: string, signal: AbortSignal): Promise<string> {
    const existing = await this.folder(parentId, name, signal);
    if (existing) return existing;
    await this.run(["mkdir", this.remote + name, ...this.scope(parentId)], signal);
    const created = await this.folder(parentId, name, signal);
    if (!created) throw fail("The Visual Drive folder could not be verified.");
    return created;
  }

  async read(parentId: string, name: string, signal: AbortSignal): Promise<VisualDriveFile | undefined> {
    const current = await this.child(parentId, name, signal);
    if (!current) return undefined;
    assertDirect(current, parentId, name, "application/json");
    if (Number(current.size) > maxJsonBytes) throw fail("Visual Drive state file exceeds its size limit.");
    const bytes = await this.run(["cat", this.remote + name, ...this.scope(parentId)], signal, maxJsonBytes);
    verifyBytes(current, bytes);
    const confirmed = await this.child(parentId, name, signal);
    if (!confirmed || confirmed.id !== current.id) throw fail("Visual Drive state changed while reading.");
    assertDirect(confirmed, parentId, name, "application/json");
    verifyBytes(confirmed, bytes);
    return { id: current.id, bytes };
  }

  async write(parentId: string, name: string, filename: string, expected: VisualDriveFile | undefined, signal: AbortSignal): Promise<string> {
    const bytes = fs.readFileSync(filename);
    if (bytes.length > maxJsonBytes) throw fail("Visual Drive state file exceeds its size limit.");
    const current = await this.child(parentId, name, signal);
    if (expected) {
      if (!current || current.id !== expected.id) throw fail("Visual Drive state changed before publication.");
      assertDirect(current, parentId, name, "application/json");
      verifyBytes(current, expected.bytes);
    } else if (current) {
      throw fail("A Visual Drive object already exists at the publication path.");
    }
    const overwrite = expected ? ["--ignore-times"] : ["--ignore-existing", "--immutable"];
    await this.run(["copyto", filename, this.remote + name, ...this.scope(parentId), ...overwrite], signal);
    const uploaded = await this.child(parentId, name, signal);
    if (!uploaded || (expected && uploaded.id !== expected.id)) throw fail("The updated Visual Drive file ID could not be verified.");
    assertDirect(uploaded, parentId, name, "application/json");
    verifyBytes(uploaded, bytes);
    return uploaded.id;
  }

  async uploadAssets(parentId: string, directory: string, assets: readonly VisualDriveAsset[], signal: AbortSignal): Promise<Record<string, string>> {
    assertId(parentId);
    const expected = new Map(assets.map(asset => {
      assertSegment(asset.fileName);
      if (!asset.fileName.endsWith(".webp")) throw fail("Unexpected Visual Drive asset name.");
      return [asset.fileName, asset] as const;
    }));
    if (expected.size !== assets.length || expected.size === 0) throw fail("Invalid Visual Drive asset list.");
    const query = `'${parentId}' in parents and trashed = false`;
    if ((await this.query(query, signal)).length) throw fail("The Visual Drive staging folder is not empty.");
    const filters = [...expected.keys()].flatMap(name => ["--include", "/" + name]);
    await this.run(["copy", directory, this.remote, ...this.scope(parentId), "--max-depth", "1", "--immutable", ...filters], signal);
    const uploaded = await this.query(query, signal);
    if (uploaded.length !== expected.size) throw fail("Unexpected objects in the Visual Drive staging folder.");
    const verified = new Map<string, string>();
    for (const file of uploaded) {
      const asset = expected.get(file.name);
      if (!asset || verified.has(file.name)) throw fail("Visual Drive returned an unexpected or duplicate asset.");
      assertDirect(file, parentId, asset.fileName, "image/webp");
      if (Number(file.size) !== asset.bytes) throw fail("Visual Drive asset size could not be verified.");
      if (file.sha256Checksum) {
        if (file.sha256Checksum.toLowerCase() !== asset.sha256) throw fail("Visual Drive asset SHA-256 did not match.");
      } else {
        const bytes = await this.run(["cat", this.remote + asset.fileName, ...this.scope(parentId)], signal, asset.bytes);
        verifyBytes(file, bytes);
        if (digest(bytes) !== asset.sha256) throw fail("Visual Drive asset SHA-256 did not match.");
      }
      verified.set(file.name, file.id);
    }
    return Object.fromEntries(verified);
  }

  async trashFolder(parentId: string, name: string, expectedId: string, signal: AbortSignal): Promise<void> {
    assertId(expectedId);
    const currentId = await this.folder(parentId, name, signal);
    if (!currentId) return;
    if (currentId !== expectedId) throw fail("Visual Drive retention folder no longer has its recorded ID.");
    await this.run(["purge", this.remote + name, ...this.scope(parentId), "--drive-use-trash=true"], signal);
    if (await this.folder(parentId, name, signal)) throw fail("The Visual Drive retention change could not be verified.");
  }

  async moveFolder(parentId: string, from: string, to: string, expectedId: string, signal: AbortSignal): Promise<void> {
    assertId(expectedId);
    const sourceId = await this.folder(parentId, from, signal);
    const targetId = await this.folder(parentId, to, signal);
    if (sourceId !== expectedId || targetId) throw fail("Visual Drive staging or publication folder changed before the move.");
    await this.run(["move", this.remote + from, this.remote + to, ...this.scope(parentId)], signal);
    const remaining = await this.folder(parentId, from, signal);
    const publishedId = await this.folder(parentId, to, signal);
    if (remaining || publishedId !== expectedId) throw fail("The Visual Drive folder move did not preserve its staged ID.");
  }
}

export async function findVisualRcloneConfig(binding: VisualDriveBinding, roots: readonly string[],
                                            signal: AbortSignal, stateDirectory: string, futureWorkerHome: string,
                                            binary?: string): Promise<string> {
  signal.throwIfAborted();
  const env = rcloneEnvironment();
  const configured = binding.rcloneConfig ?? env.RCLONE_CONFIG;
  if (configured !== undefined) return privateConfig(configured, roots);
  const local = path.join(futureWorkerHome, "visual-drive", "rclone.conf");
  if (fs.lstatSync(local, { throwIfNoEntry: false })) return privateConfig(local, roots);
  const run = command(binary ?? findVisualRcloneExecutable(roots), env, stateDirectory);
  const output = await run(["config", "file"], signal, 16 * 1024);
  const config = output.toString("utf8").trim().split(/\r?\n/).at(-1) ?? "";
  return privateConfig(config, roots);
}

export async function connectVisualRcloneDrive(binding: VisualDriveBinding, roots: readonly string[],
                                               signal: AbortSignal, stateDirectory: string,
                                               futureWorkerHome = codexProHome()): Promise<VisualDriveSink> {
  signal.throwIfAborted();
  const binary = findVisualRcloneExecutable(roots);
  const filename = await findVisualRcloneConfig(binding, roots, signal, stateDirectory, futureWorkerHome, binary);
  const env = rcloneEnvironment();
  delete env.RCLONE_CONFIG;
  const remote = binding.remote.split(":")[0] + ":";
  const drive = new RcloneDrive(remote, command(binary, env, stateDirectory, ["--config", filename]));
  const cacheKey = `${binary}\0${filename}\0${binding.remote}\0${binding.folderId}`;
  const now = Date.now();
  if ((checkedBindings.get(cacheKey) ?? 0) <= now) {
    for (const [key, expires] of checkedBindings) {
      if (expires <= now) checkedBindings.delete(key);
    }
    await drive.checkBinding(binding, signal);
    checkedBindings.set(cacheKey, Date.now() + bindingTtlMs);
  }
  const invalidateOnFailure = <Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      try {
        return await operation.apply(drive, args);
      } catch (error) {
        checkedBindings.delete(cacheKey);
        throw error;
      }
    };
  return {
    folder: invalidateOnFailure(drive.folder),
    ensureFolder: invalidateOnFailure(drive.ensureFolder),
    read: invalidateOnFailure(drive.read),
    write: invalidateOnFailure(drive.write),
    uploadAssets: invalidateOnFailure(drive.uploadAssets),
    moveFolder: invalidateOnFailure(drive.moveFolder),
    trashFolder: invalidateOnFailure(drive.trashFolder)
  };
}
