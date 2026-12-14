import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import type { DiffResult } from "./fsOps.js";
import { hasSecretValue, redactSensitiveText } from "./redact.js";

function clip(text: string, maxChars: number): string {
  return text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
}

// Diff only the changed span plus full context lines. The prefix and suffix
// passes operate on UTF-16 offsets and never allocate an array of source lines.
export function largeFileDiff(oldText: string, newText: string, relPath: string, maxChars: number): DiffResult {
  const partial = { changed: true, additions: 0, deletions: 0, statsIncomplete: true, previewTruncated: true } as const;
  if (maxChars <= 0 || hasSecretValue(oldText) || hasSecretValue(newText)) return { ...partial, diff: "" };

  let first = 0, line = 1;
  while (first < oldText.length && oldText.charCodeAt(first) === newText.charCodeAt(first)) {
    if (oldText.charCodeAt(first) === 10) line++;
    first++;
  }
  let start = first ? oldText.lastIndexOf("\n", first - 1) + 1 : 0;
  let skipped = line - 1;
  for (let i = 0; i < 3 && start > 0; i++) {
    start = start === 1 ? 0 : oldText.lastIndexOf("\n", start - 2) + 1;
    skipped--;
  }
  let end = oldText.length, nextEnd = newText.length;
  while (end > first && nextEnd > first && oldText.charCodeAt(end - 1) === newText.charCodeAt(nextEnd - 1)) {
    end--;
    nextEnd--;
  }
  for (let i = 0; i <= 3 && end < oldText.length; i++) {
    const newline = oldText.indexOf("\n", end);
    const after = newline < 0 ? oldText.length : newline + 1;
    nextEnd += after - end;
    end = after;
  }

  // A wide line or distant edits can still span the whole file. In that case
  // describe just the first difference, without presenting a patch to apply.
  function excerpt(): DiffResult {
    const sample = (source: string) => source.slice(Math.max(0, first - 100), first + 150)
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
    const text = `First change in ${relPath} at line ${line} (partial preview)\n-${sample(oldText)}\n+${sample(newText)}`;
    return { ...partial, diff: clip(redactSensitiveText(text), maxChars) };
  }
  if (Math.max(end, nextEnd) - start > 64 * 1024) return excerpt();
  const before = oldText.slice(start, end), after = newText.slice(start, nextEnd);
  for (const source of [before, after]) {
    let previous = 0;
    for (let row = 0; previous < source.length; row++) {
      const newline = source.indexOf("\n", previous);
      if (row >= 4096 || (newline < 0 ? source.length : newline) - previous > 4096) return excerpt();
      if (newline < 0) break;
      previous = newline + 1;
    }
  }
  const patch = structuredPatch(`a/${relPath}`, `b/${relPath}`, before, after, undefined, undefined,
    { context: 3, timeout: 100, maxEditLength: 4096 });
  if (!patch) return excerpt();
  let additions = 0, deletions = 0;
  for (const hunk of patch.hunks) {
    hunk.oldStart += skipped;
    hunk.newStart += skipped;
    for (const row of hunk.lines) {
      if (row[0] === "+") additions++;
      if (row[0] === "-") deletions++;
    }
  }
  const diff = redactSensitiveText(formatPatch(patch, FILE_HEADERS_ONLY)).replace(/\n$/, "");
  return { diff: clip(diff, maxChars), additions, deletions, changed: true,
    ...(diff.length > maxChars ? { previewTruncated: true } : {}) };
}
