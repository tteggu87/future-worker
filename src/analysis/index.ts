import type { WorkspaceConfig } from "../config.js";
import fsp from "node:fs/promises";
import type { PathGuard, Workspace } from "../guard.js";
import { redactSensitiveText } from "../redact.js";
import { detectProjectTypes } from "./classify.js";
import { getCachedWorkspaceAnalysis, invalidateWorkspaceAnalysis, setCachedWorkspaceAnalysis } from "./cache.js";
import { extractWorkspaceFiles } from "./extract.js";
import { buildRelationships } from "./graph.js";
import { inventoryWorkspace } from "./inventory.js";
import { classifySearchIntent, emptySearchGroups, groupForFile, sortStructuredMatches } from "./rank.js";
import { DEFAULT_ANALYSIS_LIMITS, type AnalysisSearchIntent, type StructuredSearchMatch, type StructuredSearchResult, type WorkspaceAnalysis } from "./types.js";

function cacheKey(
  workspace: Workspace,
  scope: string,
  inventory: Awaited<ReturnType<typeof inventoryWorkspace>>,
  config: WorkspaceConfig,
  mode: "summary" | "symbols" | "full"
): string {
  return `${workspace.id}:${JSON.stringify([scope, mode, inventory.fingerprint, inventory.coverage.truncated, config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS])}`;
}

const PROJECT_MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gemfile",
  "composer.json",
  "makefile",
  "cmakelists.txt"
]);

function rankImportantFiles(files: WorkspaceAnalysis["files"], scope: string): string[] {
  const prefix = scope === "." ? "" : `${scope}/`;
  const candidates = files.filter((file) => file.role === "config" || /(^|\/)(README|AGENTS)\.md$/i.test(file.path));
  const scored = candidates.map((file) => {
    const relative = file.path === scope ? file.path : (prefix && file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path);
    const parts = relative.split("/");
    const depth = Math.max(0, parts.length - 1);
    const base = (parts[parts.length - 1] ?? "").toLowerCase();
    const isAgents = base === "agents.md";
    const isReadme = base === "readme.md";
    const isManifest = PROJECT_MANIFEST_NAMES.has(base);
    let tier = 5;
    if (depth === 0 && isAgents) tier = 0;
    else if (depth === 0 && (isManifest || isReadme)) tier = 1;
    else if (depth === 0 && file.role === "config") tier = 2;
    else if (isManifest) tier = 3;
    else if (file.role === "config") tier = 4;
    return { path: file.path, tier, depth };
  });
  scored.sort((a, b) => a.tier - b.tier || a.depth - b.depth || a.path.localeCompare(b.path));
  return scored.map((entry) => entry.path);
}

function areasFor(files: WorkspaceAnalysis["files"], scope: string): WorkspaceAnalysis["areas"] {
  const counts = new Map<string, { role: WorkspaceAnalysis["files"][number]["role"]; files: number }>();
  const prefix = scope === "." ? "" : scope + "/";
  for (const file of files) {
    const relative = file.path === scope ? "" : file.path.slice(prefix.length);
    const slash = relative.indexOf("/");
    const top = slash === -1 ? scope : prefix + relative.slice(0, slash);
    const current = counts.get(top) ?? { role: file.role, files: 0 };
    current.files += 1;
    if (current.role === "other" && file.role !== "other") current.role = file.role;
    counts.set(top, current);
  }
  return [...counts.entries()].map(([areaPath, value]) => ({ path: areaPath, ...value })).sort((a, b) => b.files - a.files || a.path.localeCompare(b.path));
}

function projectAnalysis(
  base: WorkspaceAnalysis,
  options: {
    includeSymbols: boolean;
    includeRelationships: boolean;
    inventoryCoverage: WorkspaceAnalysis["coverage"];
    key: string;
    hit: boolean;
  }
): WorkspaceAnalysis {
  const { includeSymbols, includeRelationships, inventoryCoverage, key, hit } = options;
  if (!includeSymbols && !includeRelationships) {
    const warnings = [...inventoryCoverage.warnings];
    return {
      ...base,
      symbols: [],
      relationships: [],
      coverage: {
        ...inventoryCoverage,
        analyzedFiles: 0,
        scannedBytes: 0,
        symbolCount: 0,
        relationshipCount: 0,
        truncated: inventoryCoverage.truncated,
        warnings
      },
      warnings,
      cache: { hit, key }
    };
  }
  const symbols = includeSymbols ? base.symbols : [];
  const relationships = includeRelationships ? base.relationships : [];
  const warnings = base.warnings.filter((warning) => {
    if (!includeSymbols && warning === "Symbol extraction reached its configured limit.") return false;
    if (!includeRelationships && warning === "Relationship extraction reached its configured limit.") return false;
    return true;
  });
  return {
    ...base,
    symbols,
    relationships,
    coverage: {
      ...base.coverage,
      symbolCount: symbols.length,
      relationshipCount: relationships.length,
      truncated: inventoryCoverage.truncated || warnings.length > inventoryCoverage.warnings.length,
      warnings
    },
    warnings,
    cache: { hit, key }
  };
}

