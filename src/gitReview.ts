import { spawn } from "node:child_process";
import { redactSensitiveText } from "./redact.js";

export type UntrackedMode = "summary" | "all" | "none";

export interface GitReviewChange {
  code: string;
  file: string;
  from?: string;
}

export interface CapturedGitOutput {
  output: Buffer;
  truncated: boolean;
}

const maxUntrackedFiles = 5_000;
const maxReviewStatusBytes = 30_000;
const statusMarker = "[Additional tracked changes omitted]";
const LOW_PRIORITY_DIFF_PATH = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|Podfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map)$/i;

export const GIT_LOG_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
export const maxUntrackedCaptureBytes = 1_000_000;

export function isLowPriorityDiffPath(file: string): boolean {
  return LOW_PRIORITY_DIFF_PATH.test(file);
}

export function appendDeferredDiffNote(diff: string, deferredPaths: readonly string[]): string {
  if (!deferredPaths.length) return diff;
  const sanitized = deferredPaths
    .slice(0, 8)
    .map((file) => redactSensitiveText(file.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")).slice(0, 160));
  const listed = sanitized.join(", ") + (deferredPaths.length > 8 ? `, +${deferredPaths.length - 8} more` : "");
  const note = `[Deferred low-priority diff previews (${deferredPaths.length}): ${listed}. Pass path="<file>" to inspect.]`;
  return diff ? `${diff}\n\n${note}` : note;
}

export function gitReviewStatusBudget(maxOutputBytes: number): number {
  return Math.min(maxReviewStatusBytes, Math.floor(maxOutputBytes / 3));
}

export function gitReviewDiffBudget(maxOutputBytes: number): number {
  return Math.max(0, maxOutputBytes - gitReviewStatusBudget(maxOutputBytes) - 512);
}

export function captureGitOutput(
  executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, maxBytes: number, timeout: number
): Promise<CapturedGitOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let savedBytes = 0;
    let savedErrors = 0;
    let truncated = false;
    const finishEarly = () => {
      truncated = true;
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(finishEarly, timeout);
    deadline.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const kept = chunk.subarray(0, maxBytes - savedBytes);
      if (kept.length) chunks.push(kept);
      savedBytes += kept.length;
      if (kept.length < chunk.length) finishEarly();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (savedErrors >= 4096) return;
      const kept = chunk.subarray(0, 4096 - savedErrors);
      errors.push(kept);
      savedErrors += kept.length;
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("close", (status) => {
      clearTimeout(deadline);
      if (!truncated && status !== 0) {
        reject(new Error(Buffer.concat(errors).toString("utf8").trim() || `git exited with status ${status}`));
        return;
      }
      resolve({ output: Buffer.concat(chunks, savedBytes), truncated });
    });
  });
}

