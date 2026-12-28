import type { WorkspaceConfig } from "./config.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError } from "./guard.js";

const SAFE_ALLOWED_PREFIXES = [
  "pwd",
  "ls",
  "find",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git rev-parse",
  "git ls-files",
  "git --version",
  "node --version",
  "npm --version",
  "npx --version",
  "rg --version",
  "codegraph --version",
  "codegraph status",
  "codegraph query",
  "codegraph explore",
  "codegraph context",
  "codegraph node",
  "codegraph callers",
  "codegraph callees",
  "codegraph impact",
  "codegraph implementations",
  "codegraph affected",
  "codegraph cycles",
  "codegraph files",
  "codegraph sync",
  "command -v",
  "npm test",
  "npm run test",
  "npm run typecheck",
  "npm run lint",
  "npm run build",
  "npm run check",
  "pnpm test",
  "pnpm run test",
  "pnpm run typecheck",
  "pnpm run lint",
  "pnpm run build",
  "pnpm run check",
  "yarn test",
  "yarn run test",
  "yarn run typecheck",
  "yarn run lint",
  "yarn run build",
  "yarn run check",
  "bun test",
  "bun run test",
  "bun run typecheck",
  "bun run lint",
  "bun run build",
  "pytest",
  "python -m pytest",
  "python3 -m pytest",
  "uv run pytest",
  "go test",
  "cargo test",
  "cargo check",
  "cargo clippy",
  "tsc",
  "npx tsc",
  "eslint",
  "npx eslint",
  "biome check",
  "npx biome check"
];