export async function inspectWorkspace(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  options: { path?: string; includeIgnored?: boolean; includeSymbols?: boolean; includeRelationships?: boolean } = {}
): Promise<WorkspaceAnalysis> {
  if (config.analysisEnabled === false) throw new Error("Repository analysis is disabled.");
  const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const includeSymbols = options.includeSymbols !== false;
  const includeRelationships = options.includeRelationships !== false;
  const mode: "summary" | "symbols" | "full" = !includeSymbols && !includeRelationships
    ? "summary"
    : !includeRelationships
      ? "symbols"
      : "full";
  const scope = guard.resolve(workspace, options.path?.trim() ? options.path : ".").relPath;
  const inventory = await inventoryWorkspace(config, guard, workspace, scope, options.includeIgnored);
  const fullKey = cacheKey(workspace, scope, inventory, config, "full");
  const key = cacheKey(workspace, scope, inventory, config, mode);
  const cached = getCachedWorkspaceAnalysis(key) ?? (mode !== "full" ? getCachedWorkspaceAnalysis(fullKey) : undefined);
  if (cached) {
    return projectAnalysis(cached, {
      includeSymbols,
      includeRelationships,
      inventoryCoverage: inventory.coverage,
      key,
      hit: true
    });
  }

  const extraction = mode === "summary"
    ? { files: [], analyzedFiles: 0, scannedBytes: 0, truncated: false, skippedFiles: 0, unstableReads: 0, warnings: [] as string[] }
    : await extractWorkspaceFiles(config, guard, workspace, inventory.files, { includeImports: mode === "full" });
  // Always populate canonical symbols for mode === "full" so the full cache entry is never poisoned.
  const canonicalSymbols = mode === "summary" ? [] : extraction.files.flatMap((file) => file.symbols).slice(0, limits.maxSymbols);
  const relationshipLimit = limits.maxRelationships;
  const canonicalRelationships = mode === "full" ? buildRelationships(extraction.files, inventory.files, relationshipLimit + 1) : [];
  const relationshipsTruncated = canonicalRelationships.length > relationshipLimit;
  if (relationshipsTruncated) canonicalRelationships.pop();
  const languages = [...new Set(inventory.files.map((file) => file.language).filter((language) => language !== "unknown"))].sort();
  const warnings = [...inventory.coverage.warnings, ...extraction.warnings];
  if (relationshipsTruncated) warnings.push("Relationship extraction reached its configured limit.");
  const canonical: WorkspaceAnalysis = {
    schemaVersion: 1,
    workspaceId: workspace.id,
    root: workspace.root,
    scope,
    languages,
    projectTypes: detectProjectTypes(inventory.files),
    entrypoints: inventory.files.filter((file) => file.entrypoint).map((file) => file.path),
    importantFiles: rankImportantFiles(inventory.files, scope),
    areas: areasFor(inventory.files, scope),
    files: inventory.files,
    symbols: canonicalSymbols,
    relationships: canonicalRelationships,
    coverage: {
      ...inventory.coverage,
      analyzedFiles: extraction.analyzedFiles,
      scannedBytes: extraction.scannedBytes,
      symbolCount: canonicalSymbols.length,
      relationshipCount: canonicalRelationships.length,
      truncated: inventory.coverage.truncated || extraction.truncated || relationshipsTruncated,
      warnings
    },
    warnings,
    fingerprint: inventory.fingerprint,
    cache: { hit: false, key }
  };
  if (extraction.skippedFiles === 0 && extraction.unstableReads === 0) {
    setCachedWorkspaceAnalysis(key, canonical);
  }
  return projectAnalysis(canonical, {
    includeSymbols,
    includeRelationships,
    inventoryCoverage: inventory.coverage,
    key,
    hit: false
  });
}

const STRUCTURED_SEARCH_CONCURRENCY = 8;
const STRUCTURED_SEARCH_BATCH_SIZE = 32;

