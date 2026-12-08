import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  fileMissing, inspectFile, readFileImage, sameFileIdentity, sameFileVersion, verifyFilePostimage,
  type FilePostimage, type RecordFilePostimage
} from "./fileImages.js";
import { WorkspaceError } from "./guard.js";

const fileToolEnv = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
const maxMetadataBytes = 256 * 1024;

function runFileTool(command: string, args: string[], message: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env: fileToolEnv, timeout: 3_000, killSignal: "SIGKILL", maxBuffer: maxMetadataBytes },
      (error, stdout) => error ? reject(new WorkspaceError(message)) : resolve(stdout));
    child.stdin?.on("error", () => child.kill("SIGKILL"));
    child.stdin?.end(input);
  });
}

const metadataReadError = "Could not read bounded macOS file metadata.";

export async function macFileAcl(filename: string, numeric = true): Promise<string> {
  const listing = await runFileTool("/bin/ls", [numeric ? "-lbden" : "-lbde", filename], metadataReadError);
  return listing.slice(listing.indexOf("\n") + 1);
}

async function macFileFlags(filename: string): Promise<number> {
  const value = (await runFileTool("/usr/bin/stat", ["-f", "%f", filename], metadataReadError)).trim();
  if (!/^\d+$/.test(value)) throw new WorkspaceError(metadataReadError);
  return Number(value);
}

export async function macFileMetadata(filename: string) {
  const [acl, xattrs, flags] = await Promise.all([
    macFileAcl(filename),
    runFileTool("/usr/bin/xattr", ["-slx", filename], metadataReadError),
    macFileFlags(filename)
  ]);
  return { acl, xattrs, flags };
}

// macOS assigns com.apple.provenance to a newly created inode. Never change that
// attribute. Read each attribute by its exact name so arbitrary xattr values
// cannot be mistaken for a header in the human-readable xattr -l dump.
export async function macRestorableMetadata(filename: string) {
  const listing = await runFileTool("/usr/bin/xattr", ["-s", filename], metadataReadError);
  const names = listing === "" ? [] : listing.replace(/\n$/, "").split("\n").sort();
  if (new Set(names).size !== names.length || names.some(name => !name)) throw new WorkspaceError(metadataReadError);
  const attributes: [string, string][] = [];
  let provenance: string | undefined;
  for (const name of names) {
    const hex = await runFileTool("/usr/bin/xattr", ["-spx", "--", name, filename], metadataReadError);
    if (name === "com.apple.provenance") provenance = hex;
    else attributes.push([name, hex]);
  }
  return { acl: await macFileAcl(filename), attributes, provenance };
}

export async function copyNativeFile(source: string, destination: string, preserveFlags = false): Promise<void> {
  await runFileTool("/bin/cp", [preserveFlags ? "-pP" : "-pPN", source, destination], "Could not preserve native file metadata.");
}

export async function makePrivateStage(directory: string): Promise<void> {
  if (process.platform === "darwin") {
    await runFileTool("/bin/chmod", ["-N", directory], "Could not make file staging private.");
  }
}

const hardLinkUnavailable = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "EPERM"]);

class IncompletePublicationError extends WorkspaceError {}

