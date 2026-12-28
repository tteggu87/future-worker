import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, type PathGuard, type Workspace } from "../guard.js";
import {
  BatchScanBudgetExceeded, DEFAULT_PREVIEW_BYTES, FileScanLimitExceeded, prepareTextPreviewSnapshot,
  type ReadPreviewResult, type ScanBudget
} from "../readPreview.js";
import { textResult } from "./contracts.js";
import { prepareReadView, readRanges, readViewFields, sectionSummary, validateView } from "./readViews.js";

const MAX_BATCH_FILES = 32;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_BYTES = 512 * 1024;

type LineRange = z.infer<typeof readRanges>[number];
export const batchReadFile = z.strictObject({
  path: z.string().min(1).max(512).describe("Workspace-relative file path, up to 512 UTF-8 bytes."),
  ...readViewFields,
  ranges: readRanges
    .describe("Inclusive line ranges from one file snapshot. Use instead of start_line and end_line.").optional()
});
export type BatchFile = z.infer<typeof batchReadFile>;
export const batchReadFiles = z.array(batchReadFile).min(1).max(MAX_BATCH_FILES).describe(
  'Put distinct paths in one array. Select a view on each entry or use ranges for multiple intervals. Up to 32 ranges across the request, counting each item without ranges as one.'
);

type LineRetry = { workspace_id: string; path: string; start_line: number; end_line: number; max_bytes: number };
type Retry = { retry_read?: LineRetry; retry_unavailable?: "line_exceeds_read_limit" };
type RangeEntry = Retry & {
  requested: LineRange;
  actual: LineRange | null;
  status: "ok" | "truncated" | "skipped" | "error";
  text?: string;
  returned_bytes?: number;
  reason?: string;
  clipped_line?: ReadPreviewResult["clipped_line"];
};
type SingleEntry = ReadPreviewResult & Retry & { status: "ok" };
type MultiEntry = Pick<ReadPreviewResult, "path" | "bytes" | "sha256" | "line_ending" | "totalLines" | "returned_bytes">
  & { status: "ok"; ranges: RangeEntry[] };
type FailedEntry = { path: string; status: "skipped" | "error"; reason: string; input_index?: number; ranges?: RangeEntry[] };
type BatchEntry = SingleEntry | MultiEntry | FailedEntry;

function validatePaths(files: readonly BatchFile[]): void {
  if (!files.length || files.length > MAX_BATCH_FILES) throw new WorkspaceError("Provide 1 to 32 paths in files.");
  const seen = new Set<string>();
  let ranges = 0;
  for (const file of files) {
    const name = file.path;
    if (!name || Buffer.byteLength(name) > 512 || path.win32.isAbsolute(name) ||
        /^[a-z]:|^~(?:[/\\]|$)|[\\\x00-\x1f\x7f]/i.test(name) || name.split("/").includes("..")) {
      throw new WorkspaceError("Provide explicit workspace-relative file paths up to 512 UTF-8 bytes.");
    }
    const normalized = path.posix.normalize(name).replace(/\/$/, "");
    const key = process.platform === "linux" ? normalized : normalized.normalize("NFC").toLowerCase();
    if (normalized === "." || seen.has(key)) throw new WorkspaceError("Provide distinct normalized file paths.");
    validateView(file);
    if (file.ranges !== undefined) {
      if (!readRanges.safeParse(file.ranges).success) throw new WorkspaceError("Provide 1 to 32 ranges per file.");
    } else if (file.start_line !== undefined && file.end_line !== undefined && file.end_line < file.start_line) {
      throw new WorkspaceError("end_line must be greater than or equal to start_line.");
    }
    ranges += file.ranges?.length ?? 1;
    if (ranges > MAX_BATCH_FILES) throw new WorkspaceError("Provide no more than 32 total read ranges.");
    seen.add(key);
  }
}

