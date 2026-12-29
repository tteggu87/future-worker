import { promises as fs } from "node:fs";
import { buildVisualQaCommandEnv } from "../compat.js";
import { WorkspaceError } from "../guard.js";
import { runVisualCommand } from "./process.js";
import type { CommandPreset, VisualShotMetadata } from "./types.js";

export async function captureCommand({ preset, cwd, directory, shots, signal, processStateDir }: {
  preset: CommandPreset;
  cwd: string;
  directory: string;
  shots?: readonly string[];
  signal: AbortSignal;
  processStateDir?: string;
}): Promise<{ metadata: Record<string, VisualShotMetadata> }> {
  if (!(await fs.lstat(directory)).isDirectory() || (await fs.readdir(directory)).length) {
    throw new WorkspaceError("Visual QA capture requires an empty staging directory.");
  }
  await runVisualCommand(preset.command.cmd, {
    cwd, signal, processStateDir,
    env: buildVisualQaCommandEnv(directory, shots)
  });
  return { metadata: {} };
}