export async function searchWorkspaceStructured(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  options: { query: string; intent?: AnalysisSearchIntent; includeTests?: boolean; includeIgnored?: boolean; regex?: boolean; root?: string; maxResults?: number }
): Promise<StructuredSearchResult> {
  const query = options.query.trim();
  if (!query) throw new Error("query is required.");
  const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const maxSearchResults = config.maxSearchResults ?? 200;
  const intent = classifySearchIntent(query, options.intent ?? "auto", options.regex);
  const groups = emptySearchGroups();
  if (options.regex) {
    const warnings = ["Grouped results are unavailable for regular expression searches. Lexical regex matching remains delegated to ripgrep."];
    return {
      schemaVersion: 1,
      query,
      intent,
      groups,
      matches: [],
      coverage: {
        inventoryFiles: 0,
        analyzedFiles: 0,
        scannedBytes: 0,
        symbolCount: 0,
        relationshipCount: 0,
        truncated: true,
        warnings
      },
      warnings,
      cache: { hit: false, key: "regex-skipped" }
    };
  }
  const needsRelationships = intent === "references" || intent === "impact";
  const needsSymbols = intent !== "text";
  const needsRelatedFiles = options.includeTests || needsRelationships;
  const analysis = await inspectWorkspace(config, guard, workspace, {
    path: needsRelatedFiles ? undefined : options.root,
    includeIgnored: options.includeIgnored,
    includeSymbols: needsSymbols,
    includeRelationships: needsRelationships
  });
  const lowered = query.toLowerCase();
  const matches: StructuredSearchMatch[] = [];
  const warnings = [...analysis.warnings];
  const resultLimit = Math.max(1, Math.min(options.maxResults ?? maxSearchResults, maxSearchResults));
  const candidateLimit = Math.max(resultLimit, Math.min(resultLimit * 4, 20_000));
  const resolvedRoot = options.root?.trim() ? guard.resolve(workspace, options.root).relPath.replace(/^\.\/?$/, "") : "";
  const inScope = (filePath: string) => !resolvedRoot || filePath === resolvedRoot || filePath.startsWith(`${resolvedRoot}/`);
  const definitionsByPath = new Map<string, Map<number, WorkspaceAnalysis["symbols"][number]>>();
  for (const symbol of analysis.symbols) {
    const byLine = definitionsByPath.get(symbol.path) ?? new Map<number, WorkspaceAnalysis["symbols"][number]>();
    byLine.set(symbol.line, symbol);
    definitionsByPath.set(symbol.path, byLine);
  }
  let selectionBudgetReached = false;
  let scanBudgetReached = false;
  let candidateLimitReached = false;
  let skippedFiles = 0;

  const eligibleFiles: typeof analysis.files = [];
  let estimatedBytes = 0;
  for (const file of analysis.files) {
    if (file.generated || (!options.includeTests && file.role === "test")) continue;
    if (!inScope(file.path) && !(options.includeTests && file.role === "test")) continue;
    if (eligibleFiles.length >= limits.maxAnalyzedFiles || estimatedBytes + file.bytes > limits.maxScannedBytes) {
      selectionBudgetReached = true;
      break;
    }
    estimatedBytes += file.bytes;
    eligibleFiles.push(file);
  }

  let scannedBytes = 0;
  let scannedFiles = 0;
  for (let batchStart = 0; batchStart < eligibleFiles.length; batchStart += STRUCTURED_SEARCH_BATCH_SIZE) {
    const batch = eligibleFiles.slice(batchStart, batchStart + STRUCTURED_SEARCH_BATCH_SIZE);
    const perFileMatches = new Array<StructuredSearchMatch[] | undefined>(batch.length);
    const perFileBytes = new Array<number>(batch.length).fill(0);
    const remainingBudget = Math.max(1, candidateLimit - matches.length);
    let cursor = 0;

    async function scanWorker(): Promise<void> {
      while (cursor < batch.length) {
        const idx = cursor++;
        const file = batch[idx]!;
        let text: string;
        try {
          const resolved = guard.resolve(workspace, file.path);
          text = await fsp.readFile(resolved.absPath, "utf8");
        } catch {
          skippedFiles += 1;
          continue;
        }
        perFileBytes[idx] = Buffer.byteLength(text, "utf8");
        if (!text.toLowerCase().includes(lowered)) {
          perFileMatches[idx] = [];
          continue;
        }
        const definitions = definitionsByPath.get(file.path) ?? new Map();
        const lines = text.split(/\r?\n/);
        const found: StructuredSearchMatch[] = [];
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if (!line.toLowerCase().includes(lowered)) continue;
          const symbol = definitions.get(index + 1);
          const isDefinition = Boolean(symbol && symbol.name.toLowerCase() === lowered);
          const group = groupForFile(analysis, file.path, isDefinition);
          const reasons = isDefinition ? ["exact text match", "symbol definition"] : file.role === "test" ? ["exact text match", "related test"] : ["exact text match"];
          found.push({
            path: file.path,
            line: index + 1,
            text: redactSensitiveText(line.trim().slice(0, 400)),
            group,
            score: isDefinition ? 190 : file.role === "test" ? 160 : 100,
            reasons,
            confidence: isDefinition ? "strong" : "exact",
            source: "built-in analysis"
          });
          if (found.length > remainingBudget) break;
        }
        perFileMatches[idx] = found;
      }
    }

    const workerCount = Math.min(STRUCTURED_SEARCH_CONCURRENCY, batch.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => scanWorker()));
    }

    for (let i = 0; i < batch.length; i += 1) {
      const found = perFileMatches[i];
      if (!found) continue;
      if (scannedBytes + perFileBytes[i]! > limits.maxScannedBytes) {
        scanBudgetReached = true;
        break;
      }
      scannedBytes += perFileBytes[i]!;
      scannedFiles += 1;
      for (const match of found) {
        if (matches.length >= candidateLimit) {
          candidateLimitReached = true;
          break;
        }
        matches.push(match);
      }
      if (candidateLimitReached) break;
    }
    if (scanBudgetReached || candidateLimitReached) break;
  }

  const searchBudgetReached = selectionBudgetReached || scanBudgetReached;
  if (searchBudgetReached) warnings.push("Grouped search reached its configured file or byte limit.");
  if (skippedFiles) warnings.push(`Grouped search skipped ${skippedFiles} file${skippedFiles === 1 ? "" : "s"} that changed or became unreadable during analysis.`);

  if (intent === "references" || intent === "impact") {
    const definitionPaths = new Set(
      analysis.symbols
        .filter((symbol) => symbol.name.toLowerCase() === lowered)
        .map((symbol) => symbol.path)
    );
    for (const relationship of analysis.relationships) {
      if (!definitionPaths.has(relationship.to)) continue;
      const group = relationship.kind === "tests" ? "tests" : "references";
      if (group === "tests" && !options.includeTests) continue;
      const inferred = relationship.confidence === "inferred";
      const reason = `${inferred ? "possible " : ""}${relationship.kind === "tests" ? "dependent test" : "dependent module"}`;
      const score = inferred ? 90 : relationship.kind === "tests" ? 170 : 165;
      const existing = matches.find((match) => match.path === relationship.from && match.group === group);
      if (existing) {
        if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
        existing.score = Math.max(existing.score, score);
        if (!inferred) existing.confidence = relationship.confidence;
        continue;
      }
      if (matches.length >= candidateLimit) {
        candidateLimitReached = true;
        continue;
      }
      matches.push({
        path: relationship.from,
        line: 1,
        text: `${relationship.kind} ${relationship.to}`,
        group,
        score,
        reasons: [reason, `${relationship.kind} relationship`],
        confidence: relationship.confidence,
        source: relationship.source
      });
    }
  }

  if (candidateLimitReached) warnings.push(`Grouped search retained the first ${candidateLimit} candidates before ranking.`);

  for (const match of sortStructuredMatches(matches).slice(0, resultLimit)) groups[match.group].push(match);
  return {
    schemaVersion: 1,
    query,
    intent,
    groups,
    matches: Object.values(groups).flat(),
    coverage: {
      ...analysis.coverage,
      analyzedFiles: Math.max(analysis.coverage.analyzedFiles, scannedFiles),
      scannedBytes: Math.max(analysis.coverage.scannedBytes, scannedBytes),
      truncated: analysis.coverage.truncated || searchBudgetReached || candidateLimitReached || skippedFiles > 0,
      warnings
    },
    warnings,
    cache: analysis.cache
  };
}

export { invalidateWorkspaceAnalysis } from "./cache.js";
export { reviewWorkspaceChanges } from "./impact.js";
export { listAnalysisProviders, normalizeProviderPaths, registerAnalysisProvider } from "./providers.js";
export { DEFAULT_ANALYSIS_LIMITS } from "./types.js";
export type * from "./types.js";
