import { spawn } from "node:child_process";
import { WorkspaceError } from "../guard.js";

type ProcessOptions = {
  input?: Buffer;
  signal?: AbortSignal;
  network?: boolean;
  allowedCodes?: number[];
  byteLimit?: number;
};

export type PublishGit = (args: string[], options?: ProcessOptions) => Promise<{ code: number; bytes: Buffer }>;

export function isolatedGit(directory: string, env: NodeJS.ProcessEnv): PublishGit {
  return (args, options = {}) => new Promise((resolve, reject) => {
    const { signal, network, allowedCodes = [0], byteLimit = 256 * 1024 } = options;
    signal?.throwIfAborted();
    const child = spawn("/usr/bin/git", [
      "--no-replace-objects", "--literal-pathspecs", "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args
    ], {
      cwd: directory, env, stdio: ["pipe", "pipe", "pipe"], detached: true
    });
    let stopped = false;
    function stop() {
      stopped = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* The process group already exited. */ }
      }
    }
    const timer = setTimeout(stop, network ? 45_000 : 20_000);
    timer.unref();
    signal?.addEventListener("abort", stop, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > byteLimit) stop();
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.once("error", () => reject(new WorkspaceError("Could not start the installed Git executable.", "git_unavailable")));
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (stopped || code === null || !allowedCodes.includes(code)) {
        reject(new WorkspaceError(network
          ? "Git transport did not confirm publication. Check the configured remote, credentials and branch state, then retry the same job."
          : "Git could not verify the repository, objects or reserved job branch.", network ? "git_transport_failed" : "git_repository_error"));
      } else resolve({ code, bytes: Buffer.concat(chunks) });
    });
    child.stdin.end(options.input);
  });
}
