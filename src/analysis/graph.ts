import type { ExtractedFile } from "./extract.js";
import type { AnalysisRelationship, InventoryFile } from "./types.js";

export function buildRelationships(extractedFiles: ExtractedFile[], inventoryFiles: InventoryFile[], maxRelationships: number): AnalysisRelationship[] {
  const roles = new Map(inventoryFiles.map((file) => [file.path, file.role]));
  const relationships: AnalysisRelationship[] = [];
  for (const file of extractedFiles) {
    for (const { target, confidence, source } of file.imports) {
      if (relationships.length >= maxRelationships) return relationships;
      relationships.push({
        from: file.path,
        to: target,
        kind: roles.get(file.path) === "test" ? "tests" : "imports",
        confidence,
        source
      });
    }
  }
  return relationships;
}

export function inDegreeByPath(relationships: readonly AnalysisRelationship[]): Map<string, number> {
  const sources = new Map<string, Set<string>>();
  for (const { from, to } of relationships) {
    if (from === to) continue;
    const files = sources.get(to);
    if (files) files.add(from);
    else sources.set(to, new Set([from]));
  }
  return new Map(Array.from(sources, ([target, files]) => [target, files.size]));
}

export function reverseDependencies(relationships: AnalysisRelationship[], targetPath: string): AnalysisRelationship[] {
  return relationships.filter((relationship) => relationship.to === targetPath);
}
