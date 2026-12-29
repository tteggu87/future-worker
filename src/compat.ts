/**
 * Consolidated backwards-compatibility layer for legacy `CODEXPRO_*` environment
 * variables, guest VM protocol markers, Visual QA command adapter dual-emit env,
 * Git credential helper env, and reserved job branch prefixes.
 *
 * All external operator scripts, Visual QA adapters, and VM guest runners remain
 * 100% compatible while keeping legacy identifiers isolated in one module.
 */

export const COMPAT_ENV = {
  RIPGREP: {
    primary: "FUTURE_WORKER_RIPGREP",
    legacy: "CODEXPRO_GEMINI_RIPGREP"
  },
  HOME: {
    primary: "FUTURE_WORKER_HOME",
    legacy: "CODEXPRO_HOME"
  },
  VALIDATION_PRESETS_FILE: {
    primary: "FUTURE_WORKER_VALIDATION_PRESETS_FILE",
    legacy: "CODEXPRO_VALIDATION_PRESETS_FILE"
  }
} as const;

export function resolveCompatEnv(
  primary: string,
  legacy: string,
  options?: { trim?: boolean }
): string | undefined {
  if (options?.trim) {
    const first = process.env[primary]?.trim();
    if (first) return first;
    const fallback = process.env[legacy]?.trim();
    return fallback || undefined;
  }
  return process.env[primary] ?? process.env[legacy];
}

export const VISUAL_QA_COMMAND_ENV = {
  OUT_DIR_PRIMARY: "FUTURE_WORKER_VISUAL_OUT_DIR",
  OUT_DIR_LEGACY: "CODEXPRO_VISUAL_OUT_DIR",
  SHOTS_PRIMARY: "FUTURE_WORKER_VISUAL_SHOTS",
  SHOTS_LEGACY: "CODEXPRO_VISUAL_SHOTS"
} as const;

export function buildVisualQaCommandEnv(directory: string, shots?: readonly string[]): Record<string, string> {
  return {
    [VISUAL_QA_COMMAND_ENV.OUT_DIR_PRIMARY]: directory,
    [VISUAL_QA_COMMAND_ENV.OUT_DIR_LEGACY]: directory,
    ...(shots?.length ? {
      [VISUAL_QA_COMMAND_ENV.SHOTS_PRIMARY]: shots.join(","),
      [VISUAL_QA_COMMAND_ENV.SHOTS_LEGACY]: shots.join(",")
    } : {})
  };
}

/** External VM guest runner wire-protocol markers and control env names. */
export const VM_PROTOCOL_MARKERS = {
  DEADLINE: "CODEXPRO_VM_DEADLINE\n",
  SOURCE_CHECK_HEREDOC: "CODEXPRO_SOURCE_CHECK",
  CONTROL_ENV: "CODEXPRO_VM_CONTROL",
  LOG_BYTES_ENV: "CODEXPRO_VM_LOG_BYTES"
} as const;

/** Credential helper HOME forwarding env name for isolated Git network transport. */
export const GIT_AUTH_COMPAT_ENV = "CODEXPRO_GIT_AUTH_HOME";

/** Reserved Git branch prefixes owned by automated worker jobs. */
export const RESERVED_JOB_BRANCH_PREFIXES = ["codexpro/", "future-worker/"] as const;
