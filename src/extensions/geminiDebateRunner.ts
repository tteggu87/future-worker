import { execFile, spawn } from "node:child_process";
import fs, { type Stats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { terminateProcessTree } from "../bashOps.js";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath } from "../guard.js";
import { stageDebateImages } from "./geminiDebateImages.js";
import {
  AMBIENT_CONFIG,
  CodexErrorTimeout,
  boundedUtf8,
  debateInputCoverageSchema,
  preparePrompt,
  readPrivateText,
  type DebateInputCoverage,
  type DebateLineRange,
  type DebateRun
} from "./geminiDebatePrompt.js";
import { cleanGeminiJobOutput, readGeminiPrivateFile } from "./geminiJobQueue.js";

export { debateInputCoverageSchema, type DebateLineRange };

const READY_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 5_000;
const DISABLED_FEATURES = [
  "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "browser_annotation_api",
  "computer_use", "in_app_browser", "hooks", "image_generation", "multi_agent", "multi_agent_v2", "plugins",
  "remote_plugin", "memories", "shell_tool", "shell_snapshot", "unified_exec", "workspace_dependencies",
  "skill_search", "skill_mcp_dependency_install", "view_image", "code_mode_host", "tool_suggest", "sleep_tool",
  "request_permissions_tool", "goals", "default_mode_request_user_input"
];
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const debateReasoningEffort = z.enum(["low", "medium", "high", "xhigh", "max"]);

type DebateStatus = "succeeded" | "failed" | "cancelled" | "timed_out";

interface DebateResult {
  status: DebateStatus;
  exit_code: number | null;
  response?: string;
  message?: string;
  elapsed_ms: number;
  input_coverage?: DebateInputCoverage;
}

function* parentDirectories(filename: string): Generator<string> {
  for (let directory = path.dirname(filename); ; directory = path.dirname(directory)) {
    yield directory;
    if (path.dirname(directory) === directory) return;
  }
}

function assertTrustedParent(stat: Stats): void {
  if (typeof process.getuid !== "function") return;
  if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== process.getuid()) ||
      ((stat.mode & 0o022) !== 0 && (stat.uid !== 0 || (stat.mode & 0o1000) === 0))) {
    throw new WorkspaceError("Codex debate operator path has an untrusted parent directory.");
  }
}

