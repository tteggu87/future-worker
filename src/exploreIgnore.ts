import type { Dirent } from "node:fs";

const NOISY_DIRECTORIES = new Set([
  ".codex-worktrees",
  ".worktrees",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  ".tox",
  ".omo",
  ".re0",
  "out",
  ".turbo",
  "dist",
  "build",
  "coverage",
  "htmlcov",
  ".next",
  ".cache",
  "node_modules"
]);

const SOURCE_DIRECTORIES = new Map(
  ["src", "app", "apps", "packages", "test", "tests", "scripts", "config", "docs"].map((name, index) => [name, index])
);
const LOW_PRIORITY_DIRECTORIES = new Set(["artifacts", "research", "output", "runtime", "data", "uploads"]);
const isNoisyDirectory = (name: string): boolean => NOISY_DIRECTORIES.has(name) || name.endsWith(".egg-info");

export function isExplorationNoise(entry: Dirent): boolean {
  if (entry.isDirectory()) return isNoisyDirectory(entry.name);
  return entry.isFile() && entry.name.endsWith(".pyc");
}

export function isLowPriorityDirectory(entry: Dirent): boolean {
  return entry.isDirectory() && LOW_PRIORITY_DIRECTORIES.has(entry.name);
}

export function compareExplorationEntries(a: Dirent, b: Dirent): number {
  const rank = (entry: Dirent) => (entry.isDirectory() ? SOURCE_DIRECTORIES.get(entry.name) : undefined) ?? SOURCE_DIRECTORIES.size;
  return rank(a) - rank(b) || a.name.localeCompare(b.name);
}

export function isExplorationNoisePath(relativePath: string): boolean {
  if (!relativePath) return false;
  return relativePath.endsWith(".pyc") || relativePath.split("/").slice(0, -1).some(isNoisyDirectory);
}

export function explorationIgnoreGlobs(scope: string): string[] {
  const parts = scope.split("/");
  // An explicitly supplied path is the search root, even when it targets an
  // ignored directory. The result filter still excludes ignored descendants.
  return [
    ...[...NOISY_DIRECTORIES].filter((dir) => !parts.includes(dir)).map((dir) => `!**/${dir}/**`),
    ...(!parts.some((part) => part.endsWith(".egg-info")) ? ["!**/*.egg-info/**"] : []),
    ...(!scope.endsWith(".pyc") ? ["!**/*.pyc"] : [])
  ];
}
