import { constants } from "node:fs";
import fsp from "node:fs/promises";
import { displayPath, isSubpath, WorkspaceError, type PathGuard, type Workspace } from "./guard.js";

export async function readBoundedText(
  guard: PathGuard, workspace: Workspace, absPath: string, relPath: string, limit: number
): Promise<{ text: string; bytes: number }> {
  const canonical = await fsp.realpath(absPath);
  if (!isSubpath(canonical, workspace.root)) {
    throw new WorkspaceError(`Path resolves outside workspace root: ${relPath}`);
  }
  guard.assertNotBlocked(displayPath(canonical, workspace.root));
  const handle = await fsp.open(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new WorkspaceError(`Not a file: ${relPath}`);
    guard.assertSingleLinkFile(stat);
    if (stat.size > limit) {
      throw new WorkspaceError(`File is too large to scan (${stat.size} bytes). Limit: ${limit} bytes.`);
    }

    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (result.bytesRead === 0) break;
      bytes += result.bytesRead;
    }
    if (bytes > limit) throw new WorkspaceError(`File is too large to scan. Limit: ${limit} bytes.`);

    const latest = await handle.stat();
    const visible = await fsp.stat(canonical);
    guard.assertSingleLinkFile(latest);
    if (bytes !== stat.size || latest.size !== stat.size ||
        latest.mtimeMs !== stat.mtimeMs || latest.ctimeMs !== stat.ctimeMs ||
        latest.dev !== visible.dev || latest.ino !== visible.ino ||
        await fsp.realpath(absPath) !== canonical) {
      throw new WorkspaceError(`File changed while it was read: ${relPath}. Read it again.`);
    }

    const original = buffer.subarray(0, bytes);
    if (original.includes(0)) throw new WorkspaceError("Refusing to read binary file.");
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
      return { text, bytes };
    } catch {
      throw new WorkspaceError("Refusing to read invalid UTF-8 text.");
    }
  } finally {
    await handle.close();
  }
}