function renderEntry(entry: BatchEntry, redactPaths?: (text: string) => string) {
  const display = { ...entry, path: redactPaths?.(entry.path) ?? entry.path };
  let title = `${display.path}  status=${entry.status}`;
  if (entry.status === "ok") {
    title += `  sha256=${entry.sha256}  line_ending=${entry.line_ending}`;
    if ("text" in entry) {
      title += `  lines=${sectionSummary(entry) ?? `${entry.startLine ?? "-"}-${entry.endLine ?? "-"}`}  truncated=${entry.truncated}` +
        (entry.truncated ? ` (${entry.truncation_reasons.join(", ")})` : "");
    }
  } else {
    title += `  reason=${entry.reason}`;
    if (entry.reason === "scan_budget") title += "  Retry separately with read and path.";
  }
  const lines = [title];
  if ("ranges" in entry) {
    for (const range of entry.ranges ?? []) {
      lines.push(`Requested ${range.requested.start_line}-${range.requested.end_line}  status=${range.status}  lines=${range.actual?.start_line ?? "-"}-${range.actual?.end_line ?? "-"}` +
        (range.reason ? `  reason=${range.reason}` : ""));
      appendPreview(lines, range);
    }
  } else if (entry.status === "ok") {
    appendPreview(lines, entry);
  }
  const text = lines.join("\n");
  const result = textResult(text, display);
  const body = result.content[0].text as string;
  const item = result.structuredContent as BatchEntry;
  // Both representations travel in the tool result. Include JSON escaping and separators.
  const cost = Buffer.byteLength(JSON.stringify(body)) + Buffer.byteLength(JSON.stringify(item)) + 6;
  return { body, item, cost };
}

function appendPreview(lines: string[], entry: Retry & { text?: string }): void {
  if (entry.retry_read) lines.push(`Read the complete clipped line with read: ${JSON.stringify(entry.retry_read)}`);
  if (entry.retry_unavailable) lines.push("The complete clipped line exceeds the single-file read limit. Use search to locate a shorter exact target.");
  if (entry.text) lines.push(entry.text);
}

function unavailableRange(requested: LineRange, status: "skipped" | "error", reason: string): RangeEntry {
  return { requested, actual: null, status, reason };
}

// Path masking can expand the name itself beyond its wire share. Retain the
// original request position without returning an unsafe or truncated path.
function metadataOverflow(index: number, entry: BatchEntry) {
  const status = entry.status === "error" ? "error" : "skipped";
  return renderEntry({
    path: `[requested file ${index + 1}]`, input_index: index,
    status, reason: "response_budget",
    ...("ranges" in entry && entry.ranges && {
      ranges: entry.ranges.map(range => unavailableRange(range.requested, status, "response_budget"))
    })
  });
}

// Common registration adds tags and applies the final output path mask.
// Enforce the bound on exactly the JSON result that MCP will serialize.
export function boundTaggedBatchRead(result: any): void {
  if (Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES) return;
  const files: BatchEntry[] = result.structuredContent.files;
  let remaining = MAX_RESULT_BYTES - 1024;
  let returned = 0;
  const text: string[] = ["Batch response budget reached. Retry skipped entries by their original request position."];
  result.structuredContent.files = files.map((entry, index) => {
    let fragment = renderEntry(entry);
    if (fragment.cost > Math.floor(remaining / (files.length - index))) fragment = metadataOverflow(index, entry);
    remaining -= fragment.cost;
    if (fragment.item.status === "ok") returned += fragment.item.returned_bytes;
    text.push(fragment.body);
    return fragment.item;
  });
  result.structuredContent.returned_bytes = returned;
  result.content = [{ type: "text", text: text.join("\n\n") }];
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
    throw new WorkspaceError("The final batch read response exceeds its byte limit. Request fewer files.");
  }
}

function lineRetry(
  config: WorkspaceConfig, workspace: Workspace, view: ReadPreviewResult, redactPaths?: (text: string) => string
): Retry {
  const clipped = view.clipped_line;
  if (!clipped) return {};
  const required = (clipped.preview_bytes ?? clipped.source_bytes) + String(clipped.line).length + 3; // "N | " prefix.
  if (required > config.maxReadBytes) return { retry_unavailable: "line_exceeds_read_limit" };
  return {
    retry_read: {
      workspace_id: workspace.id, path: redactPaths?.(view.path) ?? view.path,
      start_line: clipped.line, end_line: clipped.line, max_bytes: Math.max(1000, required)
    }
  };
}

