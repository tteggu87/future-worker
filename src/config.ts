import os from "node:os";
import path from "node:path";

export type BashRuntime = "auto" | "native-bash" | "wsl";
export const MAX_BASH_TIMEOUT_MS = 60_000;

export interface WorkspaceConfig {
  defaultRoot: string;
  allowedRoots: string[];
  blockedGlobs: string[];
  contextDir: string;
  codexDir: string;
  exposeAbsolutePaths: boolean;
  geminiProfile: boolean;
  geminiSharedRoute?: true;
  geminiWritableRoots?: readonly string[];
  geminiBashFullRoots?: readonly string[];
  geminiBashScope?: "diagnostics" | "workspace" | "full";
  writeMode: "off" | "workspace";
  bashMode: "off" | "safe" | "full";
  bashRuntime: BashRuntime;
  bashExecutable?: string;
  gitExecutable?: string;
  bashSessionId?: string;
  bashTranscript: "compact" | "full";
  bashTranscriptExplicit?: boolean;
  requireBashSession: boolean;
  inheritEnv: boolean;
  maxBashTimeoutMs: number;
  maxOutputBytes: number;
  maxReadBytes: number;
  maxWriteBytes: number;
}

export function expandHome(input: string): string {
  if (!input || input === "~") return os.homedir();
  return input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input;
}

export const DEFAULT_BLOCKED_GLOBS = [
  ".git",
  ".git/**",
  "**/.git/**",
  "node_modules",
  "node_modules/**",
  "**/node_modules/**",
  ".env",
  ".env/**",
  ".env.*",
  ".env.*/**",
  "**/.env",
  "**/.env/**",
  "**/.env.*",
  "**/.env.*/**",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa",
  "**/id_rsa.*",
  "**/id_ed25519",
  "**/id_ed25519.*",
  "**/.ssh/**",
  "dist",
  "dist/**",
  "**/dist/**",
  "build",
  "build/**",
  "**/build/**",
  ".next",
  ".next/**",
  "**/.next/**",
  "coverage",
  "coverage/**",
  "**/coverage/**",
  ".cache",
  ".cache/**",
  "**/.cache/**"
];
