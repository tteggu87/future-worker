import { z } from "zod";
import type { StructuredSearchResult } from "../analysis/index.js";
import { readScanLimit, type WorkspaceConfig } from "../config.js";
import { fileDigest, readFileImage } from "../fileImages.js";
import { WorkspaceError, type PathGuard, type Workspace } from "../guard.js";
import { readHint, searchWorkspace } from "../searchOps.js";
import {
  READ_ONLY_ANNOTATIONS,
  limitInt,
  parseBool,
  textResult,
  type RegisterTool,
  type WorkspaceIdSchema,
  type WorkspaceToolContext
} from "./contracts.js";

const MAX_SEARCH_QUERIES = 5;
const MAX_SEARCH_SHA256_FILES = 8;
const MAX_SEARCH_SHA256_TOTAL_BYTES = 16 * 1024 * 1024;
const STRUCTURED_SEARCH_SUMMARY_MAX_BYTES = 1800;
const STRUCTURED_SEARCH_VIEW_MAX_BYTES = 6 * 1024;
const STRUCTURED_SEARCH_GROUP_LABELS = [
  ["definitions", "Definitions"],
  ["references", "References"],
  ["tests", "Tests"],
  ["configuration", "Configuration"],
  ["documentation", "Documentation"],
  ["other", "Other"]
] as const;

export function analysisTextLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}`<>]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function detectLineEnding(data: Buffer): "LF" | "CRLF" | "mixed" | "none" {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === 0x0a) {
      if (i > 0 && data[i - 1] === 0x0d) crlf += 1;
      else lf += 1;
    }
  }
  if (crlf && lf) return "mixed";
  if (crlf) return "CRLF";
  if (lf) return "LF";
  return "none";
}

function boundedSearchLines(lines: string[], maxBytes: number): string[] {
  const bounded: string[] = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (bounded.length ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) {
      const remaining = maxBytes - usedBytes - (bounded.length ? 1 : 0) - Buffer.byteLength("…");
      if (remaining > 0) {
        const prefix = new TextDecoder().decode(Buffer.from(line).subarray(0, remaining), { stream: true });
        bounded.push(prefix + "…");
      }
      break;
    }
    bounded.push(line);
    usedBytes += lineBytes;
  }
  return bounded;
}

export function structuredSearchText(analysis: StructuredSearchResult, grouped: boolean): string {
  const statusLabels = {
    ok: "",
    partial: " (partial)",
    lexical_fallback: " (lexical fallback, lexical results only)",
    disabled: " (disabled, lexical results only)",
    error: " (error, lexical results only)"
  };
  const header = [`Analysis — ${analysis.intent}${statusLabels[analysis.status]}`];
  const groups = STRUCTURED_SEARCH_GROUP_LABELS.filter(([key]) => analysis.groups[key].length);
  const maxBytes = grouped ? STRUCTURED_SEARCH_VIEW_MAX_BYTES : STRUCTURED_SEARCH_SUMMARY_MAX_BYTES;
  const warnings = boundedSearchLines(
    [...new Set([...analysis.warnings, ...analysis.coverage.warnings].filter(Boolean))]
      .map(warning => `Warning — ${analysisTextLabel(warning)}`),
    Math.floor(maxBytes / 3)
  );
  const footer = grouped ? [...warnings, readHint(analysis.matches).trim()] : warnings;
  if (groups.length) {
    header.push(`Returned — ${groups.map(([key, label]) => `${analysis.groups[key].length} ${label.toLowerCase()}`).join(", ")}`);
  } else if (analysis.status === "ok" || analysis.status === "partial") {
    header.push("Returned — no structured matches");
  }
  const groupBudget = Math.floor((maxBytes - Buffer.byteLength([...header, ...footer].join("\n")) - groups.length) / Math.max(1, groups.length));
  const sections = groups.flatMap(([key, label]) => {
    const items = analysis.groups[key];
    const location = (item: StructuredSearchResult["matches"][number]) =>
      `${analysisTextLabel(item.path)}:${item.line}`;
    const inference = (item: StructuredSearchResult["matches"][number]) => item.confidence === "inferred" ? " (inferred)" : "";
    return grouped
      ? boundedSearchLines([label, ...items.map(item => `${location(item)}:${inference(item)} ${analysisTextLabel(item.text.trim())}`)], groupBudget)
      : boundedSearchLines([`${label} — ${items.slice(0, 2).map(item => location(item) + inference(item)).join(", ")}`], groupBudget);
  });
  return [...header, ...sections, ...footer].join("\n");
}

export async function collectMatchedFileDigests(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  matchedPaths: readonly string[]
) {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rel of matchedPaths) {
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    unique.push(rel);
  }
  const selected = unique.slice(0, MAX_SEARCH_SHA256_FILES);
  const omitted = Math.max(0, unique.length - selected.length);
  const fileByteLimit = config.maxReadScanBytes ?? readScanLimit();
  let remaining = MAX_SEARCH_SHA256_TOTAL_BYTES;
  const fileSha256: Record<string, string> = {};
  const fileMetadata: Array<{ path: string; sha256: string; bytes: number; line_ending: "LF" | "CRLF" | "mixed" | "none" }> = [];
  for (const rel of selected) {
    if (remaining <= 0) break;
    try {
      const resolved = guard.resolve(workspace, rel);
      const image = await readFileImage(resolved.absPath, Math.min(fileByteLimit, remaining), rel);
      if (!image || image.data.includes(0)) continue;
      remaining -= image.data.length;
      const digest = fileDigest(image.data);
      const lineEnding = detectLineEnding(image.data);
      fileSha256[rel] = digest;
      fileMetadata.push({ path: rel, sha256: digest, bytes: image.data.length, line_ending: lineEnding });
    } catch {
      // Skip files that disappeared, exceed scan limits, or cannot be verified safely.
    }
  }
  const lines = fileMetadata.map(item => `- ${item.path}: ${item.sha256} (${item.line_ending}, ${item.bytes} bytes)`);
  if (omitted > 0) lines.push(`(${omitted} additional matched file${omitted === 1 ? "" : "s"} omitted from SHA-256 summary.)`);
  const textSection = lines.length ? `## File SHA-256\n${lines.join("\n")}` : "";
  return {
    file_sha256: fileSha256,
    file_metadata: fileMetadata,
    ...(omitted > 0 ? { file_sha256_omitted: omitted } : {}),
    textSection
  };
}