export async function publishNewFile(staged: string, destination: string,
  fallback?: { data: Buffer; mode: number; rollback: string }): Promise<fs.Stats> {
  const identity = await fsp.lstat(staged);
  try {
    await fsp.link(staged, destination);
    return identity;
  } catch (error) {
    if (!fallback || !hardLinkUnavailable.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  const handle = await fsp.open(destination, "wx", fallback.mode);
  let recorded: fs.Stats | undefined;
  let offset = 0;
  try {
    try {
      recorded = await handle.stat();
      if (recorded.size !== 0 || recorded.nlink !== 1) throw new WorkspaceError("Destination changed after creation.");
      while (offset < fallback.data.length) {
        const { bytesWritten } = await handle.write(fallback.data, offset, fallback.data.length - offset, offset);
        if (!bytesWritten) throw new WorkspaceError("File write made no progress.");
        offset += bytesWritten;
        const current = await handle.stat();
        if (current.size !== offset || current.nlink !== 1 || current.mode !== recorded.mode ||
            current.uid !== recorded.uid || current.gid !== recorded.gid) {
          throw new WorkspaceError("Destination changed during publication.");
        }
        recorded = current;
      }
      await handle.sync();
      return await handle.stat();
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      await discardIncompleteFile(destination, fallback.rollback, fallback.data.subarray(0, offset), recorded);
    } catch {
      const recoveryPath = path.relative(path.dirname(destination), fallback.rollback);
      throw new IncompletePublicationError(
        `File publication failed and cleanup could not be confirmed. Inspect the destination and check for a recovery file at ${recoveryPath} beside it.`
      );
    }
    throw error;
  }
}

export type FileChange = {
  relative: string;
  before?: { stat: fs.Stats; data?: Buffer };
  verifyBeforeMetadata?: (filename: string) => Promise<void>;
  after?: {
    data: Buffer;
    mode: number;
    metadata?: "current" | string;
    verifyMetadata?: (filename: string) => Promise<void>;
  };
};
type Prepared = {
  change: FileChange;
  stage: string;
  output: string;
  backup: string;
  rollback: string;
  moved: boolean;
  flags?: number;
  installed?: fs.Stats;
};

async function writeStagedFile(filename: string, after: NonNullable<FileChange["after"]>, source?: string): Promise<void> {
  const copied = Boolean(source && process.platform === "darwin");
  const ownership = source ? await fsp.lstat(source) : undefined;
  const historical = copied && after.metadata !== "current";
  if (source && copied) {
    await copyNativeFile(source, filename, !historical);
    if (historical) {
      const image = await readFileImage(filename, after.data.length, "staged checkpoint");
      if (!image || !image.data.equals(after.data) || (image.stat.mode & 0o777) !== after.mode ||
          image.stat.uid !== ownership?.uid || image.stat.gid !== ownership.gid) {
        throw new WorkspaceError("Could not verify the native checkpoint copy.");
      }
      await after.verifyMetadata?.(filename);
      const handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      return;
    }
  }
  let acl = "";
  if (copied) {
    const stat = await fsp.lstat(filename);
    if (!stat.isFile() || stat.nlink !== 1) throw new WorkspaceError("Invalid staged file.");
    acl = (await macFileAcl(filename, false)).replace(/^ *\d+: /gm, "");
    if (acl) await runFileTool("/bin/chmod", ["-N", filename], "Could not update the private copy of the file ACL.");
    if ((stat.mode & 0o200) === 0 && stat.uid === process.getuid?.()) {
      await fsp.chmod(filename, (stat.mode & 0o777) | 0o200);
    }
  }
  const handle = await fsp.open(filename, copied
    ? fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : "wx", 0o600);
  try {
    if (copied) {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new WorkspaceError("Invalid staged file.");
      await handle.truncate(0);
    }
    await handle.writeFile(after.data);
    if (source && !copied) {
      if (process.platform !== "linux") throw new WorkspaceError("Native file metadata is unavailable on this platform.");
      await runFileTool("/bin/cp", ["--attributes-only", "--preserve=mode,ownership,xattr", "--no-dereference", source, filename],
        "Could not preserve native file metadata.");
    }
    if (((await handle.stat()).mode & 0o777) !== (after.mode & 0o777)) await handle.chmod(after.mode & 0o777);
    if (acl) await runFileTool("/bin/chmod", ["-E", filename], "Could not preserve the file ACL.", acl);
    const stat = await handle.stat();
    if (ownership && (stat.uid !== ownership.uid || stat.gid !== ownership.gid)) {
      throw new WorkspaceError("Could not preserve file ownership and permissions.");
    }
    await after.verifyMetadata?.(filename);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function verifyRecoveryLinks(item: Prepared): Promise<void> {
  const probe = path.join(item.stage, ".future-worker-write-probe.tmp");
  await fsp.writeFile(probe, "", { flag: "wx", mode: 0o600 });
  try {
    await fsp.link(probe, item.backup);
    await fsp.unlink(item.backup);
  } catch (error) {
    if (!hardLinkUnavailable.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    throw new WorkspaceError(`Changing ${item.change.relative} requires hard links for recovery on this volume.`);
  } finally {
    await fsp.unlink(probe);
  }
}

async function verifyMovedPreimage(item: Prepared, operation: string): Promise<void> {
  const expected = item.change.before!;
  const moved = await inspectFile(item.backup);
  // rename changes ctime. Check the identity and bytes of the object actually moved.
  const changed = () => new WorkspaceError(
    `${operation === "patch" ? "Patch target" : "Target"} changed while moving into recovery: ${item.change.relative}.`
  );
  if (!moved || !sameFileIdentity(moved, expected.stat) || moved.mtimeMs !== expected.stat.mtimeMs ||
      moved.nlink !== expected.stat.nlink || moved.mode !== expected.stat.mode || moved.size !== expected.stat.size ||
      moved.uid !== expected.stat.uid || moved.gid !== expected.stat.gid) throw changed();
  if (expected.data) {
    const actual = await readFileImage(item.backup, expected.data.length, item.change.relative);
    if (!actual || !sameFileVersion(actual.stat, moved) || !actual.data.equals(expected.data)) throw changed();
  }
  await item.change.verifyBeforeMetadata?.(item.backup);
  if (item.flags !== undefined && await macFileFlags(item.backup) !== item.flags) throw changed();
  if (!sameFileVersion(moved, await inspectFile(item.backup))) throw changed();
}

function samePublishedFile(actual: fs.Stats, expected: fs.Stats): boolean {
  return sameFileIdentity(actual, expected) && actual.mode === expected.mode &&
    actual.uid === expected.uid && actual.gid === expected.gid && actual.mtimeMs === expected.mtimeMs;
}

async function discardIncompleteFile(destination: string, rollback: string, bytes: Buffer,
  recorded: fs.Stats | undefined): Promise<void> {
  const observed = await inspectFile(destination);
  if (!observed) return;
  const changed = () => new Error("destination changed");
  if (!sameFileVersion(observed, recorded) || observed.size !== bytes.length) throw changed();

  const current = await readFileImage(destination, bytes.length, "failed publication");
  if (!current || !sameFileVersion(current.stat, observed) || !current.data.equals(bytes)) throw changed();

  await removePublishedFile(destination, rollback, async (recovered) => {
    const moved = await readFileImage(recovered, current.data.length, "failed publication");
    if (!moved || !samePublishedFile(moved.stat, observed) || !moved.data.equals(current.data)) throw changed();
  });
}

async function removePublishedFile(destination: string, rollback: string, verify: (recovered: string) => Promise<void>): Promise<void> {
  // Move and verify the actual object before unlinking. A concurrent editor save must survive rollback.
  await fsp.rename(destination, rollback);
  try {
    await verify(rollback);
  } catch (error) {
    // If the volume cannot restore the displaced file without clobbering a
    // newer destination, retain the recovery file for the operator.
    await fsp.link(rollback, destination);
    await fsp.unlink(rollback);
    throw error;
  }
  await fsp.unlink(rollback);
}

async function verifyPublishedFlags(item: Prepared, filename: string): Promise<void> {
  if (item.flags !== undefined && await macFileFlags(filename) !== item.flags) {
    throw new WorkspaceError(`Could not preserve macOS file flags: ${item.change.relative}.`);
  }
}

async function verifyPublishedMetadata(item: Prepared, filename: string): Promise<void> {
  await verifyPublishedFlags(item, filename);
  await item.change.after?.verifyMetadata?.(filename);
}

export async function publishFileChanges(destinationFor: (relative: string) => Promise<string>, changes: FileChange[],
                                         publish: RecordFilePostimage, operation: "patch" | "restore" | "import"): Promise<void> {
  const prepared: Prepared[] = [];
  try {
    for (const change of changes) {
      const destination = await destinationFor(change.relative);
      await fsp.mkdir(path.dirname(destination), { recursive: true });
      const stage = await fsp.mkdtemp(path.join(path.dirname(await destinationFor(change.relative)), ".future-worker-write-"));
      const item: Prepared = { change, stage, output: path.join(stage, ".future-worker-write-output.tmp"),
        backup: path.join(stage, ".future-worker-write-backup.tmp"),
        rollback: path.join(stage, ".future-worker-write-rollback.tmp"), moved: false };
      prepared.push(item);
      await makePrivateStage(stage);
      if (change.before) await verifyRecoveryLinks(item);
      if (change.after && change.after.metadata !== "current") {
        await writeStagedFile(item.output, change.after, change.after.metadata);
      }
    }

    for (const item of prepared) {
      const { change } = item;
      const destination = await destinationFor(change.relative);
      if (process.platform === "darwin" && change.after?.metadata === "current") {
        item.flags = await macFileFlags(destination);
      }
      if (!sameFileVersion(change.before?.stat, await inspectFile(destination))) {
        throw new WorkspaceError(`Target changed before publishing: ${change.relative}.`);
      }
      if (change.before) {
        await fsp.rename(destination, item.backup);
        item.moved = true;
        await verifyMovedPreimage(item, operation);
        if (change.after?.metadata === "current") {
          await writeStagedFile(item.output, change.after, item.backup);
          await verifyPublishedFlags(item, item.output);
        }
        await verifyMovedPreimage(item, operation);
      }
      if (change.after) {
        const fallback = change.after.metadata || change.after.verifyMetadata ? undefined : { ...change.after, rollback: item.rollback };
        item.installed = await publishNewFile(item.output, await destinationFor(change.relative), fallback);
        await fsp.unlink(item.output);
      }
    }
    const verified: FilePostimage[] = [];
    for (const item of prepared) {
      const { change } = item;
      if (item.moved) await verifyMovedPreimage(item, operation);
      const destination = await destinationFor(change.relative);
      const image = await verifyFilePostimage(destination, change.relative, change.after?.data, item.installed);
      if (image && item.installed && !samePublishedFile(image.stat, item.installed)) {
        throw new WorkspaceError(`File metadata changed during publication: ${change.relative}.`);
      }
      if (item.flags !== undefined || change.after?.verifyMetadata) {
        await verifyPublishedMetadata(item, destination);
        if (!image || !sameFileVersion(image.stat, await inspectFile(destination))) {
          throw new WorkspaceError(`File metadata changed during publication: ${change.relative}.`);
        }
      }
      verified.push(image);
    }
    for (const [index, item] of prepared.entries()) publish(item.change.relative, verified[index]);
    for (const item of prepared) item.moved = false;
  } catch (error) {
    let restored = true;
    for (const item of [...prepared].reverse()) {
      if (!item.installed && !item.moved) continue;
      try {
        const { change } = item;
        if (item.installed) {
          await fsp.unlink(item.output).catch((cause: unknown) => { if (!fileMissing(cause)) throw cause; });
        }
        const destination = await destinationFor(change.relative);
        if (item.installed) {
          const after = change.after!;
          await removePublishedFile(destination, item.rollback, async (recovered) => {
            const current = await readFileImage(recovered, after.data.length, change.relative);
            if (!current || !samePublishedFile(current.stat, item.installed!) || !current.data.equals(after.data)) {
              throw new Error("destination changed");
            }
            await verifyPublishedMetadata(item, recovered);
            if (!sameFileVersion(current.stat, await inspectFile(recovered))) throw new Error("destination changed");
          });
        }
        if (item.moved) {
          await fsp.link(item.backup, destination);
          item.moved = false;
        }
      } catch {
        restored = false;
      }
    }
    if (error instanceof IncompletePublicationError) throw error;
    throw new WorkspaceError(restored ? (error instanceof WorkspaceError ? `${error.message} No ${operation} changes were retained in target files.` :
      `The ${operation} could not be published. No ${operation} changes were retained in target files.`) :
      `The ${operation} was interrupted by a concurrent change. Review the retained recovery files locally.`);
  } finally {
    for (const item of prepared) {
      await fsp.unlink(item.output).catch(() => undefined);
      if (!item.moved) await fsp.unlink(item.backup).catch(() => undefined);
      await fsp.rmdir(item.stage).catch(() => undefined);
    }
  }
}