export function reviewGitRecords({ output, truncated }: CapturedGitOutput): string[] {
  const lastRecordEnd = output.lastIndexOf(0);
  if (output.length === 0 || (truncated && lastRecordEnd === -1)) return [];
  if (!truncated && lastRecordEnd !== output.length - 1) {
    throw new Error("Git emitted an incomplete status record.");
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(output.subarray(0, lastRecordEnd)).split("\0");
}

export async function collectReviewUntracked(
  capture: CapturedGitOutput, accept: (file: string) => boolean | Promise<boolean>, deadline: number
): Promise<{ paths: string[]; directories: string[]; truncated: boolean }> {
  const paths: string[] = [];
  const directories: string[] = [];
  for (const entry of reviewGitRecords(capture)) {
    if (performance.now() >= deadline) return { paths, directories, truncated: true };
    const directory = entry.endsWith("/");
    const file = directory ? entry.slice(0, -1) : entry;
    if (!await accept(file)) continue;
    if (paths.length + directories.length >= maxUntrackedFiles) return { paths, directories, truncated: true };
    (directory ? directories : paths).push(file);
  }
  return { paths, directories, truncated: capture.truncated };
}

export function formatReviewDiff(capture: CapturedGitOutput, bytes: number): { diff: string; truncated: boolean } {
  const lastNewline = capture.output.lastIndexOf(10);
  const complete = capture.truncated ? capture.output.subarray(0, Math.max(0, lastNewline)) : capture.output;
  const output = redactSensitiveText(complete.toString("utf8")).trimEnd();
  if (Buffer.byteLength(output) <= bytes) return { diff: output, truncated: capture.truncated };
  const encoded = Buffer.from(output);
  const end = encoded.lastIndexOf(10, bytes);
  return { diff: end === -1 ? "" : encoded.subarray(0, end).toString("utf8"), truncated: true };
}

function labelGitPath(file: string): string {
  return /[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file;
}

function boundedLines(lines: readonly string[], bytes: number): string[] {
  const retained: string[] = [];
  for (const line of lines) {
    bytes -= Buffer.byteLength(line) + 1;
    if (bytes < 0) break;
    retained.push(line);
  }
  return retained;
}

export function formatGitReviewStatus(options: {
  tracked: readonly GitReviewChange[];
  trackedTruncated?: boolean;
  untrackedPaths: readonly string[];
  untrackedDirectories: readonly string[];
  untrackedTruncated?: boolean;
  mode: UntrackedMode;
  staged?: boolean;
  heading?: string;
  maxOutputBytes: number;
}) {
  const { tracked, untrackedPaths, untrackedDirectories, mode, heading, staged } = options;
  const hasUntracked = !staged && (untrackedPaths.length > 0 || untrackedDirectories.length > 0 || options.untrackedTruncated);
  const budget = gitReviewStatusBudget(options.maxOutputBytes);
  const untrackedBudget = hasUntracked && mode !== "none" ? Math.floor(budget / 3) : 0;
  const trackedLines = tracked.map(({ code, file, from }) => redactSensitiveText(
    `${code} ${from ? `${labelGitPath(from)} -> ` : ""}${labelGitPath(file)}`
  ));
  const headingLines = heading ? [heading] : [];
  const trackedBudget = budget - untrackedBudget - (heading ? Buffer.byteLength(heading) + 1 : 0);
  const trackedRows = boundedLines(trackedLines, trackedBudget);
  const trackedIncomplete = options.trackedTruncated === true || trackedRows.length < trackedLines.length;
  const displayTracked = trackedIncomplete
    ? boundedLines(trackedRows, trackedBudget - Buffer.byteLength(statusMarker) - 1)
    : trackedRows;
  const trackedStatus = [...headingLines, ...displayTracked, ...(trackedIncomplete ? [statusMarker] : [])].join("\n");
  const grouped = mode === "summary" && (untrackedPaths.length > 10 || options.untrackedTruncated);
  const countExact = !options.untrackedTruncated && untrackedDirectories.length === 0;
  const count = untrackedPaths.length;
  const title = `Untracked (${countExact ? "" : "at least "}${count} file${count === 1 ? "" : "s"}${grouped ? ', use untracked_mode="all" to expand' : ""})`;
  const groups = new Map<string, number>();
  if (grouped) {
    for (const file of untrackedPaths) {
      const slash = file.indexOf("/");
      const prefix = slash < 0 ? file : file.slice(0, slash + 1);
      groups.set(prefix, (groups.get(prefix) ?? 0) + 1);
    }
  }
  const fileRows = grouped
    ? [...groups].map(([name, number]) => `- ${labelGitPath(name)} (${number})`)
    : untrackedPaths.map((file) => `?? ${labelGitPath(file)}`);
  const rows = [...fileRows, ...untrackedDirectories.map((directory) => `?? ${labelGitPath(directory)}/ (directory; contents not counted)`)];
  const visible = hasUntracked && mode !== "none"
    ? boundedLines(rows.map(redactSensitiveText), untrackedBudget - Buffer.byteLength(title) - 49)
    : [];
  const budgetOmitted = mode !== "none" && rows.length > visible.length;
  const untrackedText = [
    ...(hasUntracked && mode !== "none" ? [title, ...visible, ...(budgetOmitted ? ["[Additional untracked entries omitted]"] : [])] : []),
    ...(!staged && options.untrackedTruncated ? ["Untracked status is incomplete. Some paths could not be checked."] : [])
  ].join("\n");
  const listed = grouped || mode === "none" ? 0 : Math.min(count, visible.length);
  const changedFiles = [...displayTracked, ...(grouped ? [] : visible)];
  const visiblePaths = [
    ...tracked.slice(0, displayTracked.length).map(({ file }) => file),
    ...untrackedPaths.slice(0, listed)
  ];
  return {
    status: [trackedStatus, untrackedText].filter(Boolean).join("\n"),
    trackedStatus, changedFiles, visiblePaths, untrackedText,
    changed: tracked.length || count || untrackedDirectories.length ? true
      : options.trackedTruncated || (!staged && options.untrackedTruncated) ? null : false,
    truncated: trackedIncomplete || options.untrackedTruncated === true || budgetOmitted,
    untracked: staged ? undefined : {
      mode, count, count_exact: countExact, listed, omitted: count - listed,
      ...(untrackedDirectories.length ? { directory_entries: untrackedDirectories.length } : {})
    }
  };
}