const SAFE_BLOCKED_PATTERNS = [
  /(^|\s)rm\s+/,
  /(^|\s)mv\s+/,
  /(^|\s)cp\s+/,
  /(^|\s)dd\s+/,
  /(^|\s)sudo\s+/,
  /(^|\s)chmod\s+/,
  /(^|\s)chown\s+/,
  /(^|\s)kill\s+/,
  /(^|\s)pkill\s+/,
  /(^|\s)curl\s+/,
  /(^|\s)wget\s+/,
  /(^|\s)ssh\s+/,
  /(^|\s)scp\s+/,
  /(^|\s)rsync\s+/,
  /(^|\s)docker\s+/,
  /(^|\s)podman\s+/,
  /(^|\s)git\s+push\b/,
  /(^|\s)git\s+reset\b/,
  /(^|\s)git\s+clean\b/,
  /(^|\s)git\s+checkout\b/,
  /(^|\s)git\s+switch\b/,
  /(^|\s)git\s+restore\b/,
  /(^|\s)(npm|pnpm|yarn)\s+publish\b/,
  /(^|\s)--no-index\b/,
  /(^|\s)--fix\b/,
  /(^|\s)(\/|~(?:\/|\s|$))/,
  /(^|\s)\.\.(?:\/|\s|$)/,
  /\$/,
  /(^|[\s:])(?:\.env(?:[./\s:]|$)|\.git(?:[\/\s:]|$)|node_modules(?:[\/\s:]|$)|\.ssh(?:[\/\s:]|$)|id_rsa(?:[.\s:]|$)|id_ed25519(?:[.\s:]|$)|[^\s:]*\.(?:pem|key)(?:[\s:]|$))/,
  /(^|\s)['"]?-exec(?:['"]|\s|$)/,
  /(^|\s)['"]?-execdir(?:['"]|\s|$)/,
  /(^|\s)['"]?-delete(?:['"]|\s|$)/,
  /(^|\s)['"]?-ok(?:['"]|\s|$)/,
  /(^|\s)['"]?-okdir(?:['"]|\s|$)/,
  /(^|\s)['"]?-fprint0?(?:['"]|\s|$)/,
  /(^|\s)['"]?-fprintf(?:['"]|\s|$)/,
  /(^|\s)['"]?-fls(?:['"]|\s|$)/,
  /(^|\s)['"]?--output(?:=|['"]|\s|$)/,
  /(^|\s)(sed|perl)\s+.*(^|\s)-i(\s|$)/,
  /(^|\s)(cat|grep|rg|head|tail|wc)\s+/,
  /[;&|<>`]/,
  /[\r\n]/
];

const SAFE_DIAGNOSTIC_COMMANDS = new Set([
  "node --version",
  "npm --version",
  "npx --version",
  "git --version",
  "rg --version",
  "codegraph --version"
]);

export const GEMINI_DIAGNOSTICS = new Map([
  ["pwd", "pwd -P"],
  ["bash --version", "/bin/bash --version"],
  ["git --version", "/usr/bin/git --version"]
]);
export const GEMINI_SAFE_BASH_COMMAND_NAMES = Object.freeze([...GEMINI_DIAGNOSTICS.keys()]);

function compact(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function isAllowedPackageScript(command: string): boolean {
  const packageScriptPattern =
    /^(?:npm|pnpm|yarn|bun)\s+run\s+(?:test|typecheck|lint|build|check)(?::[A-Za-z0-9._-]+)*(?:\s+--\s+[A-Za-z0-9._:= -]+)?$/;
  return packageScriptPattern.test(command);
}

function startsWithAllowedPrefix(command: string): boolean {
  const normalized = compact(command);
  return isAllowedPackageScript(normalized) || SAFE_ALLOWED_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix} `));
}

export function isExpandedGeminiBash(config: WorkspaceConfig): boolean {
  return Boolean(config.geminiProfile && (
    config.geminiBashScope === "workspace" && config.bashMode === "safe" ||
    config.geminiBashScope === "full" && config.bashMode === "full"
  ));
}

export function isWritableGeminiBashWorkspace(config: WorkspaceConfig, workspace: Workspace): boolean {
  return config.writeMode === "workspace" && config.allowedRoots.includes(workspace.root) &&
    config.geminiWritableRoots?.includes(workspace.root) === true;
}

export function assertExpandedBashWorkspace(config: WorkspaceConfig, workspace: Workspace): void {
  if (!isWritableGeminiBashWorkspace(config, workspace)) {
    throw new WorkspaceError("Gemini Bash requires an exact registered workspace with write access.");
  }
}

export function workspaceAllowsFullGeminiBash(config: WorkspaceConfig, workspace: Workspace): boolean {
  return config.geminiProfile && config.geminiSharedRoute === true && config.bashMode === "safe" && config.geminiBashScope === "workspace" &&
    config.geminiBashFullRoots?.includes(workspace.root) === true && isWritableGeminiBashWorkspace(config, workspace);
}

export function isMacSharedWorkspaceBash(config: WorkspaceConfig): boolean {
  return process.platform === "darwin" && config.geminiSharedRoute === true && isExpandedGeminiBash(config) &&
    config.geminiBashScope === "workspace";
}

export function assertSafeCommand(config: WorkspaceConfig, command: string): void {
  if (config.bashMode === "off") {
    throw new WorkspaceError("Bash is disabled. Start with --write --bash-full to enable it.");
  }
  if (config.bashMode === "full") return;

  const raw = command.trim();
  const normalized = compact(command);
  if (SAFE_DIAGNOSTIC_COMMANDS.has(normalized)) return;
  for (const pattern of SAFE_BLOCKED_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      throw new WorkspaceError(
        `Command is blocked in safe Bash mode: ${normalized}\n` +
          "Use read or search to inspect files. Enable full Bash only for a trusted workspace."
      );
    }
  }
  if (isMacSharedWorkspaceBash(config) && normalized === "npm run smoke") return;
  if (!startsWithAllowedPrefix(normalized)) {
    throw new WorkspaceError(
      `Command is not in the safe bash allowlist: ${normalized}\n` +
        "Allowed examples: ls, find, git status, git diff, npm test, npm run typecheck, npm run build:clients, pytest, go test, cargo test. Use read/search tools for file contents. " +
        "Enable full Bash with --write --bash-full only for a trusted workspace."
    );
  }
}

export function assertBashSession(config: WorkspaceConfig, sessionId?: string): string | undefined {
  const requested = sessionId?.trim();
  if (!config.bashSessionId) {
    if (config.requireBashSession) {
      throw new WorkspaceError("bash session guard is enabled but no server bash session id is configured.");
    }
    return undefined;
  }
  if (!requested) {
    if (config.requireBashSession) {
      throw new WorkspaceError(`bash session id is required. Retry with session_id="${config.bashSessionId}".`);
    }
    return config.bashSessionId;
  }
  if (requested !== config.bashSessionId) {
    throw new WorkspaceError(`Bash session ID mismatch. Retry with session_id="${config.bashSessionId}".`);
  }
  return config.bashSessionId;
}