export function registerSearchTool(
  register: RegisterTool,
  { config, guard, workspaces }: WorkspaceToolContext,
  readWorkspaceId: WorkspaceIdSchema
): void {
  register("search", {
    title: "Search Files",
    description: "Search text, regex (with ripgrep), or structured symbol/reference/impact queries in workspace files. Pass query for a single search or queries (1 to 5 items) for a multi-query batch; pass include_sha256=true to also return full-file SHA-256 digests for up to 8 matched files.",
    inputSchema: {
      workspace_id: readWorkspaceId,
      query: z.string().min(1).max(1024).optional().describe("Text or regex to search for. Provide either query or queries (or symbol)."),
      queries: z.array(z.string().min(1).max(1024)).min(1).max(MAX_SEARCH_QUERIES).optional()
        .describe("Run 1 to 5 searches in one call sharing scope and options. Use instead of query."),
      regex: z.boolean().optional().describe("Treat query/queries as bounded regular expressions using ripgrep. Default: false."),
      path: z.string().optional().describe("Directory or file relative to workspace root. Default: ."),
      root: z.string().optional().describe("Alias for path."),
      glob: z.string().max(256).optional().describe("Optional glob, for example src/**/*.ts."),
      include_hidden: z.boolean().optional().describe("Include hidden files that are not blocked. Default: false."),
      include_ignored: z.boolean().optional().describe("Include generated and cache files skipped by exploration."),
      max_results: z.number().int().min(1).max(2000).optional().describe("Maximum results (per query when using queries)."),
      intent: z.enum(["auto", "text", "symbol", "references", "impact"]).optional().describe("Optional structured search intent."),
      symbol: z.string().optional().describe("Optional symbol query. Uses repository analysis and overrides query text."),
      include_tests: z.boolean().optional().describe("Include related tests in structured results. Default: false."),
      include_sha256: z.boolean().optional().describe("Include full-file SHA-256 digests and line endings for up to 8 distinct matched files. Default: false.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    if (args.symbol !== undefined && args.queries !== undefined) {
      throw new WorkspaceError("Use either symbol or queries, not both.");
    }
    if (args.symbol === undefined && (args.query === undefined) === (args.queries === undefined)) {
      throw new WorkspaceError("Provide either query or queries (or symbol).");
    }
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const maxSearchResults = config.maxSearchResults ?? 200;
    const includeSha256 = parseBool(args.include_sha256, false);
    const sharedFilters = {
      regex: parseBool(args.regex, false),
      root: args.path ?? args.root ?? ".",
      glob: args.glob,
      includeHidden: parseBool(args.include_hidden, false),
      includeIgnored: parseBool(args.include_ignored, false),
      intent: args.intent,
      includeTests: args.include_tests === undefined ? undefined : parseBool(args.include_tests, false)
    };
    const renderOne = (result: Awaited<ReturnType<typeof searchWorkspace>>) => {
      const grouped = Boolean(
        result.analysis &&
        result.analysis.status === "ok" &&
        result.analysis.matches.length > 0 &&
        !args.glob &&
        !sharedFilters.includeHidden &&
        !sharedFilters.includeIgnored
      );
      let text = result.text;
      if (result.analysis) {
        const analysisText = structuredSearchText(result.analysis, grouped);
        text = grouped ? analysisText : `${result.text}\n\n${analysisText}`;
      }
      const matchedPaths = (grouped && result.analysis ? result.analysis.matches : result.matches).map(m => m.path);
      return { text, grouped, matchedPaths };
    };

    if (args.queries !== undefined) {
      const queryList: string[] = args.queries;
      const defaultPerQuery = Math.max(10, Math.floor(maxSearchResults / queryList.length));
      const perQueryMax = limitInt(args.max_results, defaultPerQuery, 1, maxSearchResults);
      const perQueryResults: Array<Record<string, unknown>> = [];
      const sections: string[] = [];
      const allMatchedPaths: string[] = [];
      let remainingBytes = config.maxOutputBytes;
      let anyTruncated = false;

      // Run sequentially so multi-query regex batches never contend on guardedRipgrep's concurrency cap.
      for (const [index, q] of queryList.entries()) {
        const result = await searchWorkspace(config, guard, workspace, {
          ...sharedFilters,
          query: q,
          maxResults: perQueryMax
        });
        const rendered = renderOne(result);
        allMatchedPaths.push(...rendered.matchedPaths);
        anyTruncated ||= result.truncated;
        const entry: Record<string, unknown> = {
          query: q,
          matches: result.matches,
          truncated: result.truncated,
          used: result.used
        };
        if (result.coverage) entry.coverage = result.coverage;
        if (result.analysis) entry.analysis = result.analysis;
        perQueryResults.push(entry);

        const header = `## Query ${index + 1}: ${analysisTextLabel(q)}`;
        const share = Math.max(512, Math.floor(remainingBytes / (queryList.length - index)));
        const sectionBody = boundedSearchLines(rendered.text.split("\n"), share).join("\n");
        const section = `${header}\n${sectionBody}`;
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(section, "utf8") - 2);
        sections.push(section);
      }

      const structured: Record<string, unknown> = {
        workspace_id: workspace.id,
        root: workspace.root,
        queries: perQueryResults,
        truncated: anyTruncated
      };
      let text = sections.join("\n\n");
      if (includeSha256) {
        const digests = await collectMatchedFileDigests(config, guard, workspace, allMatchedPaths);
        structured.file_sha256 = digests.file_sha256;
        structured.file_metadata = digests.file_metadata;
        if (digests.file_sha256_omitted !== undefined) structured.file_sha256_omitted = digests.file_sha256_omitted;
        if (digests.textSection) text += `\n\n${digests.textSection}`;
      }
      return textResult(text, structured);
    }

    const result = await searchWorkspace(config, guard, workspace, {
      ...sharedFilters,
      query: args.query ?? "",
      symbol: args.symbol,
      maxResults: limitInt(args.max_results, maxSearchResults, 1, maxSearchResults)
    });
    const structured: Record<string, unknown> = {
      workspace_id: workspace.id, root: workspace.root, matches: result.matches,
      truncated: result.truncated, used: result.used
    };
    if (result.coverage) structured.coverage = result.coverage;
    if (result.analysis) structured.analysis = result.analysis;
    const rendered = renderOne(result);
    let text = rendered.text;
    if (includeSha256) {
      const digests = await collectMatchedFileDigests(config, guard, workspace, rendered.matchedPaths);
      structured.file_sha256 = digests.file_sha256;
      structured.file_metadata = digests.file_metadata;
      if (digests.file_sha256_omitted !== undefined) structured.file_sha256_omitted = digests.file_sha256_omitted;
      if (digests.textSection) text += `\n\n${digests.textSection}`;
    }
    return textResult(text, structured);
  });
}
