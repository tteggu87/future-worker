import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const uuidV4 = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const taskIdPattern = new RegExp("^" + uuidV4 + "$");
const pendingRecordPattern = new RegExp("^" + uuidV4 + "\\.json\\." + uuidV4 + "\\.tmp$");
const maxRecordBytes = 512 * 1024;
const retentionMs = 30 * 60_000;
const taskRecordSchema = z.strictObject({
  version: z.literal(1),
  taskId: z.string().regex(taskIdPattern),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  operation: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.int().positive(),
  lastUpdatedAt: z.int().positive(),
  status: z.enum(["working", "completed", "failed", "cancelled"]),
  workerPid: z.int().positive().optional(),
  result: z.strictObject({
    content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.string() })]),
    isError: z.boolean()
  }).optional(),
  error: z.strictObject({ code: z.literal(-32603), message: z.string() }).optional()
}).refine((task) =>
  task.lastUpdatedAt >= task.createdAt &&
  (task.status === "completed") === !!task.result &&
  (task.status === "failed") === !!task.error &&
  (task.status === "working" || task.workerPid === undefined)
);
export type TaskRecord = z.infer<typeof taskRecordSchema>;

export class TaskError extends Error {
  constructor(readonly code: -32602 | -32603, message: string) {
    super(message);
    this.name = "TaskError";
  }
}

export function unavailableTask(): TaskError {
  return new TaskError(-32602, "Task was not found or has expired.");
}

export function storeError(): TaskError {
  return new TaskError(-32603, "The validation task store is unavailable.");
}

export function taskStateDirectory(input: string, allowedRoots: readonly string[]): string {
  try {
    if (!path.isAbsolute(input)) throw storeError();
    const resolved = path.resolve(input);
    const parent = fs.realpathSync.native(path.dirname(resolved));
    const directory = path.join(parent, path.basename(resolved));
    for (const root of allowedRoots) {
      const relative = path.relative(root, directory);
      if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
        throw storeError();
      }
    }
    const parentStat = fs.statSync(parent);
    if (typeof process.getuid === "function" && (parentStat.uid !== process.getuid() || (parentStat.mode & 0o022) !== 0)) {
      throw storeError();
    }
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() ||
        (typeof process.getuid === "function" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) ||
        fs.realpathSync.native(directory) !== directory) throw storeError();
    return directory;
  } catch {
    throw storeError();
  }
}

export function recordPath(directory: string, taskId: string): string {
  if (!taskIdPattern.test(taskId)) throw unavailableTask();
  return path.join(directory, taskId + ".json");
}

export function readTaskRecord(filename: string): TaskRecord | undefined {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filename, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() ||
        (typeof process.getuid === "function" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) ||
        stat.nlink !== 1 || stat.size > maxRecordBytes) throw storeError();
    const data = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < data.length) {
      const count = fs.readSync(fd, data, length, data.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw storeError();
    const result = taskRecordSchema.parse(JSON.parse(data.subarray(0, length).toString("utf8")));
    if (path.basename(filename) !== result.taskId + ".json") throw storeError();
    return result;
  } catch (error) {
    if (fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw storeError();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function writeTaskRecord(filename: string, record: TaskRecord): void {
  try {
    const bytes = Buffer.from(JSON.stringify(taskRecordSchema.parse(record)));
    if (bytes.length > maxRecordBytes) throw storeError();
    writePrivateStateFile(filename, bytes);
  } catch {
    throw storeError();
  }
}

export function syncPrivateStateDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writePrivateStateFile(filename: string, bytes: Buffer, modifiedAt?: number): void {
  const pendingPath = filename + "." + randomUUID() + ".tmp";
  let fd: number | undefined;
  try {
    fd = fs.openSync(pendingPath, "wx", 0o600);
    fs.writeFileSync(fd, bytes);
    if (modifiedAt !== undefined) fs.futimesSync(fd, modifiedAt / 1000, modifiedAt / 1000);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(pendingPath, filename);
    syncPrivateStateDirectory(path.dirname(filename));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(pendingPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function readTaskRecords(directory: string): TaskRecord[] {
  const records: TaskRecord[] = [];
  const now = Date.now();
  for (const entry of fs.readdirSync(directory)) {
    const filename = path.join(directory, entry);
    if (entry.endsWith(".json") && taskIdPattern.test(entry.slice(0, -5))) {
      const task = readTaskRecord(filename);
      if (!task) continue;
      if (expiresAt(task) <= now) fs.rmSync(filename, { force: true });
      else records.push(task);
    } else if (pendingRecordPattern.test(entry)) {
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs + retentionMs < now) fs.rmSync(filename, { force: true });
    }
  }
  return records;
}

export function expiresAt(record: TaskRecord): number {
  return record.status === "working" ? Infinity : record.lastUpdatedAt + retentionMs;
}

export function finishTask(
  record: TaskRecord,
  outcome: { status: "completed"; result: NonNullable<TaskRecord["result"]> } |
    { status: "failed"; error: NonNullable<TaskRecord["error"]> } |
    { status: "cancelled" }
): TaskRecord {
  const { workerPid: _worker, ...task } = record;
  return { ...task, lastUpdatedAt: Math.max(task.createdAt, Date.now()), ...outcome };
}
