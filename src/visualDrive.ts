import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { readFileImage } from "./fileImages.js";
import { WorkspaceError } from "./guard.js";

const exec = promisify(execFile);
const objectId = /^(?!appDataFolder$)[a-zA-Z0-9_-]{5,200}$/;
const segment = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const imageName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.webp$/;
const sha = /^[0-9a-f]{64}$/;
const folderMime = "application/vnd.google-apps.folder";
const jsonMime = "application/json";
const maxJsonBytes = 128 * 1024;
const maxAssetBytes = 8 * 1024 * 1024;
const limits = ["--retries", "1", "--low-level-retries", "1", "--contimeout", "5s", "--timeout", "15s", "--max-duration", "25s", "--cutoff-mode", "HARD"];
const id = z.string().regex(objectId);
const metadata = z.object({
  id, name: z.string(), mimeType: z.string(), parents: z.array(id).max(1).optional(),
  size: z.string().regex(/^\d{1,15}$/).optional(), trashed: z.boolean().optional(), shortcutDetails: z.unknown().optional(),
  sha256Checksum: z.string().regex(/^[0-9a-f]{64}$/i).optional(), md5Checksum: z.string().regex(/^[0-9a-f]{32}$/i).optional()
});
const manifestSchema = z.strictObject({
  version: z.literal(1), project: z.string().regex(segment), preset: z.string().regex(segment), run_id: z.uuid(),
  status: z.enum(["passed", "failed"]), created_at: z.iso.datetime(), folder_id: id,
  images: z.array(z.strictObject({ file_name: z.string().regex(imageName), sha256: z.string().regex(sha), id })).min(1).max(8)
});
type Metadata = z.infer<typeof metadata>;
type Manifest = z.infer<typeof manifestSchema>;
export type DriveOptions = { remote: string; folder_id: string; config: string };
export type DriveResult = {
  run_id: string; status: "passed" | "failed"; folder_url: string;
  images: Array<{ file_name: string; sha256: string; url: string }>;
};
type Command = (args: string[], signal: AbortSignal, maxBuffer?: number) => Promise<Buffer>;
type Artifact = { fileName: string; filename: string; sha256: string };
type RemoteFile = { metadata: Metadata; bytes: Buffer };

function fail(message: string): never { throw new WorkspaceError(message); }

function under(parent: string, filename: string): boolean {
  const relative = path.relative(parent, filename);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function executable(workspace: string): string {
  const filename = process.platform === "win32" ? "rclone.exe" : "rclone";
  for (const entry of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    try {
      const candidate = fs.realpathSync.native(path.join(entry, filename));
      if (under(workspace, candidate) || !fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* Try the next PATH directory. */ }
  }
  return fail("Install rclone outside the workspace and add it to PATH for Google Drive publishing.");
}

function configFile(filename: string, workspace: string): string {
  try {
    if (!path.isAbsolute(filename) || under(workspace, path.resolve(filename))) throw new Error();
    const supplied = fs.lstatSync(filename);
    const canonical = fs.realpathSync.native(filename);
    const stat = fs.lstatSync(canonical);
    if (supplied.dev !== stat.dev || supplied.ino !== stat.ino || !supplied.isFile()) throw new Error();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || under(workspace, canonical) || under(canonical, workspace)) throw new Error();
    if (process.platform !== "win32") {
      const parent = fs.lstatSync(path.dirname(canonical));
      if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 ||
          parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0) throw new Error();
    }
    return canonical;
  } catch {
    return fail("Use a private, operator-owned rclone configuration file outside the workspace.");
  }
}

function rclone(options: DriveOptions, workspace: string): Command {
  return async (args, signal, maxBuffer = 4 * 1024 * 1024) => {
    signal.throwIfAborted();
    const binary = executable(workspace);
    const config = configFile(options.config, workspace);
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR", "TMPDIR", "TMP", "TEMP", "RCLONE_CONFIG_PASS"]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    try {
      const { stdout, stderr } = await exec(binary, ["--config", config, ...args, ...limits], {
        cwd: os.tmpdir(), env, signal, encoding: "buffer", maxBuffer, timeout: 30_000, killSignal: "SIGKILL", windowsHide: true
      });
      if (/search result incomplete/i.test(stderr.toString("utf8"))) throw new Error();
      return stdout;
    } catch {
      signal.throwIfAborted();
      return fail("Google Drive operation failed. Check the rclone version, remote, and folder permissions.");
    }
  };
}