async function prepareMultiRangeEntry(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace,
  file: BatchFile, ranges: LineRange[], scan: ScanBudget, redactPaths?: (text: string) => string
) {
  const snapshot = await prepareTextPreviewSnapshot(config, guard, workspace, file.path, {
    multipleRanges: true, redactPaths
  }, scan);
  const previews = ranges.map(requested => {
    if (requested.start_line > snapshot.metadata.totalLines) {
      return unavailableRange(requested, "error", "start_after_eof");
    }
    return snapshot.prepareRange({ mode: file.mode === "outline" ? "outline" : "lines", startLine: requested.start_line, endLine: requested.end_line });
  });
  let beforeWireFit: number[] = [];
  return (budget: number, wireClipped = false) => {
    let returnedBytes = 0;
    const entries = previews.map((preview, index): RangeEntry => {
      if (typeof preview !== "function") return preview;
      const requested = ranges[index];
      const share = Math.floor((budget - returnedBytes) / (ranges.length - index));
      const view = preview(share);
      const budgetReason = view.truncation_reasons.find(reason => reason !== "line_range");
      const reducedByWire = wireClipped && view.returned_bytes < (beforeWireFit[index] ?? 0);
      const reason = budgetReason && (reducedByWire ? "response_budget" : budgetReason);
      returnedBytes += view.returned_bytes;
      return {
        requested,
        actual: view.returned_bytes && view.startLine !== null && view.endLine !== null
          ? { start_line: view.startLine, end_line: view.endLine } : null,
        status: reason ? (view.returned_bytes ? "truncated" : "skipped") : "ok",
        ...(view.returned_bytes > 0 && { text: view.text, returned_bytes: view.returned_bytes }),
        ...(reason && { reason }),
        ...(view.clipped_line && { clipped_line: view.clipped_line }),
        ...lineRetry(config, workspace, view, redactPaths)
      };
    });
    if (!wireClipped) beforeWireFit = entries.map(entry => entry.returned_bytes ?? 0);
    return renderEntry({ ...snapshot.metadata, status: "ok", ranges: entries, returned_bytes: returnedBytes }, redactPaths);
  };
}

export async function readBatchToolResult(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, files: readonly BatchFile[],
  maxBytes?: number, redactPaths?: (text: string) => string
) {
  validatePaths(files);
  const entries: BatchEntry[] = [];
  const sections: string[] = [];
  const scan = { remaining: MAX_SCAN_BYTES };
  const bodyBudget = Math.min(maxBytes ?? DEFAULT_PREVIEW_BYTES, config.maxReadBytes);
  let returnedBytes = 0;
  // Covers the summary, counters, workspace ID and normal registration tags.
  let envelopeLeft = MAX_RESULT_BYTES - 1024;
  for (const [index, file] of files.entries()) {
    const left = files.length - index;
    const share = Math.floor((bodyBudget - returnedBytes) / left);
    const wireShare = Math.floor(envelopeLeft / left);
    let rendered;
    try {
      let fit;
      if (file.ranges) {
        fit = await prepareMultiRangeEntry(config, guard, workspace, file, file.ranges, scan, redactPaths);
      } else {
        const snapshot = await prepareTextPreviewSnapshot(config, guard, workspace, file.path, { redactPaths }, scan);
        const preview = prepareReadView(snapshot, file);
        fit = (bytes: number, wireClipped = false) => {
          const view = preview(bytes);
          if (!view.returned_bytes) view.startLine = view.endLine = null;
          if (wireClipped) {
            view.truncated = true;
            view.truncation_reasons.push("response_budget");
          }
          return renderEntry({ ...view, status: "ok", ...lineRetry(config, workspace, view, redactPaths) }, redactPaths);
        };
      }
      rendered = fit(share);
      if (rendered.cost > wireShare) {
        // Re-render the same guarded snapshot. Never rescan source or clip a digest/header.
        let low = 0, high = rendered.item.status === "ok" ? rendered.item.returned_bytes : share;
        rendered = fit(0, true);
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const candidate = fit(mid, true);
          if (candidate.cost <= wireShare) { rendered = candidate; low = mid + 1; }
          else high = mid - 1;
        }
      }
    } catch (error) {
      const skipped = error instanceof BatchScanBudgetExceeded;
      const status = skipped ? "skipped" : "error";
      const reason = skipped ? "scan_budget" : error instanceof FileScanLimitExceeded ? "file_too_large" : "unavailable";
      rendered = renderEntry({
        path: file.path, status, reason,
        ...(file.ranges && { ranges: file.ranges.map(range => unavailableRange(range, status, reason)) })
      }, redactPaths);
    }
    if (rendered.cost > wireShare) rendered = metadataOverflow(index, rendered.item);
    entries.push(rendered.item);
    sections.push(rendered.body);
    if (rendered.item.status === "ok") returnedBytes += rendered.item.returned_bytes;
    envelopeLeft -= rendered.cost;
  }
  const scannedBytes = MAX_SCAN_BYTES - scan.remaining;
  const successes = entries.filter(entry => entry.status === "ok").length;
  const summary = `Read ${successes} of ${entries.length} requested files. Preview bytes: ${returnedBytes}. Scanned bytes: ${scannedBytes}.\nOmit display line numbers in edits. For a clipped target, use its single-file retry with the original requested path.`;
  const result = textResult(summary, { workspace_id: workspace.id, scanned_bytes: scannedBytes, returned_bytes: returnedBytes });
  result.content[0].text += "\n\n" + sections.join("\n\n");
  result.structuredContent.files = entries;
  return result;
}
