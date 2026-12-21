import path from "node:path";
import { isManifestFile } from "./classify.js";
import { inDegreeByPath } from "./graph.js";
import type { AnalysisRelationship, AnalysisSearchIntent, InventoryFile, StructuredSearchMatch, WorkspaceAnalysis } from "./types.js";

const IMPORTANT_DOCUMENT = /(^|\/)(README|AGENTS)\.md$/i;
const IMPORTANT_HIGHLIGHT_LIMIT = 10;
const NESTED_DOCUMENT_LIMIT = 2;
const NESTED_DIRECTORY_LIMIT = 2;

export function rankImportantFiles(files: InventoryFile[], scope: string, relationships?: readonly AnalysisRelationship[]): string[] {
  const prefix = scope === "." ? "" : scope + "/";
  const degree = relationships ? inDegreeByPath(relationships) : new Map<string, number>();
  const candidates = files.filter((file) => file.role === "config" || IMPORTANT_DOCUMENT.test(file.path));
  const scored = candidates.map((file) => {
    const relative = file.path === scope ? "" : file.path.slice(prefix.length);
    const depth = relative.split("/").length - 1;
    const basename = path.posix.basename(file.path).toLowerCase();
    const isDocument = IMPORTANT_DOCUMENT.test(file.path);
    const isManifest = isManifestFile(file.path);
    let tier = 5;
    if (depth === 0 && basename === "agents.md") tier = 0;
    else if (depth === 0 && (isManifest || basename === "readme.md")) tier = 1;
    else if (depth === 0 && file.role === "config") tier = 2;
    else if (isManifest) tier = 3;
    else if (!isDocument && file.role === "config") tier = 4;
    return {
      path: file.path,
      tier,
      depth,
      nestedDocument: depth > 0 && isDocument,
      parent: path.posix.dirname(relative)
    };
  });
  scored.sort((a, b) =>
    a.tier - b.tier ||
    a.depth - b.depth ||
    (degree.get(b.path) ?? 0) - (degree.get(a.path) ?? 0) ||
    a.path.localeCompare(b.path)
  );

  const selected: string[] = [];
  const overflow: string[] = [];
  const directoryCounts = new Map<string, number>();
  let documentCount = 0;
  for (const candidate of scored) {
    const directoryCount = directoryCounts.get(candidate.parent) ?? 0;
    if (
      selected.length === IMPORTANT_HIGHLIGHT_LIMIT ||
      (candidate.nestedDocument && documentCount >= NESTED_DOCUMENT_LIMIT) ||
      (candidate.depth > 0 && directoryCount >= NESTED_DIRECTORY_LIMIT)
    ) {
      overflow.push(candidate.path);
      continue;
    }
    selected.push(candidate.path);
    if (candidate.nestedDocument) documentCount += 1;
    if (candidate.depth > 0) directoryCounts.set(candidate.parent, directoryCount + 1);
  }
  // Fill unused highlight slots with overflow in its original sorted order,
  // retaining every remaining candidate beyond the highlight limit as well.
  return [...selected, ...overflow];
}

const GROUPS = ["definitions", "references", "tests", "configuration", "documentation", "other"] as const;

export function emptySearchGroups(): Record<(typeof GROUPS)[number], StructuredSearchMatch[]> {
  return { definitions: [], references: [], tests: [], configuration: [], documentation: [], other: [] };
}

export function classifySearchIntent(query: string, requested: AnalysisSearchIntent = "auto", regex = false): Exclude<AnalysisSearchIntent, "auto"> {
  if (requested !== "auto") return requested;
  if (regex || /\s/.test(query) || /^['"].*['"]$/.test(query)) return "text";
  return /^[A-Za-z_$][\w$]*$/.test(query) ? "symbol" : "text";
}

export function sortStructuredMatches(matches: StructuredSearchMatch[]): StructuredSearchMatch[] {
  return matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
}

export function groupForFile(analysis: WorkspaceAnalysis, filePath: string, isDefinition: boolean): StructuredSearchMatch["group"] {
  if (isDefinition) return "definitions";
  const role = analysis.files.find((file) => file.path === filePath)?.role;
  if (role === "test") return "tests";
  if (role === "config") return "configuration";
  if (role === "docs") return "documentation";
  return "references";
}
