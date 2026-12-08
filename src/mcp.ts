import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import metadata from "../package.json" with { type: "json" };
import { runBash } from "./bashOps.js";
import { DEFAULT_BLOCKED_GLOBS, MAX_BASH_TIMEOUT_MS, type WorkspaceConfig } from "./config.js";
import { editTextFile, listFiles, repoTree, sha256, writeTextFile } from "./fsOps.js";
import { PathGuard, WorkspaceError, WorkspaceManager, sharedGeminiBlockedGlobs } from "./guard.js";
import { viewWorkspaceImage } from "./imageOps.js";
import { pathRedactions, redactPathsDeep, redactPathsInText } from "./pathLabels.js";
import { readBoundedText } from "./readBounded.js";
import { redactSensitiveText, redactStructured } from "./redact.js";
import type { createVisualQa } from "./visualQa.js";
import type { DriveResult } from "./visualDrive.js";
import { MAX_EDIT_HUNKS } from "./textEdits.js";

export interface ServerOptions {
  root: string;
  write: boolean;
  bashFull: boolean;
  images: boolean;
  requestSignal?: AbortSignal;
  visualQa?: ReturnType<typeof createVisualQa>;
}

const annotationsRead = { readOnlyHint: true, openWorldHint: false };
const annotationsWrite = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const workspaceId = z.string().min(1).optional().describe("Workspace ID from list_workspaces.");
const relativeFile = z.string().min(1).max(4096).describe("File path relative to the workspace root.");
const digest = z.string().regex(/^[a-f0-9]{64}$/).describe("The full-file SHA-256 returned by read.");
const imageSchema = z.object({ workspace_id: workspaceId, path: relativeFile });
const imageLimit = z.number().int().min(4096).max(2_000_000).optional();

function clipUtf8(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  return bytes.length <= limit ? text : new StringDecoder("utf8").write(bytes.subarray(0, limit));
}

