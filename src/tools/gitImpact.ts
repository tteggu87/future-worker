import { reviewWorkspaceChanges, type ImpactFile } from "../analysis/index.js";
import type { WorkspaceConfig } from "../config.js";
import { isSafeGeminiGitPath } from "../extensions/geminiWorkspace.js";
import type { PathGuard, Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText } from "../pathLabels.js";
import { redactSensitiveText } from "../redact.js";

interface ImpactSelection {
  paths: string[];
  omitted: number;
  conflicts: number;
}

export async function sharedGitImpact(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, selection: ImpactSelection,
  options: { scoped: boolean; staged: boolean }
): Promise<{ text: string; structured: Record<string, unknown> }> {
  const { paths, omitted, conflicts } = selection;
  const changedCount = paths.length + omitted;
  const stage = options.staged ? "index" : "working tree";
  const warnings: string[] = [];
  if (options.scoped) warnings.push("Changed paths are scoped; dependents may be elsewhere in the workspace.");
  if (omitted) warnings.push(`${omitted} additional tracked paths omitted at the 256-path analysis limit.`);
  if (conflicts) warnings.push(`${conflicts} unmerged paths included in the change selection.`);
  if (changedCount) warnings.push("The graph uses current working-tree files; index-only content and dependencies on deleted or renamed paths can be missing.");

  const report = {
    available: true, tracked_only: true, staged: options.staged, scoped: options.scoped,
    graph_basis: "current_working_tree", changed_path_count: changedCount, omitted_paths: omitted,
    unmerged_count: conflicts, output_limited: false, warnings,
    affected_areas: [] as string[], changed_paths: [] as string[],
    dependent_files: [] as Pick<ImpactFile, "path" | "confidence">[],
    related_tests: [] as Pick<ImpactFile, "path" | "confidence">[],
    risk_signals: [] as { id: string; label: string }[],
    recommended_commands: [] as { command: string; source: string }[]
  };
  const summary = `Git impact\nTracked changes (${stage}): ${changedCount}.`;
  if (!paths.length) return { text: [summary, ...warnings].join("\n"), structured: report };

  let analysis;
  try {
    analysis = await reviewWorkspaceChanges(config, guard, workspace, { changedPaths: paths });
  } catch {
    warnings.push("Impact analysis could not be completed for this workspace.");
    return { text: [summary, ...warnings].join("\n"), structured: { ...report, available: false } };
  }
  if (analysis.coverage.truncated || analysis.warnings.length) {
    warnings.push("Analysis coverage is partial; some paths or relationships may be missing.");
  }

  async function visibleFiles(files: ImpactFile[]) {
    const visible: ImpactFile[] = [];
    for (const file of files) {
      if (visible.length >= 10) {
        report.output_limited = true;
        break;
      }
      if (await isSafeGeminiGitPath(guard, workspace, file.path)) visible.push(file);
    }
    return visible;
  }
  const dependents = await visibleFiles(analysis.dependentFiles);
  const tests = await visibleFiles(analysis.relatedTests);
  const redactions = pathRedactions(config);
  const label = (value: string) => redactPathsInText(redactSensitiveText(value), redactions)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const limit = Math.min(config.maxOutputBytes, 32 * 1024);
  const omittedNotice = "Impact preview limited; additional rows omitted.";
  const lines = [summary, ...warnings];
  let textRemaining = limit - Buffer.byteLength(lines.join("\n")) - Buffer.byteLength(omittedNotice) - 1;
  let jsonRemaining = limit - Buffer.byteLength(JSON.stringify(report));
  function add<T>(target: T[], value: T, text: string) {
    const jsonBytes = Buffer.byteLength(JSON.stringify(value)) + (target.length ? 1 : 0);
    const textBytes = Buffer.byteLength(text) + 1;
    if (jsonBytes > jsonRemaining || textBytes > textRemaining) {
      report.output_limited = true;
      return;
    }
    target.push(value);
    lines.push(text);
    jsonRemaining -= jsonBytes;
    textRemaining -= textBytes;
  }

  for (const area of analysis.affectedAreas) {
    const name = label(area);
    add(report.affected_areas, name, `Affected area: ${name}`);
  }
  for (const risk of analysis.riskSignals) {
    add(report.risk_signals, { id: risk.id, label: risk.label }, `Risk: ${risk.label}`);
  }
  for (const [title, source, target] of [
    ["Dependent", dependents, report.dependent_files], ["Related test", tests, report.related_tests]
  ] as const) {
    for (const { path, confidence } of source) {
      const name = label(path);
      add(target, { path: name, confidence }, `${title}: ${name} (${confidence})`);
    }
  }
  for (const { command, source } of analysis.recommendedCommands.slice(0, 5)) {
    if (await isSafeGeminiGitPath(guard, workspace, source)) {
      add(report.recommended_commands, { command, source }, `Recommended: ${command} (${source})`);
    }
  }
  if (analysis.recommendedCommands.length > 5) report.output_limited = true;
  for (const path of analysis.changedPaths) {
    const name = label(path);
    add(report.changed_paths, name, `Changed: ${name}`);
  }
  if (report.output_limited) lines.push(omittedNotice);
  return { text: lines.join("\n"), structured: report };
}
