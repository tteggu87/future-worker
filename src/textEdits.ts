import { WorkspaceError } from "./guard.js";

export const MAX_EDIT_HUNKS = 32;

export interface TextEdit {
  old_text: string;
  new_text: string;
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

export function applyTextEdits(
  before: string, edits: readonly TextEdit[], filename: string, maxBytes: number
): { text: string; replacements: number } {
  let text = before;
  let bytes = Buffer.byteLength(before);
  let replacements = 0;
  for (const [index, edit] of edits.entries()) {
    const { old_text: oldText, new_text: newText, replace_all: replaceAll, expected_replacements: expected } = edit;
    const label = `Edit ${index + 1} for ${filename}`;
    let occurrences = 0;
    for (let offset = 0; ;) {
      const match = text.indexOf(oldText, offset);
      if (match < 0) break;
      occurrences += 1;
      offset = match + oldText.length;
    }
    if (occurrences === 0) throw new WorkspaceError(`${label}: old_text was not found. Read the file and use an exact snippet.`);
    if (!replaceAll && occurrences !== 1) {
      throw new WorkspaceError(`${label}: old_text matched ${occurrences} times. Set replace_all=true or use a more specific snippet.`);
    }
    if (expected !== undefined && expected !== occurrences) {
      throw new WorkspaceError(`${label}: expected ${expected} replacements but would perform ${occurrences}.`);
    }
    bytes += occurrences * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
    if (bytes > maxBytes) {
      throw new WorkspaceError(`${label}: edited file would be too large (${bytes} bytes). Limit: ${maxBytes} bytes.`);
    }
    text = text.replaceAll(oldText, () => newText);
    replacements += occurrences;
  }
  return { text, replacements };
}
