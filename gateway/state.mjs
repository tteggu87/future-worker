import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { openWindowsPrivateState } from "./windows-state.mjs";

const maxTextBytes = 32 * 1024;
const readOnlyNoFollow = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

export function defaultStateRoot(name = "FutureWorker") {
  if (process.platform !== "win32") return path.join(homedir(), name === "FutureWorker" ? ".future-worker" : `.${name.toLowerCase()}`);
  if (!process.env.LOCALAPPDATA) throw new Error("Windows LocalAppData is unavailable.");
  return path.resolve(process.env.LOCALAPPDATA, name);
}

function checkPrivate(stat, directory) {
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
    stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error("OAuth state must be owned by this user and private.");
  }
}

function lstatMissing(filename) {
  try { return fs.lstatSync(filename); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function openPosixPrivateState(rootPath, create) {
  const requestedRoot = path.resolve(rootPath);
  if (create) fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 });
  const initial = fs.lstatSync(requestedRoot);
  checkPrivate(initial, true);
  const root = fs.realpathSync.native(requestedRoot);
  const sameIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino;

  function checkDirectory(dir) {
    let current = path.resolve(dir);
    const relative = path.relative(root, current);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Private state path is outside its root.");
    }
    while (current !== root) {
      checkPrivate(fs.lstatSync(current), true);
      current = path.dirname(current);
    }
    const stat = fs.lstatSync(root);
    checkPrivate(stat, true);
    if (!sameIdentity(stat, initial) || fs.realpathSync.native(root) !== root) {
      throw new Error("The private state root changed.");
    }
  }
  checkDirectory(root);

  function checkedFile(file, allowMissing = false) {
    const filename = path.resolve(file);
    checkDirectory(path.dirname(filename));
    const stat = allowMissing ? lstatMissing(filename) : fs.lstatSync(filename);
    if (stat) checkPrivate(stat, false);
    return { filename, stat };
  }

  function readText(file) {
    const { filename, stat } = checkedFile(file);
    const fd = fs.openSync(filename, readOnlyNoFollow);
    try {
      const opened = fs.fstatSync(fd);
      checkPrivate(opened, false);
      if (!sameIdentity(opened, stat) || opened.size > maxTextBytes) {
        throw new Error("Private state file changed or exceeds the text limit.");
      }
      const bytes = Buffer.alloc(maxTextBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > maxTextBytes) throw new Error("Private state file exceeds the text limit.");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } finally {
      fs.closeSync(fd);
    }
  }

  function writeTextExclusive(file, body) {
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > maxTextBytes) {
      throw new Error("Private state text exceeds the limit.");
    }
    const { filename } = checkedFile(file, true);
    const fd = fs.openSync(filename, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, body, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      fs.rmSync(filename, { force: true });
      throw error;
    }
  }

  function makeDirectory(dir) {
    const filename = path.resolve(dir);
    if (filename !== root) {
      checkDirectory(path.dirname(filename));
      try { fs.mkdirSync(filename, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    checkDirectory(filename);
  }

  function removeFile(file) {
    fs.unlinkSync(checkedFile(file).filename);
  }

  function prepareDatabase(file) {
    const { filename, stat } = checkedFile(file, true);
    for (const suffix of ["-journal", "-shm", "-wal"]) checkedFile(filename + suffix, true);
    if (!stat) {
      try { fs.closeSync(fs.openSync(filename, "wx", 0o600)); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      checkedFile(filename);
    }
  }

  return { root, checkDirectory, readText, writeTextExclusive, makeDirectory, removeFile, prepareDatabase };
}

export function openPrivateState(root, { create = false } = {}) {
  return process.platform === "win32" ? openWindowsPrivateState(root, { create }) : openPosixPrivateState(root, create);
}