function decode(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { return fail("rclone returned invalid Google Drive data."); }
}

function digest(bytes: Buffer, algorithm: "sha256" | "md5" = "sha256"): string {
  return createHash(algorithm).update(bytes).digest("hex");
}

function verifyBytes(file: Metadata, bytes: Buffer): void {
  const matches = file.sha256Checksum ? file.sha256Checksum.toLowerCase() === digest(bytes)
    : file.md5Checksum?.toLowerCase() === digest(bytes, "md5");
  if (Number(file.size) !== bytes.length || !matches) fail("Uploaded Google Drive file bytes could not be verified.");
}

function direct(file: Metadata, parent: string, name: string, mime: string): void {
  if (file.name !== name || file.parents?.[0] !== parent || file.trashed || file.shortcutDetails || file.mimeType !== mime) {
    fail("Unexpected Google Drive object type or parent. Shortcuts are not accepted.");
  }
}

function storedImageName(image: { file_name: string; sha256: string }): string {
  return `${image.file_name.slice(0, -5)}-${image.sha256.slice(0, 16)}.webp`;
}

function output(run: Manifest): DriveResult {
  return { run_id: run.run_id, status: run.status, folder_url: `https://drive.google.com/drive/folders/${run.folder_id}`,
    images: run.images.map(image => ({ file_name: image.file_name, sha256: image.sha256,
      url: `https://drive.google.com/file/d/${image.id}/view` })) };
}

