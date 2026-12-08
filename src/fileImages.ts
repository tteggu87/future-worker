import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { WorkspaceError } from "./guard.js";

export type FileImage = { data: Buffer; stat: fs.Stats };
export type FilePostimage = { stat: fs.Stats; sha256: string } | null;
export type RecordFilePostimage = (relative: string, image: FilePostimage) => void;

export const fileDigest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function fileMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function inspectFile(filename: string): Promise<fs.Stats | undefined> {
  return fsp.lstat(filename).catch((error: unknown) => {
    if (fileMissing(error)) return undefined;
    throw error;
  });
}

export function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;
}

export function sameFileVersion(left: fs.Stats | undefined, right: fs.Stats | undefined): boolean {
  if (!left || !right) return left === right;
  return sameFileVersionExceptCtime(left, right) && left.ctimeMs === right.ctimeMs;
}

export function sameFileVersionExceptCtime(left: fs.Stats, right: fs.Stats): boolean {
  return sameFileIdentity(left, right) && left.nlink === right.nlink && left.mode === right.mode &&
    left.uid === right.uid && left.gid === right.gid && left.size === right.size &&
    left.mtimeMs === right.mtimeMs;
}

export async function readFileImage(filename: string, maximum: number, relative: string,
                                    singleLink = true): Promise<FileImage | undefined> {
  const observed = await inspectFile(filename);
  if (!observed) return undefined;
  if (!observed.isFile()) throw new WorkspaceError(`Not a file: ${relative}`);
  if (singleLink && observed.nlink !== 1) throw new WorkspaceError(`Expected a single-link file: ${relative}.`);
  if (observed.size > maximum) throw new WorkspaceError(`File is too large (${observed.size} bytes). Limit: ${maximum} bytes.`);
  const handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const changed = () => new WorkspaceError(`File changed while reading: ${relative}.`);
    if (!sameFileVersion(observed, await handle.stat())) throw changed();
    const data = Buffer.alloc(observed.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if (!sameFileVersion(observed, await handle.stat()) || !sameFileVersion(observed, await inspectFile(filename))) {
      throw changed();
    }
    return { data, stat: observed };
  } finally {
    await handle.close();
  }
}

export function postimageMatches(image: FilePostimage, current: FileImage | undefined): boolean {
  return image === null ? !current : Boolean(current && sameFileVersion(image.stat, current.stat) &&
    image.sha256 === fileDigest(current.data));
}

export async function verifyFilePostimage(filename: string, relative: string, expected: Buffer | undefined,
                                          identity?: fs.Stats, singleLink = true): Promise<FilePostimage> {
  const changed = () => new WorkspaceError(`File changed during publication: ${relative}. Read the current file again.`);
  const observed = await inspectFile(filename);
  if (!expected && !observed) return null;
  if (!expected || !observed || !identity || !sameFileIdentity(identity, observed) || observed.size !== expected.length) {
    throw changed();
  }
  const current = await readFileImage(filename, expected.length, relative, singleLink);
  if (!current || !sameFileVersion(observed, current.stat) || !expected.equals(current.data)) throw changed();
  return { stat: current.stat, sha256: fileDigest(expected) };
}
