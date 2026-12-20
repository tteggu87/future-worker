import os from "node:os";
import path from "node:path";
import type { AnalysisLimits } from "./analysis/types.js";
import type { WorkspaceCatalogEntry } from "./workspaceCatalog.js";

export type BashMode = "off" | "safe" | "full";
export type GeminiBashScope = "diagnostics" | "workspace" | "full";
export type BashTranscriptMode = "compact" | "full";
export type BashRuntime = "auto" | "native-bash" | "wsl";
export type WriteMode = "off" | "handoff" | "workspace";
export const GEMINI_MODES = ["restricted", "standard", "full"] as const;
export type GeminiMode = (typeof GEMINI_MODES)[number];
export const GEMINI_FILE_TOOLS = ["legacy", "guided", "batch", "compact"] as const;
export type GeminiFileTools = (typeof GEMINI_FILE_TOOLS)[number];
export const MIN_HTTP_TOKEN_BYTES = 24;
export const MAX_BASH_TIMEOUT_MS = 120_000;
export const GEMINI_MAX_BASH_TIMEOUT_MS = 120_000;

export function readScanLimit(): number {
  const value = Number(process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES);
  return Number.isFinite(value) ? Math.max(4_000, Math.min(32 * 1024 * 1024, Math.floor(value))) : 8 * 1024 * 1024;
}

export interface CheckpointConfig {
  root: string;
  directory: string;
}

export interface WorkspaceConfig {
  defaultRoot: string;
  allowedRoots: string[];
  requireWorkspaceId?: boolean;
  workspaceCatalog?: readonly WorkspaceCatalogEntry[];
  blockedGlobs: string[];
  contextDir: string;
  exposeAbsolutePaths: boolean;
  authToken?: string;
  geminiProfile: boolean;
  geminiSharedRoute?: true;
  geminiMode?: GeminiMode;
  geminiFileTools?: GeminiFileTools;
  geminiWritableRoots?: readonly string[];
  geminiBashFullRoots?: readonly string[];
  geminiCheckpointRestoreRoots?: readonly string[];
  geminiHandoffRoots?: readonly string[];
  geminiWaitMaxMs?: number;
  visualQaRoots?: readonly string[];
  skillCatalogFile?: string;
  skillsDir?: string;
  checkpoint?: CheckpointConfig;
  checkpoints?: readonly CheckpointConfig[];
  geminiExecution?: boolean;
  geminiCommand?: boolean;
  geminiCodexDebate?: boolean;
  geminiCodexTasks?: boolean;
  geminiGitPublish?: boolean;
  imageViewer?: boolean;
  geminiBashScope?: GeminiBashScope;
  writeMode: WriteMode;
  bashMode: BashMode;
  bashRuntime: BashRuntime;
  bashExecutable?: string;
  gitExecutable?: string;
  bashSessionId?: string;
  bashTranscript: BashTranscriptMode;
  bashTranscriptExplicit?: boolean;
  requireBashSession: boolean;
  inheritEnv: boolean;
  maxBashTimeoutMs: number;
  maxOutputBytes: number;
  maxReadBytes: number;
  maxReadScanBytes?: number;
  maxWriteBytes: number;
  maxSearchResults?: number;
  analysisEnabled?: boolean;
  analysisLimits?: AnalysisLimits;
}

export type CodexProConfig = WorkspaceConfig;

export function checkpointConfigurations(config: Pick<WorkspaceConfig, "checkpoint" | "checkpoints">): readonly CheckpointConfig[] {
  if (config.checkpoints?.length) return config.checkpoints;
  return config.checkpoint ? [config.checkpoint] : [];
}

export function effectiveGeminiFileTools(config: WorkspaceConfig): GeminiFileTools {
  if (!config.geminiProfile) return "legacy";
  return config.geminiFileTools ?? "batch";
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
