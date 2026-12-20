import { constants } from "node:fs";
import fsp from "node:fs/promises";
import { classifyLanguage } from "./analysis/classify.js";
import { matchDeclaration } from "./analysis/extract.js";
import { readScanLimit, type WorkspaceConfig } from "./config.js";
import { sha256, type ReadFileResult } from "./fsOps.js";
import { WorkspaceError, displayPath, isSubpath, type PathGuard, type Workspace } from "./guard.js";
import { redactSensitiveText } from "./redact.js";

export const DEFAULT_PREVIEW_BYTES = 64 * 1024;
const DEFAULT_LINE_BYTES = 16 * 1024;

type TruncationReason = "line_range" | "byte_budget" | "line_budget" | "response_budget";

export interface ScanBudget { remaining: number }
export class BatchScanBudgetExceeded extends WorkspaceError {}
export class FileScanLimitExceeded extends WorkspaceError {}

interface PreviewOptions {
  mode?: "lines" | "outline";
  startLine?: number;
  endLine?: number;
  maxBytes?: number;
  lineNumbers?: false;
  includeLineEnding?: boolean;
  redactPaths?: (text: string) => string;
}

export interface ReadPreviewResult extends Omit<ReadFileResult, "startLine" | "endLine"> {
  startLine: number | null;
  endLine: number | null;
  line_ending?: "LF" | "CRLF" | "mixed" | "none";
  outline_matches?: number;
  outline_returned?: number;
  returned_bytes: number;
  truncation_reasons: TruncationReason[];
  clipped_line?: { line: number; source_bytes: number; returned_bytes: number; preview_bytes?: number };
  sections?: Array<{ label: string; start_line: number | null; end_line: number | null; clipped_line?: ReadPreviewResult["clipped_line"] }>;
}

export async function readBoundedText(
  guard: PathGuard, workspace: Workspace, absPath: string, relPath: string, limit: number, scanBudget?: ScanBudget
): Promise<{ text: string; bytes: number }> {
  const canonical = await fsp.realpath(absPath);
  if (!isSubpath(canonical, workspace.root)) {
    throw new WorkspaceError(`Path resolves outside workspace root: ${relPath}`);
  }
  guard.assertNotBlocked(displayPath(canonical, workspace.root));
  const handle = await fsp.open(canonical, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new WorkspaceError(`Not a file: ${relPath}`);
    guard.assertSingleLinkFile(stat);
    if (stat.size > limit) {
      throw new FileScanLimitExceeded(`File is too large to scan (${stat.size} bytes). Limit: ${limit} bytes. Line ranges and max_bytes only limit the preview.`);
    }

    if (scanBudget && stat.size > scanBudget.remaining) throw new BatchScanBudgetExceeded("Batch scan budget exhausted.");
    const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, scanBudget?.remaining ?? Infinity));
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (result.bytesRead === 0) break;
      bytes += result.bytesRead;
      if (scanBudget) scanBudget.remaining -= result.bytesRead;
    }
    if (bytes > limit) throw new FileScanLimitExceeded(`File is too large to scan. Limit: ${limit} bytes.`);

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

function utf8Prefix(bytes: Buffer, limit: number): Buffer {
  if (bytes.length <= limit) return bytes;
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

// Keep a sparse index instead of allocating millions of strings for a short range.
// Offsets are in the decoded string. Only strip a CR when it belongs to a CRLF.
function indexLines(text: string) {
  const stride = 256;
  const offsets = [0];
  let length = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (length % stride === 0) offsets.push(i + 1);
    length++;
  }
  let next = 1, offset = 0;
  return {
    length,
    line(n: number) {
      if (n !== next) {
        const block = Math.floor((n - 1) / stride);
        offset = offsets[block];
        for (let i = block * stride + 1; i < n; i++) offset = text.indexOf("\n", offset) + 1;
      }
      const start = offset;
      const end = text.indexOf("\n", start);
      next = n + 1;
      offset = end + 1;
      if (end === -1) return text.slice(start);
      return text.slice(start, end > start && text[end - 1] === "\r" ? end - 1 : end);
    }
  };
}