function codeBlock(text: string): string {
  const ticks = (text.match(/`{3,}/g) ?? []).reduce((max, run) => Math.max(max, run.length + 1), 3);
  const fence = "`".repeat(ticks);
  return [fence + "text", text, fence].join("\n");
}

export function createFutureWorkerServer(options: ServerOptions): McpServer {
  if (options.visualQa && (!options.write || !options.bashFull)) throw new Error("Visual QA requires write and full Bash access.");
  if (options.bashFull && !options.write) throw new Error("Full Bash requires write permission.");
  const contextDir = ".ai-bridge";
  const config: WorkspaceConfig = {
    defaultRoot: options.root, allowedRoots: [options.root],
    blockedGlobs: sharedGeminiBlockedGlobs([
      ...DEFAULT_BLOCKED_GLOBS,
      "**/.future-worker", "**/.future-worker/**", "**/.ssh", "**/.ssh/**",
      "**/.npmrc", "**/.netrc", "**/.git-credentials", "**/id_ecdsa*", "**/.future-worker-write-*"
    ], contextDir),
    contextDir, exposeAbsolutePaths: false, geminiProfile: true,
    geminiWritableRoots: options.write ? [options.root] : [],
    writeMode: options.write ? "workspace" : "off",
    bashMode: options.bashFull ? "full" : "off",
    geminiBashScope: options.bashFull ? "full" : undefined,
    bashRuntime: "native-bash", bashTranscript: "full", requireBashSession: false, inheritEnv: false,
    maxBashTimeoutMs: MAX_BASH_TIMEOUT_MS, maxOutputBytes: 64_000, maxReadBytes: 64_000, maxWriteBytes: 1_000_000
  };
  const guard = new PathGuard(config);
  const workspaces = new WorkspaceManager(config);
  const paths = pathRedactions(config);
  const server = new McpServer({ name: "Future Worker", version: metadata.version }, {
    instructions: "Use list_workspaces to find the workspace ID. Use tree, search, and read to inspect files. For edits, pass the complete SHA-256 from read. If run_visual_qa is available, use it to publish screenshots. If it returns running, retry with the same operation_id for the Google Drive links. For pixel review, ask the user to attach the WebP files in Gemini. Use get_latest_visual_qa for a previous published run. The view_image tool reads an existing workspace file."
  });

  function result(text: string, fields: Record<string, unknown>) {
    return {
      content: [{ type: "text" as const, text: redactSensitiveText(redactPathsInText(text, paths)) }],
      structuredContent: redactStructured(redactPathsDeep(fields, paths))
    };
  }

  function register<Shape extends z.ZodRawShape>(
    name: string, description: string, shape: Shape, annotations: typeof annotationsRead,
    handler: (args: z.output<z.ZodObject<Shape>>, signal: AbortSignal) => CallToolResult | Promise<CallToolResult>
  ) {
    const schema = z.object(shape);
    server.registerTool<z.ZodType, z.ZodType>(name, { description, inputSchema: schema, annotations }, async (args, extra) => {
      try {
        const signal = options.requestSignal ? AbortSignal.any([options.requestSignal, extra.signal]) : extra.signal;
        signal.throwIfAborted();
        return await handler(schema.parse(args), signal);
      } catch (error) {
        const message = error instanceof WorkspaceError ? error.message : "The workspace operation failed. Check the path and local permissions.";
        return { ...result(message, {}), isError: true };
      }
    });
  }

  function describeWorkspace(id?: string) {
    const workspace = workspaces.getWorkspace(id);
    return {
      workspace_id: workspace.id,
      name: path.basename(workspace.root),
      write_access: options.write,
      bash_mode: options.bashFull ? "full" : "off",
      image_access: options.images
    };
  }

  register("list_workspaces", "List the workspace made available to Gemini and its permissions.", {}, annotationsRead, () => {
    const project = describeWorkspace();
    return result(`${project.name} (${project.workspace_id})\nWrite: ${project.write_access}\nBash: ${project.bash_mode}\nImages: ${project.image_access}`, { available_roots: [project] });
  });

  register("open_workspace", "Confirm the workspace and its permissions.", { workspace_id: workspaceId }, annotationsRead, (args) => {
    const project = describeWorkspace(args.workspace_id);
    return result(`${project.name} (${project.workspace_id})`, project);
  });

  register("tree", "Show the workspace directory tree.", {
    workspace_id: workspaceId, path: relativeFile.optional(), max_depth: z.number().int().min(1).max(8).default(3),
    max_entries: z.number().int().min(1).max(500).default(150)
  }, annotationsRead, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const tree = await repoTree(config, guard, workspace, { path: args.path, maxDepth: args.max_depth, maxEntries: args.max_entries, includeHidden: false });
    return result(tree.text, { ...tree, workspace_id: workspace.id });
  });

  register("search", "Find literal text in workspace files. Narrow the root or glob to extend a search.", {
    workspace_id: workspaceId, query: z.string().min(1).max(1024), root: relativeFile.optional(), glob: z.string().max(256).optional(),
    max_results: z.number().int().min(1).max(200).default(50)
  }, annotationsRead, async (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const fileLimit = 2_000;
    const byteLimit = 32 * 1024 * 1024;
    const files = await listFiles(guard, workspace, { root: args.root, glob: args.glob, includeHidden: false,
      excludeExplorationNoise: true, prioritizeExploration: true, maxFiles: fileLimit + 1, signal });
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let remainingBytes = byteLimit;
    let truncated = files.length > fileLimit;
    let skipped = 0;
    fileLoop: for (const file of files.slice(0, fileLimit)) {
      signal.throwIfAborted();
      if (remainingBytes <= 0) {
        truncated = true;
        break;
      }
      try {
        const resolved = guard.resolve(workspace, file);
        const limit = Math.min(remainingBytes, 512 * 1024);
        const source = await readBoundedText(guard, workspace, resolved.absPath, resolved.relPath, limit).catch(error => {
          remainingBytes -= limit;
          throw error;
        });
        remainingBytes -= source.bytes;
        const lines = redactSensitiveText(source.text).split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          if (!line.includes(args.query)) continue;
          if (matches.length === args.max_results) {
            truncated = true;
            break fileLoop;
          }
          matches.push({ path: file, line: index + 1, text: clipUtf8(line, 400) });
        }
      } catch {
        skipped++;
      }
    }
    const lines = matches.map(match => `${match.path}:${match.line}: ${match.text}`);
    if (!lines.length) lines.push("No matches in the searched files.");
    if (truncated) lines.push("Search reached its budget. Use a narrower path, glob, or query.");
    if (skipped) lines.push(`Skipped ${skipped} unreadable, binary, oversized, or changed files.`);
    return result(lines.join("\n"), { workspace_id: workspace.id, matches, truncated, skipped });
  });

  register("read", "Read UTF-8 text and return its SHA-256 for safe edits. Use start_line and end_line for large previews.", {
    workspace_id: workspaceId, path: relativeFile, start_line: z.number().int().min(1).default(1),
    end_line: z.number().int().min(1).optional(), max_bytes: z.number().int().min(1024).max(config.maxReadBytes).default(16_000)
  }, annotationsRead, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const resolved = guard.resolve(workspace, args.path);
    const { text, bytes } = await readBoundedText(guard, workspace, resolved.absPath, resolved.relPath, config.maxWriteBytes);
    const lines = redactSensitiveText(text).split(/\r?\n/);
    const end = Math.min(args.end_line ?? lines.length, lines.length);
    if (args.start_line > end) throw new WorkspaceError("The selected line range is empty.");
    const output: string[] = [];
    let available = args.max_bytes;
    let endLine = args.start_line - 1;
    let clippedLine = false;
    for (let lineNumber = args.start_line; lineNumber <= end; lineNumber++) {
      const line = `${lineNumber} | ${lines[lineNumber - 1]}`;
      const clipped = clipUtf8(line, available);
      if (!clipped || (output.length && clipped !== line)) break;
      output.push(clipped);
      clippedLine = clipped !== line;
      available -= Buffer.byteLength(clipped) + 1;
      endLine = lineNumber;
      if (available <= 0 || clippedLine) break;
    }
    const preview = output.join("\n");
    const hash = sha256(text);
    const truncated = args.start_line > 1 || endLine < lines.length || clippedLine;
    const ending = text.includes("\r\n") ? (/(?<!\r)\n/.test(text) ? "mixed" : "CRLF") : text.includes("\n") ? "LF" : "none";
    return result(`${resolved.relPath}\nSHA-256: ${hash}\nLines ${args.start_line}–${endLine} of ${lines.length}\n${truncated ? "Preview limited.\n" : ""}${codeBlock(preview)}`,
      { workspace_id: workspace.id, path: resolved.relPath, text: preview, bytes, sha256: hash, start_line: args.start_line,
        end_line: endLine, total_lines: lines.length, line_ending: ending, truncated });
  });

  if (options.write) {
    register("write", "Create a file. To overwrite an existing file, supply its current full-file SHA-256.", {
      workspace_id: workspaceId, path: relativeFile, content: z.string().max(config.maxWriteBytes),
      expected_sha256: digest.optional(), create_dirs: z.boolean().default(false)
    }, annotationsWrite, async (args) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const change = await writeTextFile(config, guard, workspace, args.path, args.content, {
        createDirs: args.create_dirs, overwrite: args.expected_sha256 !== undefined, expectedSha256: args.expected_sha256
      });
      return result(`${change.existed ? "Updated" : "Created"} ${change.path}\nSHA-256: ${change.sha256}`,
        { workspace_id: workspace.id, path: change.path, sha256: change.sha256, bytes: change.bytes, existed: change.existed });
    });

    const replacement = { old_text: z.string().min(1), new_text: z.string(), replace_all: z.boolean().optional(), expected_replacements: z.number().int().min(1).optional() };
    register("edit", "Apply exact replacements to an existing UTF-8 file. Read the file first and provide its SHA-256.", {
      workspace_id: workspaceId, path: relativeFile, expected_sha256: digest,
      old_text: replacement.old_text.optional(), new_text: replacement.new_text.optional(), replace_all: replacement.replace_all,
      expected_replacements: replacement.expected_replacements,
      edits: z.array(z.object(replacement)).min(1).max(MAX_EDIT_HUNKS).optional()
    }, annotationsWrite, async (args) => {
      const singleOption = [args.old_text, args.new_text, args.replace_all, args.expected_replacements].some(value => value !== undefined);
      if (args.edits ? singleOption : args.old_text === undefined || args.new_text === undefined) {
        throw new WorkspaceError("Provide edits or both old_text and new_text.");
      }
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const edits = args.edits ?? [{ old_text: args.old_text!, new_text: args.new_text!, replace_all: args.replace_all, expected_replacements: args.expected_replacements }];
      const change = await editTextFile(config, guard, workspace, args.path, "", "", { edits, expectedSha256: args.expected_sha256 });
      return result(`Edited ${change.path} (${change.replacements} replacements)\nSHA-256: ${change.sha256}`,
        { workspace_id: workspace.id, path: change.path, sha256: change.sha256, bytes: change.bytes, replacements: change.replacements });
    });
  }

  if (options.bashFull) {
    register("bash", "Run one full Bash command in the approved workspace using the local service account. Use workspace-relative cwd.", {
      workspace_id: z.string().min(1).describe("Workspace ID from list_workspaces."), command: z.string().min(1).max(16_384),
      cwd: relativeFile.optional(), timeout_ms: z.number().int().min(1000).max(MAX_BASH_TIMEOUT_MS).optional()
    }, { ...annotationsWrite, openWorldHint: true }, async (args, signal) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const { bashExecutable: _executable, ...run } = await runBash(config, guard, workspace, args.command, { cwd: args.cwd, timeoutMs: args.timeout_ms, signal });
      const format = [`Exit: ${run.exitCode}`, `CWD: ${run.cwd}`];
      if (run.terminationReason) format.push(`Termination: ${run.terminationReason}`);
      if (run.processCleanupUnconfirmed) format.push("Process tree cleanup could not be confirmed.");
      for (const [name, text] of [["stdout", run.stdout], ["stderr", run.stderr]]) {
        if (text) format.push(`${name}\n${codeBlock(clipUtf8(text, 12_000))}`);
      }
      return result(format.join("\n"), { workspace_id: workspace.id, ...run });
    });
  }

  const visualQa = options.visualQa;
  if (visualQa) {
    function driveResult(value: DriveResult) {
      const lines = [`Google Drive folder: ${value.folder_url}`, ...value.images.map(image => `${image.file_name}: ${image.url}`)];
      lines.unshift(`Capture check: ${value.status}`);
      return result(lines.join("\n"), { ...value });
    }
    register("run_visual_qa", "Run the operator-configured visual check and publish screenshots to private Google Drive. Use a new operation_id for a new run and reuse it for retry.", {
      workspace_id: workspaceId,
      operation_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
      wait_ms: z.number().int().min(0).max(8_000).default(3_000)
    }, { ...annotationsWrite, openWorldHint: true }, async (args, signal) => {
      workspaces.getWorkspace(args.workspace_id);
      const value = await visualQa.submit(args.operation_id, args.wait_ms, signal);
      return value.status === "running"
        ? result(`Visual QA is running. Call run_visual_qa again with operation_id ${value.operation_id}.`, value)
        : driveResult(value);
    });
    register("get_latest_visual_qa", "Get the folder and screenshot links for the latest published visual check in Google Drive.", {
      workspace_id: workspaceId
    }, { ...annotationsRead, openWorldHint: true }, async (args, signal) => {
      workspaces.getWorkspace(args.workspace_id);
      const value = await visualQa.latest(signal);
      return value ? driveResult(value) : result("No Visual QA run has been published for this project yet.", { published: false });
    });
  }

  if (options.images) {
    async function readImages(items: Array<z.output<typeof imageSchema>>, maxBytes = 2_000_000) {
      let remaining = maxBytes;
      const metadata = [];
      const images = [];
      for (const item of items) {
        const workspace = workspaces.getWorkspace(item.workspace_id);
        if (remaining <= 0) throw new WorkspaceError("Images exceed the combined byte limit.");
        const { data, ...image } = await viewWorkspaceImage(config, guard, workspace, item.path, remaining);
        remaining -= image.bytes;
        metadata.push({ workspace_id: workspace.id, ...image });
        images.push({ type: "image" as const, mimeType: image.mimeType, data });
      }
      const text = metadata.map(image => `${image.path} (${image.width}×${image.height}, ${image.mimeType})`).join("\n");
      const output = result(text, { images: metadata, ...(metadata.length === 1 ? metadata[0] : {}) });
      return { ...output, content: [...output.content, ...images] };
    }
    register("view_image", "Return native PNG, JPEG, GIF, or WebP image blocks from the workspace.", {
      workspace_id: workspaceId, path: relativeFile.optional(), images: z.array(imageSchema).min(1).max(6).optional(), max_bytes: imageLimit
    }, annotationsRead, (args) => {
      if (args.images && (args.path || args.workspace_id) || (!args.images && !args.path)) {
        throw new WorkspaceError("Provide a path with an optional workspace_id, or an images array.");
      }
      return readImages(args.images ?? [{ path: args.path!, workspace_id: args.workspace_id }], args.max_bytes);
    });
    register("inspect_image", "Return one image's metadata and native pixels.", { ...imageSchema.shape, max_bytes: imageLimit },
      annotationsRead, (args) => readImages([args], args.max_bytes));
  }

  return server;
}
