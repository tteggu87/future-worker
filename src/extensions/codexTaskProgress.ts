import fs from "node:fs";
import path from "node:path";
import { GEMINI_JOB_ID, readGeminiPrivateFile, type GeminiJobRecord } from "./geminiJobState.js";
import { syncPrivateStateDirectory } from "./tasksStore.js";

const phases = ["implementation", "independent_review", "final_review", "vm_validation"] as const;
type Phase = typeof phases[number];
type Stage = { phase: Phase; started_at_ms: number; ended_at_ms?: number; elapsed_ms?: number };
const MAX_BYTES = 2048;

function progressPath(directory: string, id: string): string {
  if (!GEMINI_JOB_ID.test(id)) throw new Error("Invalid job ID.");
  const records = path.join(directory, "records");
  const info = fs.lstatSync(records);
  const posix = typeof process.getuid === "function";
  if (fs.realpathSync.native(records) !== records || !info.isDirectory() ||
      (posix && (info.uid !== process.getuid!() || (info.mode & 0o077)))) throw new Error("Invalid job records directory.");
  return path.join(records, id + ".phases");
}

function progressPathForScratch(jobDir: string): string {
  const name = path.basename(jobDir);
  if (!name.startsWith("job-")) throw new Error("Invalid job scratch directory.");
  return progressPath(path.dirname(jobDir), name.slice(4));
}

export function enableCodexTaskProgress(jobDir: string): void {
  try {
    const filename = progressPathForScratch(jobDir);
    fs.writeFileSync(filename, "", { flag: "wx", mode: 0o600 });
    syncPrivateStateDirectory(path.dirname(filename));
  }
  catch { /* Timing is optional even when the sidecar cannot be created. */ }
}

function recordBoundary(jobDir: string, phase: Phase, boundary: "start" | "end"): void {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(progressPathForScratch(jobDir), flags);
    const stat = fs.fstatSync(fd);
    const line = `${phase} ${boundary} ${Date.now()}\n`;
    const posix = typeof process.getuid === "function";
    if (!stat.isFile() || stat.nlink !== 1 ||
        (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600)) ||
        stat.size + line.length > MAX_BYTES) return;
    fs.writeSync(fd, line);
    fs.fsyncSync(fd);
  } catch {
    // Timing is diagnostic.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export async function measureCodexTaskPhase<T>(jobDir: string, phase: Phase, run: () => Promise<T>): Promise<T> {
  recordBoundary(jobDir, phase, "start");
  try { return await run(); }
  finally { recordBoundary(jobDir, phase, "end"); }
}

export function codexTaskProgress(directory: string, record: GeminiJobRecord, now = Date.now()) {
  const until = record.finishedAt ?? now;
  const stages: Stage[] = [];
  if (record.startedAt !== undefined) {
    try {
      const bytes = readGeminiPrivateFile(progressPath(directory, record.result.job_id), MAX_BYTES, () => new Error("Invalid phase data."), 0o600);
      for (const line of bytes.split("\n").slice(0, -1)) {
        const [name, boundary, timestamp] = line.split(" ");
        const phase = phases.find(value => value === name);
        const at = Number(timestamp);
        if (!phase || !Number.isSafeInteger(at) || at < record.startedAt || at > until) continue;
        if (boundary === "start") {
          stages.push({ phase, started_at_ms: at });
        } else if (boundary === "end") {
          const stage = stages.at(-1);
          if (stage?.phase === phase && stage.ended_at_ms === undefined && at >= stage.started_at_ms) {
            stage.ended_at_ms = at;
            stage.elapsed_ms = at - stage.started_at_ms;
          }
        }
      }
    } catch { /* Older jobs may only have queue timestamps. */ }
  }
  const active = stages.at(-1);
  const current = record.result.status === "running" && active && active.ended_at_ms === undefined ? active : undefined;
  if (current) current.elapsed_ms = Math.max(0, now - current.started_at_ms);
  return {
    phase: current?.phase ?? record.result.status,
    created_at_ms: record.createdAt,
    ...(record.startedAt !== undefined && { started_at_ms: record.startedAt }),
    ...(record.finishedAt !== undefined && { finished_at_ms: record.finishedAt }),
    elapsed_ms: Math.max(0, until - record.createdAt),
    ...(current && { phase_elapsed_ms: current.elapsed_ms }),
    stages
  };
}
