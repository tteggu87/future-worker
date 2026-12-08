import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";

export const VISUAL_KILL_GRACE_MS = 3_000;

type SupervisorRequest = { kind: "launch"; executable: string; args: string[] } | { kind: "stop" };
export type SupervisorReply =
  | { kind: "started" }
  | { kind: "stopping" }
  | { kind: "finished"; code: number | null }
  | { kind: "launch_failed" };

if (process.channel && process.platform !== "win32" && process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href) {
  let child: ChildProcess | undefined;
  let stopping = false;

  const send = (reply: SupervisorReply, callback?: () => void) => {
    if (process.connected && process.send) process.send(reply, () => callback?.());
    else callback?.();
  };
  const killGroup = (signal: NodeJS.Signals) => { process.kill(-process.pid, signal); };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    send({ kind: "stopping" });
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), VISUAL_KILL_GRACE_MS);
  };
  process.on("SIGTERM", stop);
  process.on("disconnect", stop);
  process.on("message", (message: SupervisorRequest) => {
    if (message.kind === "stop") {
      stop();
      return;
    }
    if (message.kind !== "launch" || child || stopping || !process.connected) return;
    child = spawn(message.executable, message.args, { shell: false, stdio: ["ignore", "inherit", "inherit"] });
    child.once("spawn", () => send({ kind: "started" }));
    child.once("error", () => {
      if (!stopping) send({ kind: "launch_failed" }, () => killGroup("SIGKILL"));
    });
    child.once("exit", (code) => {
      if (!stopping) send({ kind: "finished", code }, () => killGroup("SIGKILL"));
    });
  });
  if (!process.connected) stop();
}