export function canonicalDebateOperatorPath(config: Pick<WorkspaceConfig, "allowedRoots">, value: string): string {
  if (!path.isAbsolute(value) || path.resolve(value) !== value ||
      config.allowedRoots.some((root) => isSubpath(value, root) || isSubpath(root, value))) {
    throw new WorkspaceError("Codex debate requires private operator paths outside registered workspaces.");
  }
  try {
    if (fs.realpathSync.native(value) !== value) {
      throw new WorkspaceError("Codex debate requires canonical private operator paths.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const directory of parentDirectories(value)) {
    try {
      assertTrustedParent(fs.lstatSync(directory));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return value;
}

function binaryStamp(stat: Stats): string {
  const posix = typeof process.getuid === "function";
  if (!stat.isFile() || stat.nlink !== 1 ||
      (posix && ((stat.uid !== 0 && stat.uid !== process.getuid!()) || (stat.mode & 0o6022) !== 0 || (stat.mode & 0o100) === 0))) {
    throw new WorkspaceError("Codex debate requires a trusted ordinary executable.");
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function catalogStamp(stat: Stats): string {
  const posix = typeof process.getuid === "function";
  if (!stat.isFile() || stat.nlink !== 1 || (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o600))) {
    throw new WorkspaceError("Codex debate requires an owner-only 0600 model catalog.");
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function pinModelCatalog(filename: string) {
  const invalid = () => new WorkspaceError("Codex debate requires a valid pinned model catalog.");
  const stamp = catalogStamp(fs.lstatSync(filename));
  const contents = readGeminiPrivateFile(filename, 4 * 1024 * 1024, invalid, 0o600);
  let catalog: unknown;
  try { catalog = JSON.parse(contents); } catch { throw invalid(); }
  const parsed = z.object({ models: z.array(z.object({ slug: z.string().regex(MODEL_NAME) })).min(1) }).safeParse(catalog);
  if (!parsed.success || catalogStamp(fs.lstatSync(filename)) !== stamp) throw invalid();
  return { filename, stamp, contents, models: new Set(parsed.data.models.map(model => model.slug)) };
}

async function verifyCodexHome(home: string): Promise<void> {
  const uid = process.getuid?.();
  const posix = typeof uid === "number";
  const stat = await fsp.lstat(home);
  if (!stat.isDirectory() || (posix && (stat.uid !== uid || (stat.mode & 0o777) !== 0o700)) || (await fsp.realpath(home)) !== home) {
    throw new WorkspaceError("Codex debate requires a dedicated 0700 Codex home.");
  }
  const entries = await fsp.readdir(home);
  if (entries.some((name) => name !== "skills" && AMBIENT_CONFIG.test(name))) {
    throw new WorkspaceError("Codex debate requires a dedicated 0700 Codex home without user configuration, skills, or instructions.");
  }
  const auth = await fsp.lstat(path.join(home, "auth.json"));
  if (!auth.isFile() || auth.nlink !== 1 || (posix && (auth.uid !== uid || (auth.mode & 0o777) !== 0o600))) {
    throw new WorkspaceError("Codex debate requires a private 0600 auth.json in the dedicated Codex home.");
  }
  if (entries.includes("skills")) await verifyBundledSkills(path.join(home, "skills"), uid);
}

async function verifyBundledSkills(skills: string, uid: number | undefined): Promise<void> {
  const invalid = () => new WorkspaceError("The dedicated Codex home may contain only bundled .system skills.");
  const posix = typeof uid === "number";
  const root = await fsp.lstat(skills);
  if (!root.isDirectory() || (posix && (root.uid !== uid || (root.mode & 0o022) !== 0))) throw invalid();
  const children = await fsp.readdir(skills);
  if (children.some((name) => name !== ".system")) throw invalid();
  if (!children.length) return;
  const files = [path.join(skills, ".system")];
  let count = 0;
  while (files.length) {
    const name = files.pop()!;
    const entry = await fsp.lstat(name);
    if (++count > 512 || (posix && (entry.uid !== uid || (entry.mode & 0o022) !== 0))) throw invalid();
    if (entry.isDirectory()) {
      for (const child of await fsp.readdir(name)) files.push(path.join(name, child));
    } else if (!entry.isFile() || entry.nlink !== 1 || name === path.join(skills, ".system")) {
      throw invalid();
    }
  }
}

export function debateCodexArgs(cwd: string, messageFile: string, options: {
  model?: string; reasoningEffort?: string; modelCatalogFile?: string; stagedImagePaths?: readonly string[];
}): string[] {
  if ((options.model && !MODEL_NAME.test(options.model)) || (options.reasoningEffort !== undefined && !debateReasoningEffort.safeParse(options.reasoningEffort).success)) {
    throw new WorkspaceError("Invalid Codex debate model or reasoning effort.");
  }
  return [
    "exec", "--ephemeral", "--ignore-user-config", "--strict-config", "--skip-git-repo-check",
    "--sandbox", "read-only", "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
    "-c", 'cli_auth_credentials_store="file"', "-c", "project_doc_max_bytes=0", "-c", "project_root_markers=[]",
    "-c", "mcp_servers={}", ...DISABLED_FEATURES.flatMap((name) => ["--disable", name]),
    ...(options.modelCatalogFile ? ["-c", "agents.enabled=false", "-c", `model_catalog_json=${JSON.stringify(options.modelCatalogFile)}`] : []),
    ...(options.stagedImagePaths ?? []).flatMap(file => ["-i", file]),
    "--color", "never", "--json", "--output-last-message", messageFile, "--cd", cwd,
    ...(options.model ? ["--model", options.model] : []),
    ...(options.reasoningEffort ? ["-c", `model_reasoning_effort="${options.reasoningEffort}"`] : []), "-"
  ];
}

async function verifyImageInputs(binary: string, home: string, cwd: string, paths: string[], deadline: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new CodexErrorTimeout();
  const args = ["debug", "prompt-input", ...paths.flatMap(file => ["-i", file]),
    "-c", "project_doc_max_bytes=0", "-c", "project_root_markers=[]", "-c", "mcp_servers={}",
    "--", "validate image inputs"];
  try {
    const { stdout } = await promisify(execFile)(binary, args, {
      cwd, env: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: home, TMPDIR: home, TERM: "dumb" },
      encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: remaining, killSignal: "SIGKILL", signal
    });
    const render = JSON.parse(stdout);
    const message = Array.isArray(render) ? render.at(-1) : undefined;
    const images = message?.role === "user" && Array.isArray(message.content)
      ? message.content.filter((item: { type?: string; image_url?: string }) =>
        item?.type === "input_image" && typeof item.image_url === "string" && item.image_url.startsWith("data:image/")) : [];
    if (images.length === paths.length) return;
  } catch {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new CodexErrorTimeout();
  }
  throw new WorkspaceError("Codex could not prepare every image. Check the image files and the pinned CLI's debug prompt-input support.");
}

type CodexEvent = { type?: string; item?: { type?: string; text?: string } };

function readEvent(line: string): CodexEvent {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as CodexEvent : {};
  } catch {
    return {};
  }
}

export function createDebateRunner(
  config: WorkspaceConfig, options: { binary: string; codexHome?: string; modelCatalogFile?: string; maxOutputBytes: number }
) {
  const binary = canonicalDebateOperatorPath(config, options.binary);
  const codexHome = canonicalDebateOperatorPath(config, options.codexHome ?? path.join(os.homedir(), ".future-worker", "codex-debate-home"));
  const stamp = binaryStamp(fs.lstatSync(binary));
  const catalog = options.modelCatalogFile && pinModelCatalog(canonicalDebateOperatorPath(config, options.modelCatalogFile));
  const trustedParents = new Set([...parentDirectories(binary), ...parentDirectories(codexHome)]);
  if (catalog) for (const directory of parentDirectories(catalog.filename)) trustedParents.add(directory);
  let available = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<boolean> | undefined;
  async function inspectReady(): Promise<boolean> {
    try {
      await verifyCodexHome(codexHome);
      for (const directory of trustedParents) assertTrustedParent(await fsp.lstat(directory));
      if (catalog && (catalogStamp(await fsp.lstat(catalog.filename)) !== catalog.stamp ||
          await fsp.realpath(catalog.filename) !== catalog.filename)) return false;
      return binaryStamp(await fsp.lstat(binary)) === stamp && (await fsp.realpath(binary)) === binary;
    } catch {
      return false;
    }
  }

  function refreshReady(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (pending) return pending;
    if (timer) clearTimeout(timer);
    pending = inspectReady().then((next) => {
      if (closed) return false;
      available = next;
      timer = setTimeout(() => void refreshReady(), next ? READY_INTERVAL_MS : RETRY_INTERVAL_MS);
      timer.unref();
      return next;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  void refreshReady();
  const ready = () => !closed && available;
  function close(): void {
    closed = true;
    if (timer) clearTimeout(timer);
  }

  async function run(input: DebateRun): Promise<DebateResult> {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const deadlineAt = start + input.timeoutMs;
    const privatePaths = [input.workspaceDir, input.jobDir, codexHome, binary]
      .map((value, i) => [value, ["[snapshot]", "[job]", "[codex-home]", "[codex]"][i]!] as const)
      .sort((a, b) => b[0].length - a[0].length);
    const clean = (text: string) => cleanGeminiJobOutput(config, text, privatePaths);
    let coverage: DebateInputCoverage | undefined;
    try {
      if (!await refreshReady()) throw new WorkspaceError("The trusted Codex debate runner or its dedicated authentication is unavailable.");
      const cwd = path.join(input.jobDir, "review");
      const home = path.join(input.jobDir, "home");
      const messageFile = path.join(input.jobDir, "last-message.md");
      await fsp.mkdir(cwd, { mode: 0o700 });
      await fsp.mkdir(home, { mode: 0o700 });
      let modelCatalogFile: string | undefined;
      if (catalog) {
        if (input.model && !catalog.models.has(input.model)) throw new WorkspaceError("The requested debate model is absent from the pinned catalog.");
        modelCatalogFile = path.join(input.jobDir, "model-catalog.json");
        await fsp.writeFile(modelCatalogFile, catalog.contents, { flag: "wx", mode: 0o600 });
      }
      const { prompt, coverage: prepared } = await preparePrompt(config, input, clean, deadlineAt);
      coverage = prepared;
      if (!prompt) throw new WorkspaceError("No approved source text was available in the snapshot.");
      const checkBudget = () => {
        input.signal.throwIfAborted();
        if (performance.now() >= deadlineAt) throw new CodexErrorTimeout();
      };
      let stagedImagePaths: string[] | undefined;
      if (input.imagePaths?.length) {
        checkBudget();
        await input.verifySnapshotSource();
        const images = await stageDebateImages(config, input.workspace, input.jobDir, input.imagePaths, checkBudget);
        await input.verifySnapshotSource();
        stagedImagePaths = images.map(image => image.stagedPath);
        await verifyImageInputs(binary, home, cwd, stagedImagePaths, deadlineAt, input.signal);
        coverage.images = images.map(image => image.coverage);
      }
      input.signal.throwIfAborted();
      if (!await refreshReady()) throw new WorkspaceError("The trusted Codex debate runner changed before launch.");
      input.signal.throwIfAborted();
      const remaining = deadlineAt - performance.now();
      if (remaining <= 0) throw new CodexErrorTimeout();
      const result = await new Promise<{
        status: DebateStatus; exit_code: number | null; message?: string; finalEvent?: string
      }>((resolve) => {
        const child = spawn(binary, debateCodexArgs(cwd, messageFile, { ...input, modelCatalogFile, stagedImagePaths }), {
          cwd, env: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome, TMPDIR: input.jobDir, LANG: "C.UTF-8", TERM: "dumb" },
          stdio: ["pipe", "pipe", "ignore"], detached: true, shell: false
        });
        let stop: DebateStatus | undefined;
        let message: string | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        let stdoutBytes = 0;
        let pending = "";
        let finalEvent: string | undefined;
        let completedTurn = false;

        function terminate(status: DebateStatus, reason?: string): void {
          if (stop) return;
          stop = status;
          message = reason;
          child.stdin.end();
          terminateProcessTree(child, "SIGTERM");
          killTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), 700);
        }

        const cancel = () => terminate("cancelled");
        const timer = setTimeout(() => terminate("timed_out", "Codex debate exceeded its execution budget."), Math.max(1, remaining));
        input.signal.addEventListener("abort", cancel, { once: true });
        child.stdin.on("error", () => undefined);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (data: string) => {
          if (stop) return;
          stdoutBytes += Buffer.byteLength(data);
          if (stdoutBytes > Math.max(128 * 1024, 4 * options.maxOutputBytes)) {
            terminate("failed", "Codex debate exceeded its output limit.");
            return;
          }
          const lines = (pending + data).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const event = readEvent(line);
            if (event.item?.type && !["agent_message", "reasoning", "error"].includes(event.item.type)) {
              terminate("failed", "Codex debate reported an unexpected action.");
              return;
            }
            if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
              finalEvent = event.item.text;
            }
            if (event.type === "turn.completed") completedTurn = true;
          }
        });
        child.on("error", () => terminate("failed", "Could not launch the trusted Codex debate runner."));
        child.once("close", (code) => {
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          if (stop) terminateProcessTree(child, "SIGKILL");
          input.signal.removeEventListener("abort", cancel);
          resolve({
            status: stop ?? (code === 0 ? "succeeded" : "failed"), exit_code: code,
            message, finalEvent: stop || !completedTurn ? undefined : finalEvent
          });
        });
        if (input.signal.aborted) cancel();
        else child.stdin.end(prompt, (error?: Error | null) => { if (!error) prepared.delivery = "submitted"; });
      });
      if (result.status !== "succeeded") return {
        status: result.status, exit_code: result.exit_code, elapsed_ms: elapsed(), input_coverage: coverage,
        message: result.message ?? (result.status === "failed" ? "Codex debate exited without completing." : undefined)
      };
      const last = await readPrivateText(messageFile, options.maxOutputBytes).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      const delivered = last?.text.trim() || result.finalEvent?.trim();
      if (!delivered) throw new WorkspaceError("Codex debate finished without a final review message.");
      const response = boundedUtf8(clean(delivered) + (last?.truncated ? "\n[truncated]" : ""), options.maxOutputBytes);
      return { status: "succeeded", exit_code: 0, response, elapsed_ms: elapsed(), input_coverage: coverage };
    } catch (error) {
      if (input.signal.aborted) return { status: "cancelled", exit_code: null, elapsed_ms: elapsed(), input_coverage: coverage };
      if (error instanceof CodexErrorTimeout) return {
        status: "timed_out", exit_code: null, message: "Codex debate exceeded its execution budget.", elapsed_ms: elapsed(), input_coverage: coverage
      };
      return {
        status: "failed", exit_code: null, elapsed_ms: elapsed(), input_coverage: coverage,
        message: error instanceof WorkspaceError ? error.message : "Could not prepare the read-only Codex debate."
      };
    }
  }
  return { ready, run, close };
}