type IndexedLines = ReturnType<typeof indexLines>;

function outlineLineNumbers(filePath: string, lines: IndexedLines, start: number, end: number): number[] {
  const language = classifyLanguage(filePath);
  const matches: number[] = [];
  // A Markdown range can start inside a fence opened on a preceding line.
  let fence = "";
  for (let n = language === "markdown" ? 1 : start; n <= end; n++) {
    const line = n === 1 ? lines.line(1).replace(/^\uFEFF/, "") : lines.line(n);
    if (language !== "markdown") {
      if (matchDeclaration(language, line)) matches.push(n);
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      const run = marker[1];
      const tail = line.slice(marker[0].length);
      if (fence) {
        if (run[0] === fence[0] && run.length >= fence.length && /^[ \t]*$/.test(tail)) fence = "";
      } else if (run[0] === "~" || !tail.includes("`")) {
        fence = run;
      }
    } else if (!fence && n >= start && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
      matches.push(n);
    }
  }
  return matches;
}

function classifyLineEndings(text: string): NonNullable<ReadPreviewResult["line_ending"]> {
  const crlf = text.includes("\r\n");
  const lf = /(?<!\r)\n/.test(text);
  if (/\r(?!\n)/.test(text) || (lf && crlf)) return "mixed";
  return crlf ? "CRLF" : lf ? "LF" : "none";
}

type SnapshotMetadata = Pick<ReadPreviewResult, "path" | "totalLines" | "bytes" | "sha256" | "line_ending">;
type SnapshotOptions = Pick<PreviewOptions, "includeLineEnding" | "redactPaths"> & { multipleRanges?: boolean };

// Keep the guarded source and the redacted display lines stable across ranges and response sizing.
export async function prepareTextPreviewSnapshot(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  filePath: string,
  options: SnapshotOptions,
  scanBudget?: ScanBudget
) {
  const resolved = guard.resolve(workspace, filePath);
  const input = await readBoundedText(guard, workspace, resolved.absPath, resolved.relPath, config.maxReadScanBytes ?? readScanLimit(), scanBudget);
  const originalLines = indexLines(input.text);
  // Redact the whole source before any partial line can leave the tool.
  const masked = redactSensitiveText(input.text);
  const safe = options.redactPaths?.(masked) ?? masked;
  const safeLines = safe === input.text ? originalLines : indexLines(safe);
  if (safeLines.length !== originalLines.length) throw new WorkspaceError("Cannot map masked lines to the source.");
  const metadata: SnapshotMetadata = {
    path: resolved.relPath, totalLines: originalLines.length, bytes: input.bytes, sha256: sha256(input.text),
    ...(scanBudget || options.includeLineEnding ? { line_ending: classifyLineEndings(input.text) } : {})
  };
  let fullOutline: number[] | undefined;
  return {
    metadata,
    lastContentLine: metadata.totalLines - Number(input.text.endsWith("\n")),
    // Numbered output adds more bytes per line than CRLF normalization removes.
    minNumberedBytes: safe.length,
    prepareRange(range: PreviewOptions) {
      return preparePreviewRange(config, metadata, originalLines, safeLines, range, scanBudget !== undefined, (start, end) => {
        if (!options.multipleRanges) return outlineLineNumbers(metadata.path, safeLines, start, end);
        fullOutline ??= outlineLineNumbers(metadata.path, safeLines, 1, metadata.totalLines);
        return fullOutline.filter(line => line >= start && line <= end);
      });
    }
  };
}

