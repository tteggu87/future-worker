import { z } from "zod";
import { WorkspaceError } from "../guard.js";
import type { prepareTextPreviewSnapshot, ReadPreviewResult } from "../readPreview.js";

export const readViewFields = {
  mode: z.enum(["lines", "outline", "overview", "head", "middle", "tail"]).optional().describe(
    "Omit to show the whole file if it fits, otherwise sample head, middle and tail. Use lines for sequential reading, outline for declarations or Markdown headings, overview for three samples, or head/middle/tail for one."
  ),
  line_count: z.int().min(1).max(1000).optional().describe("Lines per sample or around_line, including the target. Default 21."),
  around_line: z.int().min(1).optional().describe("Center a sample on this 1-based line. Use line_count=1 for the exact line."),
  start_line: z.int().min(1).optional().describe("First line of an inclusive lines or outline range."),
  end_line: z.int().min(1).optional().describe("Last line of an inclusive lines or outline range.")
};
export const readRanges = z.array(z.strictObject({ start_line: z.int().min(1), end_line: z.int().min(1) })).min(1).max(32);

type Selection = z.infer<z.ZodObject<typeof readViewFields>> & { ranges?: z.infer<typeof readRanges> };
type Snapshot = Awaited<ReturnType<typeof prepareTextPreviewSnapshot>>;
type Window = { start: number; end: number; anchor: number; label: string };

export function validateView({ mode, line_count, around_line, start_line, end_line, ranges }: Selection) {
  const sample = mode !== undefined && mode !== "lines" && mode !== "outline";
  const bounds = start_line !== undefined || end_line !== undefined;
  if ([sample, bounds, around_line !== undefined, ranges].filter(Boolean).length > 1 ||
      (mode === "outline" && around_line !== undefined)) {
    throw new WorkspaceError("Choose one selection: head/middle/tail/overview, around_line, start_line/end_line, or ranges.");
  }
  if (line_count !== undefined && !sample && around_line === undefined) {
    throw new WorkspaceError("Use line_count with head, middle, tail, overview or around_line.");
  }
  if (ranges?.some(r => r.end_line < r.start_line)) throw new WorkspaceError("Each end_line must be >= start_line.");
}

// Each window shares one validated, masked snapshot. Shrink leading context if
// a long line would otherwise hide the requested anchor (especially at EOF).
export function prepareReadView(snapshot: Snapshot, selection: Selection, maxBytes?: number) {
  const { mode, around_line, line_count = 21, start_line, end_line, ranges } = selection;
  const last = snapshot.lastContentLine;
  const center = Math.ceil(last / 2);
  function window(anchor: number, count: number, label: string): Window {
    if (anchor > snapshot.metadata.totalLines) throw new WorkspaceError(`Line ${anchor} is past the end of the file.`);
    const limit = Math.max(last, anchor);
    const start = Math.max(1, Math.min(anchor - Math.floor((count - 1) / 2), limit - count + 1));
    return { start, end: Math.min(limit, start + count - 1), anchor, label };
  }
  function render({ start, end, anchor }: Window, bytes: number) {
    for (;;) {
      const view = snapshot.prepareRange({ startLine: start, endLine: end, maxBytes })(bytes);
      if (start === anchor || ((view.endLine ?? 0) >= anchor && view.clipped_line?.line !== anchor)) return view;
      start = Math.ceil((start + anchor) / 2);
    }
  }
  if (ranges) {
    if (mode === "outline") throw new WorkspaceError("For a single path, use outline with start_line/end_line.");
    const windows = ranges.map(({ start_line: start, end_line: end }) => {
      if (start > snapshot.metadata.totalLines) throw new WorkspaceError(`Range starts past line ${snapshot.metadata.totalLines}.`);
      return { start, end, anchor: start, label: "Range" };
    });
    return (bytes: number) => combine(snapshot, windows, bytes, render);
  }
  if (around_line !== undefined || mode === "head" || mode === "middle" || mode === "tail") {
    const anchor = around_line ?? (mode === "head" ? 1 : mode === "middle" ? center : last);
    const target = window(anchor, line_count, "");
    return (bytes: number) => render(target, bytes);
  }
  const sequential = snapshot.prepareRange({
    mode: mode === "outline" ? "outline" : "lines", startLine: start_line, endLine: end_line, maxBytes
  });
  if (mode === "lines" || mode === "outline" || start_line !== undefined || end_line !== undefined || last < 2) return sequential;

  const count = Math.max(1, Math.min(line_count, Math.floor(last / 3)));
  const windows = [window(1, count, "Head")];
  if (last > 2) windows.push(window(center, count, "Middle"));
  windows.push(window(last, count, "Tail"));
  return (bytes: number) => {
    // Skip formatting a throwaway sequential preview when it cannot fit.
    if ((mode !== "overview" || last <= line_count * 3) && (snapshot.minNumberedBytes <= bytes || bytes < 1000)) {
      const plain = sequential(bytes);
      if (!plain.truncated || bytes < 1000) return plain;
    }
    return combine(snapshot, windows, bytes, render);
  };
}

function combine(snapshot: Snapshot, windows: Window[], bytes: number, render: (window: Window, bytes: number) => ReadPreviewResult): ReadPreviewResult {
  const sections: NonNullable<ReadPreviewResult["sections"]> = [];
  const parts: string[] = [];
  const reasons = new Set<ReadPreviewResult["truncation_reasons"][number]>(["line_range"]);
  let remaining = bytes - (windows.length - 1) * Buffer.byteLength("\n…\n");
  windows.forEach((window, index) => {
    const view = render(window, Math.max(0, Math.floor(remaining / (windows.length - index))));
    remaining -= view.returned_bytes;
    sections.push({
      label: window.label,
      start_line: view.text ? view.startLine : null, end_line: view.text ? view.endLine : null,
      ...(view.clipped_line && { clipped_line: view.clipped_line })
    });
    for (const reason of view.truncation_reasons) reasons.add(reason);
    if (view.text) parts.push(view.text);
  });
  const text = parts.join("\n…\n");
  return {
    ...snapshot.metadata,
    text, sections, startLine: null, endLine: null, returned_bytes: Buffer.byteLength(text),
    truncated: true, truncation_reasons: [...reasons]
  };
}

export function sectionSummary(view: ReadPreviewResult) {
  return view.sections?.map(s => s.label + " " + (s.start_line === null ? "skipped" :
    `${s.start_line}–${s.end_line}${s.clipped_line ? " (last line clipped)" : ""}`)).join("  ·  ");
}
