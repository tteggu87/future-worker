import fsp from "node:fs/promises";
import path from "node:path";
import type { WorkspaceConfig } from "../config.js";
import type { PathGuard, Workspace } from "../guard.js";
import { getCachedFileExtraction, setCachedFileExtraction } from "./cache.js";
import { parsePythonImports, resolvePythonImportsFromParsed, type PythonImport } from "./pythonImports.js";
import { DEFAULT_ANALYSIS_LIMITS, type AnalysisConfidence, type AnalysisLanguage, type AnalysisSymbol, type AnalysisSymbolKind, type InventoryFile } from "./types.js";

const EXTRACTION_PARSER_VERSION = 1;
const EXTRACTION_CONCURRENCY = 8;

type Pattern = { regex: RegExp; kind: AnalysisSymbolKind };

const SCRIPT_DECLARATIONS: Pattern[] = [
  { regex: /^(?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/, kind: "function" },
  { regex: /^class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
  { regex: /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: "variable" }
];

const DECLARATIONS: Partial<Record<AnalysisLanguage, Pattern[]>> = {
  typescript: [
    { regex: /^(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "enum" },
    { regex: /^type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: "type" },
    { regex: /^interface\s+([A-Za-z_$][\w$]*)/, kind: "interface" },
    { regex: /^abstract\s+class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
    ...SCRIPT_DECLARATIONS
  ],
  javascript: SCRIPT_DECLARATIONS,
  python: [
    { regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "function" },
    { regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class" }
  ],
  go: [
    { regex: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: "function" },
    { regex: /^type\s+([A-Za-z_]\w*)\s+/, kind: "type" }
  ],
  rust: [
    { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function" },
    { regex: /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/, kind: "struct" },
    { regex: /^\s*(?:pub\s+)?enum\s+([A-Za-z_]\w*)/, kind: "enum" },
    { regex: /^\s*(?:pub\s+)?trait\s+([A-Za-z_]\w*)/, kind: "trait" }
  ],
  swift: [
    { regex: /^\s*(?:public\s+|internal\s+|private\s+)?func\s+([A-Za-z_]\w*)/, kind: "function" },
    { regex: /^\s*(?:public\s+|internal\s+|private\s+)?class\s+([A-Za-z_]\w*)/, kind: "class" },
    { regex: /^\s*(?:public\s+|internal\s+|private\s+)?struct\s+([A-Za-z_]\w*)/, kind: "struct" },
    { regex: /^\s*(?:public\s+|internal\s+|private\s+)?protocol\s+([A-Za-z_]\w*)/, kind: "protocol" }
  ],
  java: [
    { regex: /^\s*(?:(?:public|protected|private)\s+)?(?:static\s+)?class\s+([A-Za-z_]\w*)/, kind: "class" },
    { regex: /^\s*(?:(?:public|protected|private)\s+)?(?:static\s+)?interface\s+([A-Za-z_]\w*)/, kind: "interface" },
    { regex: /^\s*(?:(?:public|protected|private)\s+)?(?:static\s+)?enum\s+([A-Za-z_]\w*)/, kind: "enum" }
  ],
  csharp: [
    { regex: /^\s*(?:(?:public|protected|private|internal)\s+)?(?:static\s+)?class\s+([A-Za-z_]\w*)/, kind: "class" },
    { regex: /^\s*(?:(?:public|protected|private|internal)\s+)?(?:static\s+)?interface\s+([A-Za-z_]\w*)/, kind: "interface" },
    { regex: /^\s*(?:(?:public|protected|private|internal)\s+)?(?:static\s+)?struct\s+([A-Za-z_]\w*)/, kind: "struct" }
  ],
  c: [{ regex: /^\s*[A-Za-z_]\w*(?:\s+[*])?\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: "function" }],
  cpp: [
    { regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class" },
    { regex: /^\s*struct\s+([A-Za-z_]\w*)/, kind: "struct" },
    { regex: /^\s*[A-Za-z_:][\w:<>,*&]*(?:\s+[\w:<>,*&]+)*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: "function" }
  ]
};

const SOURCE_LANGUAGES = new Set<AnalysisLanguage>(["typescript", "javascript", "python", "go", "rust", "swift", "java", "csharp", "c", "cpp"]);

export function matchDeclaration(language: AnalysisLanguage, line: string): Pick<AnalysisSymbol, "name" | "kind" | "exported"> | undefined {
  const script = language === "typescript" || language === "javascript";
  let declaration = script ? line.replace(/^export\s+(?:default\s+)?/, "") : line;
  if (language === "typescript") declaration = declaration.replace(/^declare\s+/, "");
  for (const { regex, kind } of DECLARATIONS[language] ?? []) {
    const match = regex.exec(declaration);
    if (match) {
      return { name: match[1], kind, exported: script ? /^export\s/.test(line) : /\b(export|public|pub)\b/.test(line) };
    }
  }
  return undefined;
}

export interface ExtractedFile {
  path: string;
  symbols: AnalysisSymbol[];
  imports: Array<{ target: string; confidence: AnalysisConfidence; source: string }>;
}

interface RawFileExtraction {
  actualBytes: number;
  symbols: AnalysisSymbol[];
  specifiers: string[];
  pythonImports: PythonImport[];
}

function parseRawFile(file: InventoryFile, text: string): RawFileExtraction {
  const symbols: AnalysisSymbol[] = [];
  const specifiers: string[] = [];
  const pythonImports = file.language === "python" ? parsePythonImports(text) : [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = index === 0 ? lines[index].replace(/^\uFEFF/, "") : lines[index];
    const declaration = matchDeclaration(file.language, line);
    if (declaration) {
      symbols.push({ ...declaration, path: file.path, line: index + 1, confidence: "strong" });
    }
    for (const specifier of importSpecifiers(file.language, line)) {
      specifiers.push(specifier);
    }
  }
  return {
    actualBytes: Buffer.byteLength(text, "utf8"),
    symbols,
    specifiers,
    pythonImports
  };
}

function importSpecifiers(language: AnalysisLanguage, line: string): string[] {
  if (language === "typescript" || language === "javascript") {
    const match = line.match(/\b(?:import|export)\b[^"']*?["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)/);
    return match ? [match[1] ?? match[2]].filter(Boolean) : [];
  }
  if (language === "c" || language === "cpp") {
    const match = line.match(/^\s*#include\s*["<]([^">]+)[">]/);
    return match ? [match[1]] : [];
  }
  return [];
}

function resolveInternalImport(fromPath: string, specifier: string, files: Set<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const raw = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
  const withoutRuntimeExtension = raw.replace(/\.(js|mjs|cjs)$/, "");
  const candidates = [raw, withoutRuntimeExtension, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".swift", ".java", ".cs", ".c", ".cpp", ".h", ".hpp"].map((ext) => `${withoutRuntimeExtension}${ext}`), ...["index.ts", "index.tsx", "index.js", "index.py"].map((name) => `${withoutRuntimeExtension}/${name}`)];
  return candidates.find((candidate) => files.has(candidate));
}

export async function extractWorkspaceFiles(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  inventoryFiles: InventoryFile[],
  options: { includeImports?: boolean } = {}
): Promise<{ files: ExtractedFile[]; analyzedFiles: number; scannedBytes: number; truncated: boolean; skippedFiles: number; unstableReads: number; warnings: string[] }> {
  const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const includeImports = options.includeImports !== false;
  const eligible: InventoryFile[] = [];
  let estimatedBytes = 0;
  let sourceBudgetReached = false;

  for (const file of inventoryFiles) {
    if (!SOURCE_LANGUAGES.has(file.language) || file.generated) continue;
    if (eligible.length >= limits.maxAnalyzedFiles || estimatedBytes + file.bytes > limits.maxScannedBytes) {
      sourceBudgetReached = true;
      break;
    }
    estimatedBytes += file.bytes;
    eligible.push(file);
  }

  const rawResults = new Array<RawFileExtraction | undefined>(eligible.length);
  const uncachedIndices: number[] = [];

  for (let i = 0; i < eligible.length; i += 1) {
    const file = eligible[i]!;
    const cacheKey = `${workspace.root}\0${file.path}`;
    const cached = file.identity !== undefined && file.changedMs !== undefined
      ? getCachedFileExtraction<RawFileExtraction>(cacheKey)
      : undefined;
    if (
      cached &&
      cached.bytes === file.bytes &&
      cached.modifiedMs === file.modifiedMs &&
      cached.changedMs === file.changedMs &&
      cached.identity === file.identity &&
      cached.parserVersion === EXTRACTION_PARSER_VERSION
    ) {
      rawResults[i] = cached.data;
    } else {
      uncachedIndices.push(i);
    }
  }

  let skippedFiles = 0;
  let unstableReads = 0;
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < uncachedIndices.length) {
      const idx = uncachedIndices[cursor++]!;
      const file = eligible[idx]!;
      try {
        const resolved = guard.resolve(workspace, file.path);
        const handle = await fsp.open(resolved.absPath, "r");
        let text: string;
        let statAfter: Awaited<ReturnType<typeof handle.stat>>;
        try {
          const statBefore = await handle.stat();
          if (!statBefore.isFile()) {
            skippedFiles += 1;
            continue;
          }
          text = await handle.readFile("utf8");
          statAfter = await handle.stat();
          if (
            statBefore.size !== statAfter.size ||
            statBefore.mtimeMs !== statAfter.mtimeMs ||
            statBefore.ctimeMs !== statAfter.ctimeMs ||
            statBefore.dev !== statAfter.dev ||
            statBefore.ino !== statAfter.ino
          ) {
            skippedFiles += 1;
            continue;
          }
        } finally {
          await handle.close();
        }
        const parsed = parseRawFile(file, text);
        rawResults[idx] = parsed;
        const actualIdentity = `${statAfter.dev}:${statAfter.ino}`;
        const matchesInventory =
          file.identity !== undefined &&
          file.changedMs !== undefined &&
          statAfter.size === file.bytes &&
          statAfter.mtimeMs === file.modifiedMs &&
          statAfter.ctimeMs === file.changedMs &&
          actualIdentity === file.identity &&
          parsed.actualBytes === statAfter.size;
        if (matchesInventory) {
          const weight = 1 + parsed.symbols.length + parsed.specifiers.length + parsed.pythonImports.length;
          setCachedFileExtraction(`${workspace.root}\0${file.path}`, {
            bytes: statAfter.size,
            modifiedMs: statAfter.mtimeMs,
            changedMs: statAfter.ctimeMs,
            identity: actualIdentity,
            parserVersion: EXTRACTION_PARSER_VERSION,
            weight,
            data: parsed
          });
        } else if (file.identity !== undefined && file.changedMs !== undefined) {
          unstableReads += 1;
        }
      } catch {
        skippedFiles += 1;
      }
    }
  }

  const workerCount = Math.min(EXTRACTION_CONCURRENCY, uncachedIndices.length);
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  const fileSet = includeImports ? new Set(inventoryFiles.map((file) => file.path)) : undefined;
  const resolvePythonImports = includeImports ? resolvePythonImportsFromParsed(inventoryFiles) : undefined;
  const extracted: ExtractedFile[] = [];
  let scannedBytes = 0;
  let symbolCount = 0;
  let symbolBudgetReached = false;

  for (let i = 0; i < eligible.length; i += 1) {
    const raw = rawResults[i];
    if (!raw) continue;
    const file = eligible[i]!;
    if (scannedBytes + raw.actualBytes > limits.maxScannedBytes) {
      sourceBudgetReached = true;
      break;
    }
    scannedBytes += raw.actualBytes;
    const remainingSymbols = Math.max(0, limits.maxSymbols - symbolCount);
    const symbols = raw.symbols.length <= remainingSymbols ? raw.symbols : raw.symbols.slice(0, remainingSymbols);
    if (raw.symbols.length > remainingSymbols) symbolBudgetReached = true;
    symbolCount += symbols.length;

    const imports: ExtractedFile["imports"] = [];
    if (includeImports && fileSet && resolvePythonImports) {
      if (file.language === "python") {
        imports.push(...resolvePythonImports(file.path, raw.pythonImports));
      }
      const seenImports = new Set<string>(imports.map((item) => item.target));
      for (const specifier of raw.specifiers) {
        const target = resolveInternalImport(file.path, specifier, fileSet);
        if (target && !seenImports.has(target)) {
          seenImports.add(target);
          imports.push({ target, confidence: "strong", source: "built-in import extraction" });
        }
      }
    }
    extracted.push({ path: file.path, symbols, imports });
  }

  const warnings = [
    ...(sourceBudgetReached ? ["Source analysis reached its file or byte limit."] : []),
    ...(symbolBudgetReached ? ["Symbol extraction reached its configured limit."] : []),
    ...(skippedFiles ? [`Skipped ${skippedFiles} source file${skippedFiles === 1 ? "" : "s"} that changed or became unreadable during analysis.`] : [])
  ];
  return {
    files: extracted,
    analyzedFiles: extracted.length,
    scannedBytes,
    truncated: sourceBudgetReached || symbolBudgetReached || skippedFiles > 0,
    skippedFiles,
    unstableReads,
    warnings
  };
}
