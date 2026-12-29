import { WorkspaceError } from "../guard.js";
import type { PublishedEntry } from "./skillsFrontmatter.js";

function normalizeSkillQuery(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
}

function compactSkillQuery(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function skillTokens(value: string): string[] {
  return value.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function formatAmbiguousError(query: string, matches: readonly PublishedEntry[]): WorkspaceError {
  const list = matches.slice(0, 8)
    .map((m) => `${m.manifest.frontmatter.name} [${m.scope}] (${m.manifest.frontmatter.description})`)
    .join("; ");
  const uniqueNames = new Set(matches.map((m) => m.manifest.frontmatter.name.toLowerCase()));
  const hint = uniqueNames.size === 1
    ? 'Specify workspace_id or source ("workspace" or "global") to disambiguate.'
    : "Specify the exact skill name.";
  return new WorkspaceError(`Multiple skills match "${query}": ${list}. ${hint}`);
}

export function resolveSkillMatch(
  candidates: readonly PublishedEntry[],
  rawQuery: string
): { entry: PublishedEntry; matchKind: "exact" | "fuzzy" } {
  const query = rawQuery.trim();
  const queryLower = query.toLowerCase();

  // 1. Exact name match (case-insensitive)
  const exact = candidates.filter((c) => c.manifest.frontmatter.name.toLowerCase() === queryLower);
  if (exact.length === 1) return { entry: exact[0], matchKind: "exact" };
  if (exact.length > 1) throw formatAmbiguousError(query, exact);

  const queryNorm = normalizeSkillQuery(query);
  const queryCompact = compactSkillQuery(query);

  // 2. Normalized exact match (e.g. visual_qa -> visual-qa, "visual qa" -> visual-qa)
  const normalized = candidates.filter((c) => {
    const name = c.manifest.frontmatter.name;
    return normalizeSkillQuery(name) === queryNorm || (queryCompact.length > 0 && compactSkillQuery(name) === queryCompact);
  });
  if (normalized.length === 1) return { entry: normalized[0], matchKind: "fuzzy" };
  if (normalized.length > 1) throw formatAmbiguousError(query, normalized);

  // 3a. Hyphen-delimited suffix or prefix match (e.g. frontend-design -> gemini-frontend-design)
  if (queryNorm.length >= 2) {
    const boundary = candidates.filter((c) => {
      const norm = normalizeSkillQuery(c.manifest.frontmatter.name);
      return norm.endsWith("-" + queryNorm) || norm.startsWith(queryNorm + "-");
    });
    if (boundary.length === 1) return { entry: boundary[0], matchKind: "fuzzy" };
    if (boundary.length > 1) throw formatAmbiguousError(query, boundary);
  }

  // 3b. All query tokens match skill name tokens (exact or prefix)
  const qTokens = skillTokens(query);
  if (queryNorm.length >= 2 && qTokens.length > 0) {
    const tokenMatches = candidates.filter((c) => {
      const cTokens = skillTokens(c.manifest.frontmatter.name);
      return qTokens.every((qt) => cTokens.some((ct) => ct === qt || (qt.length >= 3 && ct.startsWith(qt))));
    });
    if (tokenMatches.length === 1) return { entry: tokenMatches[0], matchKind: "fuzzy" };
    if (tokenMatches.length > 1) throw formatAmbiguousError(query, tokenMatches);
  }

  // 3c. Substring match on compact name
  if (queryCompact.length >= 3) {
    const subMatches = candidates.filter((c) => compactSkillQuery(c.manifest.frontmatter.name).includes(queryCompact));
    if (subMatches.length === 1) return { entry: subMatches[0], matchKind: "fuzzy" };
    if (subMatches.length > 1) throw formatAmbiguousError(query, subMatches);
  }

  // 4. Typo fallback via Levenshtein distance
  if (queryNorm.length >= 4) {
    const maxDist = queryNorm.length >= 7 ? 2 : 1;
    let bestDist = maxDist + 1;
    let best: PublishedEntry[] = [];
    for (const candidate of candidates) {
      const dist = levenshtein(normalizeSkillQuery(candidate.manifest.frontmatter.name), queryNorm);
      if (dist < bestDist) {
        bestDist = dist;
        best = [candidate];
      } else if (dist === bestDist && dist <= maxDist) {
        best.push(candidate);
      }
    }
    if (best.length === 1) return { entry: best[0], matchKind: "fuzzy" };
    if (best.length > 1) throw formatAmbiguousError(query, best);
  }

  const available = candidates.slice(0, 20).map((c) => c.manifest.frontmatter.name).join(", ");
  throw new WorkspaceError(
    available
      ? `Skill "${query}" not found. Available skills: ${available}.`
      : `Skill "${query}" not found. No skills are currently available.`
  );
}