function preparePreviewRange(
  config: WorkspaceConfig,
  metadata: SnapshotMetadata,
  originalLines: IndexedLines,
  safeLines: IndexedLines,
  options: PreviewOptions,
  batch: boolean,
  getOutline: (start: number, end: number) => number[]
): (previewBytes: number) => ReadPreviewResult {
  const { path, totalLines, bytes, sha256, line_ending } = metadata;
  const startLine = Math.max(1, Math.floor(options.startLine ?? 1));
  const requestedEnd = Math.min(totalLines, Math.floor(options.endLine ?? totalLines));
  if (requestedEnd < startLine) {
    throw new WorkspaceError(`end_line (${requestedEnd}) must be >= start_line (${startLine}).`);
  }

  const outline = options.mode === "outline" ? getOutline(startLine, requestedEnd) : undefined;
  return (previewBytes: number) => {
    const maxBytes = Math.min(previewBytes, config.maxReadBytes);
    const lineLimit = options.maxBytes === undefined ? Math.min(DEFAULT_LINE_BYTES, maxBytes) : maxBytes;
    const width = String(requestedEnd).length;
    const output: string[] = [];
    const reasons: TruncationReason[] = [];
    if (!outline && (startLine > 1 || requestedEnd < totalLines)) reasons.push("line_range");
    let returnedBytes = 0;
    let clippedLine: ReadPreviewResult["clipped_line"];

    const count = outline?.length ?? (requestedEnd - startLine + 1);
    for (let index = 0; index < count; index++) {
      const line = outline ? outline[index] : startLine + index;
      const prefix = options.lineNumbers === false ? "" : `${String(line).padStart(width, " ")} | `;
      const overhead = Buffer.byteLength(prefix) + (output.length ? 1 : 0);
      const available = maxBytes - returnedBytes - overhead;
      if (available < 0) {
        reasons.push("byte_budget");
        break;
      }
      const value = safeLines.line(line);
      const limit = Math.min(available, lineLimit);
      // One extra UTF-16 unit detects clipping without encoding a whole minified file.
      const content = Buffer.from(value.slice(0, limit + 1), "utf8");
      const displayed = utf8Prefix(content, limit);
      const clipped = displayed.length < content.length;
      if (clipped) {
        reasons.push(lineLimit < available ? "line_budget" : "byte_budget");
        if (displayed.length || batch) {
          const previewBytes = Buffer.byteLength(value);
          const sourceBytes = originalLines === safeLines ? previewBytes : Buffer.byteLength(originalLines.line(line));
          clippedLine = {
            line, source_bytes: sourceBytes, returned_bytes: displayed.length,
            ...(batch && previewBytes !== sourceBytes ? { preview_bytes: previewBytes } : {})
          };
        }
      }
      if (clipped && displayed.length === 0) break;
      output.push(prefix + displayed.toString("utf8"));
      returnedBytes += overhead + displayed.length;
      if (clipped) break;
    }

    return {
      path,
      text: output.join("\n"),
      startLine: outline ? (output.length ? outline[0] : null) : startLine,
      endLine: outline ? (outline[output.length - 1] ?? null) : startLine + output.length - 1,
      ...(outline && { outline_matches: outline.length, outline_returned: output.length }),
      totalLines,
      bytes,
      sha256,
      ...(line_ending === undefined ? {} : { line_ending }),
      truncated: reasons.length > 0,
      returned_bytes: returnedBytes,
      truncation_reasons: reasons,
      ...(clippedLine ? { clipped_line: clippedLine } : {})
    };
  };
}

export async function prepareTextPreview(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath: string,
  options: PreviewOptions, scanBudget?: ScanBudget
): Promise<(previewBytes: number) => ReadPreviewResult> {
  const snapshot = await prepareTextPreviewSnapshot(config, guard, workspace, filePath, options, scanBudget);
  return snapshot.prepareRange(options);
}

export async function readTextPreview(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath: string, options: PreviewOptions = {}
): Promise<ReadPreviewResult> {
  const preview = await prepareTextPreview(config, guard, workspace, filePath, options);
  return preview(options.maxBytes ?? DEFAULT_PREVIEW_BYTES);
}
