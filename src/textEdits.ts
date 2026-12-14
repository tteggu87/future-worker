import { WorkspaceError } from "./guard.js";

export const MAX_EDIT_HUNKS = 32;

export interface TextEdit {
  old_text: string;
  new_text: string;
  start_line?: number;
  end_line?: number;
  replace_all?: boolean;
  expected_replacements?: number;
}

export function validateTextEdits(edits: readonly TextEdit[], maxBytes: number): number {
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_EDIT_HUNKS) {
    throw new WorkspaceError(`Provide between 1 and ${MAX_EDIT_HUNKS} edits per file.`);
  }
  let bytes = 0;
  for (const edit of edits) {
    if (typeof edit?.old_text !== "string" || !edit.old_text || typeof edit.new_text !== "string") {
      throw new WorkspaceError("Provide non-empty old_text and a string new_text in each edit.");
    }
    const { start_line: start, end_line: end } = edit;
    if ([start, end].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
        (start !== undefined && end !== undefined && end < start)) {
      throw new WorkspaceError("Use positive line numbers with end_line >= start_line.");
    }
    const expected = edit.expected_replacements;
    if ((edit.replace_all !== undefined && typeof edit.replace_all !== "boolean") ||
        (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1))) {
      throw new WorkspaceError("Use a boolean replace_all and a positive integer expected_replacements.");
    }
    bytes += Buffer.byteLength(edit.old_text) + Buffer.byteLength(edit.new_text);
    if (bytes > maxBytes) throw new WorkspaceError("Edit input exceeds the patch byte limit.");
    if ([edit.old_text, edit.new_text].some(value => value.includes("\0") || Buffer.from(value).toString("utf8") !== value)) {
      throw new WorkspaceError("Edits support UTF-8 text without NUL characters.");
    }
  }
  return bytes;
}

// Each range is relative to the text left by the preceding hunks. Keep the
// original line terminator in scope so an exact edit can remove a whole row.
function lineWindow(text: string, edit: TextEdit, label: string): [number, number] {
  const { start_line: first = 1, end_line: last } = edit;
  let start = 0;
  for (let line = 1; line < first; line++) {
    const next = text.indexOf("\n", start);
    if (next < 0) throw new WorkspaceError(`${label}: start_line is past the end of the file.`);
    start = next + 1;
  }
  if (last === undefined) return [start, text.length];
  let end = start;
  for (let line = first; line <= last; line++) {
    const next = text.indexOf("\n", end);
    if (next < 0) return [start, text.length];
    end = next + 1;
  }
  return [start, end];
}

// Keep dense replace_all requests bounded even if a one-byte pattern occurs
// millions of times. Batch complete matches so no match straddles a cut.
function replaceMatches(source: string, find: string, replacement: string, count: number): string {
  if (count < 16_384) return source.replaceAll(find, () => replacement);
  const blocks: string[] = [];
  let start = 0, offset = 0;
  for (let i = 1; i <= count; i++) {
    offset = source.indexOf(find, offset) + find.length;
    if (i % 16_384 === 0 || i === count) {
      blocks.push(source.slice(start, offset).split(find).join(replacement));
      start = offset;
    }
  }
  return blocks.join("") + source.slice(start);
}

export function applyTextEdits(
  before: string, edits: readonly TextEdit[], filename: string, maxBytes: number, legacySingle = false
): { text: string; replacements: number } {
  let text = before;
  let bytes = Buffer.byteLength(before);
  let replacements = 0;
  for (const [index, edit] of edits.entries()) {
    const { old_text: oldText, new_text: newText, replace_all: replaceAll, expected_replacements: expected } = edit;
    const label = `Edit ${index + 1} for ${filename}`;
    const [start, end] = lineWindow(text, edit, label);
    const selected = text.slice(start, end);
    let occurrences = 0;
    for (let offset = 0; ;) {
      const match = selected.indexOf(oldText, offset);
      if (match < 0) break;
      occurrences += 1;
      offset = match + oldText.length;
    }
    if (occurrences === 0) throw new WorkspaceError(`${label}: old_text was not found. Read the file and use an exact snippet.`);
    if (!replaceAll && occurrences !== 1) {
      throw new WorkspaceError(`${label}: old_text matched ${occurrences} times. Narrow start_line/end_line, use a more specific snippet or set replace_all=true.`);
    }
    if (expected !== undefined && expected !== occurrences) {
      throw new WorkspaceError(`${label}: expected ${expected} replacements but would perform ${occurrences}.`);
    }
    // Preserve JavaScript substitution tokens only in legacy single edits.
    // Bound expansion before building the result, including prefix/suffix tokens.
    let replacement = newText;
    if (legacySingle && !replaceAll && newText.includes("$")) {
      const at = selected.indexOf(oldText);
      let available = maxBytes - bytes + Buffer.byteLength(oldText);
      replacement = newText.replace(/\$([$&`'])/g, (_, token) => {
        const value = token === "$" ? "$" : token === "&" ? oldText :
          token === "`" ? selected.slice(0, at) : selected.slice(at + oldText.length);
        available -= Buffer.byteLength(value);
        if (available < 0) throw new WorkspaceError(`${label}: expanded replacement is too large.`);
        return value;
      });
    }
    bytes += occurrences * (Buffer.byteLength(replacement) - Buffer.byteLength(oldText));
    if (bytes > maxBytes) {
      throw new WorkspaceError(`${label}: edited file would be too large (${bytes} bytes). Limit: ${maxBytes} bytes.`);
    }
    const changed = replaceMatches(selected, oldText, replacement, occurrences);
    text = text.slice(0, start) + changed + text.slice(end);
    replacements += occurrences;
  }
  return { text, replacements };
}