export function createVisualDrive(options: DriveOptions, workspace: string, run = rclone(options, workspace)) {
  const [remoteName, folderPath, extra] = options.remote.split(":");
  if (extra !== undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(remoteName) || !folderPath ||
      folderPath.length > 384 || !folderPath.split("/").every(part => segment.test(part)) || !objectId.test(options.folder_id) || options.folder_id.length < 10) {
    fail("Invalid Google Drive remote or approved folder ID.");
  }
  const remote = remoteName + ":";
  const root = options.folder_id;
  const scope = (parent: string) => ["--drive-root-folder-id", parent];

  async function query(filter: string, signal: AbortSignal): Promise<Metadata[]> {
    const raw = decode(await run(["backend", "query", remote, filter], signal));
    const parsed = z.array(metadata).safeParse(raw ?? []);
    if (!parsed.success) return fail("rclone returned invalid Google Drive metadata.");
    return parsed.data;
  }

  async function child(parent: string, name: string, signal: AbortSignal): Promise<Metadata | undefined> {
    if (!objectId.test(parent) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}(?:\.(?:json|webp))?$/.test(name)) fail("Invalid Google Drive object name or ID.");
    const matches = await query(`'${parent}' in parents and name = '${name}' and trashed = false`, signal);
    if (matches.length > 1) fail("Google Drive contains duplicate objects at the approved path.");
    return matches[0];
  }

  async function verifyBinding(signal: AbortSignal): Promise<void> {
    let parent: string | undefined;
    for (const part of folderPath.split("/")) {
      if (parent !== undefined) {
        const item = await child(parent, part, signal);
        if (!item) fail("The approved Google Drive path was not found.");
        direct(item, parent, part, folderMime);
        parent = item.id;
      } else {
        const listing = decode(await run(["lsjson", remote, "--original", "--drive-skip-shortcuts=false"], signal));
        const entries = z.array(z.object({ Name: z.string(), ID: z.string().optional(), OrigID: z.string().optional(), IsDir: z.boolean() })).safeParse(listing);
        const visible = entries.success ? entries.data.filter(item => item.Name === part) : [];
        const item = visible[0];
        if (visible.length !== 1 || !item?.ID || !objectId.test(item.ID) || !item.IsDir || (item.OrigID && item.OrigID !== item.ID)) {
          fail("The approved Google Drive path is missing, duplicated, or a shortcut.");
        }
        const matches = await query(`name = '${part}' and trashed = false`, signal);
        const match = matches.find(entry => entry.id === item.ID);
        const parentId = match?.parents?.[0];
        if (!match || !parentId || matches.filter(entry => entry.parents?.[0] === parentId).length !== 1) fail("The approved Google Drive folder could not be verified.");
        direct(match, parentId, part, folderMime);
        parent = match.id;
      }
    }
    if (parent !== root) fail("The Google Drive path does not match the approved folder ID.");
  }

  async function folder(parent: string, name: string, signal: AbortSignal, create = false): Promise<string | undefined> {
    let item = await child(parent, name, signal);
    if (!item && create) {
      await run(["mkdir", remote + name, ...scope(parent)], signal);
      item = await child(parent, name, signal);
      if (!item) fail("The new Google Drive folder could not be verified.");
    }
    if (item) direct(item, parent, name, folderMime);
    return item?.id;
  }

  async function suite(project: string, preset: string, signal: AbortSignal, create = false): Promise<string | undefined> {
    if (!segment.test(project) || !segment.test(preset)) fail("Invalid Visual QA project or preset name.");
    await verifyBinding(signal);
    const projectId = await folder(root, project, signal, create);
    return projectId ? folder(projectId, preset, signal, create) : undefined;
  }

  async function read(parent: string, name: string, signal: AbortSignal): Promise<RemoteFile | undefined> {
    const before = await child(parent, name, signal);
    if (!before) return undefined;
    direct(before, parent, name, jsonMime);
    if (Number(before.size) > maxJsonBytes) fail("The Google Drive result record is too large.");
    const bytes = await run(["cat", remote + name, ...scope(parent)], signal, maxJsonBytes);
    const after = await child(parent, name, signal);
    if (!after || after.id !== before.id) fail("The Google Drive result changed while reading.");
    direct(after, parent, name, jsonMime);
    verifyBytes(before, bytes);
    verifyBytes(after, bytes);
    return { metadata: after, bytes };
  }

  async function write(parent: string, name: string, filename: string, bytes: Buffer, mime: string,
                       signal: AbortSignal, expected?: RemoteFile): Promise<string> {
    const before = await child(parent, name, signal);
    if (expected) {
      if (!before || before.id !== expected.metadata.id) fail("The Google Drive result changed before publication.");
      direct(before, parent, name, mime);
      verifyBytes(before, expected.bytes);
    } else if (before) {
      direct(before, parent, name, mime);
      verifyBytes(before, bytes);
      return before.id;
    }
    await run(["copyto", filename, remote + name, ...scope(parent), ...(expected ? ["--ignore-times"] : ["--ignore-existing", "--immutable"])], signal);
    const after = await child(parent, name, signal);
    if (!after || (expected && after.id !== expected.metadata.id)) fail("The uploaded Google Drive result could not be verified.");
    direct(after, parent, name, mime);
    verifyBytes(after, bytes);
    return after.id;
  }

  function parseManifest(record: RemoteFile, project: string, preset: string): Manifest {
    const parsed = manifestSchema.safeParse(decode(record.bytes));
    if (!parsed.success || parsed.data.project !== project || parsed.data.preset !== preset ||
        new Set(parsed.data.images.map(image => image.file_name)).size !== parsed.data.images.length) fail("The Google Drive result does not match this project and preset.");
    return parsed.data;
  }

  async function runRecord(presetId: string, project: string, preset: string, runId: string, signal: AbortSignal) {
    if (!z.uuid().safeParse(runId).success) fail("Invalid Visual QA run ID.");
    const runFolder = await folder(presetId, `run-${runId}`, signal);
    const record = runFolder ? await read(runFolder, "manifest.json", signal) : undefined;
    if (!record) return undefined;
    const manifest = parseManifest(record, project, preset);
    if (!runFolder || manifest.run_id !== runId || manifest.folder_id !== runFolder) fail("The Google Drive run folder does not match its result record.");
    await Promise.all(manifest.images.map(async image => {
      const name = storedImageName(image);
      const file = await child(runFolder, name, signal);
      if (!file || file.id !== image.id) fail("A published screenshot is missing or has moved from its run folder.");
      direct(file, runFolder, name, "image/webp");
      if (!file.size || Number(file.size) < 1 || Number(file.size) > maxAssetBytes) fail("A published screenshot has an invalid size.");
      if (file.sha256Checksum) {
        if (file.sha256Checksum.toLowerCase() !== image.sha256) fail("A published screenshot no longer matches its SHA-256.");
        return;
      }
      const bytes = await run(["cat", remote + name, ...scope(runFolder)], signal, maxAssetBytes);
      verifyBytes(file, bytes);
      if (digest(bytes) !== image.sha256) fail("A published screenshot no longer matches its SHA-256.");
      const confirmed = await child(runFolder, name, signal);
      if (!confirmed || confirmed.id !== file.id) fail("A published screenshot changed while reading.");
      direct(confirmed, runFolder, name, "image/webp");
      verifyBytes(confirmed, bytes);
    }));
    return { record, manifest };
  }

  async function promote(presetId: string, value: Manifest, bytes: Buffer, signal: AbortSignal): Promise<void> {
    const pointer = await read(presetId, "latest.json", signal);
    if (pointer) {
      const previous = parseManifest(pointer, value.project, value.preset);
      if (previous.run_id === value.run_id || previous.created_at > value.created_at ||
          (previous.created_at === value.created_at && previous.run_id > value.run_id)) return;
    }
    const stage = await fsp.mkdtemp(path.join(os.tmpdir(), "future-worker-drive-"));
    try {
      const file = path.join(stage, "latest.json");
      await fsp.writeFile(file, bytes, { flag: "wx", mode: 0o600, signal });
      await write(presetId, "latest.json", file, bytes, jsonMime, signal, pointer);
    } finally { await fsp.rm(stage, { recursive: true, force: true }); }
  }

  return {
    async completed(project: string, preset: string, runId: string, signal: AbortSignal): Promise<DriveResult | null> {
      const presetId = await suite(project, preset, signal);
      const known = presetId ? await runRecord(presetId, project, preset, runId, signal) : undefined;
      if (!presetId || !known) return null;
      await promote(presetId, known.manifest, known.record.bytes, signal);
      return output(known.manifest);
    },
    async publish(input: { project: string; preset: string; runId: string; status?: "passed" | "failed"; artifacts: Artifact[]; signal: AbortSignal }): Promise<DriveResult> {
      const { project, preset, runId, artifacts, signal } = input;
      if (!z.uuid().safeParse(runId).success || artifacts.length < 1 || artifacts.length > 8 ||
          new Set(artifacts.map(artifact => artifact.fileName)).size !== artifacts.length ||
          artifacts.some(artifact => !imageName.test(artifact.fileName) || !sha.test(artifact.sha256))) fail("Invalid Visual QA run ID or artifact list.");
      const presetId = await suite(project, preset, signal, true);
      if (!presetId) return fail("The Visual QA Google Drive preset folder is unavailable.");
      const known = await runRecord(presetId, project, preset, runId, signal);
      if (known) {
        await promote(presetId, known.manifest, known.record.bytes, signal);
        return output(known.manifest);
      }
      const runFolder = await folder(presetId, `run-${runId}`, signal, true);
      if (!runFolder) return fail("The Visual QA Google Drive run folder is unavailable.");
      const stage = await fsp.mkdtemp(path.join(os.tmpdir(), "future-worker-drive-"));
      try {
        const images: Manifest["images"] = [];
        let total = 0;
        for (const artifact of artifacts) {
          signal.throwIfAborted();
          const source = await readFileImage(artifact.filename, maxAssetBytes, artifact.fileName);
          if (!source || digest(source.data) !== artifact.sha256) fail("A screenshot changed before Google Drive upload.");
          total += source.data.length;
          if (total > 32 * 1024 * 1024) fail("Screenshots exceed the Google Drive run size limit.");
          const entry = { file_name: artifact.fileName, sha256: artifact.sha256 };
          const name = storedImageName(entry);
          const filename = path.join(stage, name);
          await fsp.writeFile(filename, source.data, { flag: "wx", mode: 0o600, signal });
          const fileId = await write(runFolder, name, filename, source.data, "image/webp", signal);
          images.push({ ...entry, id: fileId });
        }
        const manifest: Manifest = { version: 1, project, preset, status: input.status ?? "passed", run_id: runId,
          created_at: new Date().toISOString(), folder_id: runFolder, images };
        const bytes = Buffer.from(JSON.stringify(manifest) + "\n");
        const filename = path.join(stage, "manifest.json");
        await fsp.writeFile(filename, bytes, { flag: "wx", mode: 0o600, signal });
        await write(runFolder, "manifest.json", filename, bytes, jsonMime, signal);
        await promote(presetId, manifest, bytes, signal);
        return output(manifest);
      } finally { await fsp.rm(stage, { recursive: true, force: true }); }
    },
    async latest(project: string, preset: string, signal: AbortSignal): Promise<DriveResult | null> {
      const presetId = await suite(project, preset, signal);
      if (!presetId) return null;
      const pointer = await read(presetId, "latest.json", signal);
      if (!pointer) return null;
      const manifest = parseManifest(pointer, project, preset);
      const known = await runRecord(presetId, project, preset, manifest.run_id, signal);
      if (!known || !known.record.bytes.equals(pointer.bytes)) fail("The latest Google Drive result does not match a completed run.");
      return output(manifest);
    }
  };
}
