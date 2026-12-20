import fsp from "node:fs/promises";
import path from "node:path";
import type { WorkspaceConfig } from "../config.js";
import type { PathGuard, Workspace } from "../guard.js";
import { pythonImportResolver } from "./pythonImports.js";
import { DEFAULT_ANALYSIS_LIMITS, type AnalysisConfidence, type AnalysisLanguage, type AnalysisSymbol, type AnalysisSymbolKind, type InventoryFile } from "./types.js";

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
  text: string;
  symbols: AnalysisSymbol[];
  imports: Array<{ target: string; confidence: AnalysisConfidence; source: string }>;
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
  inventoryFiles: InventoryFile[]
): Promise<{ files: ExtractedFile[]; analyzedFiles: number; scannedBytes: number; truncated: boolean; warnings: string[] }> {
  const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const fileSet = new Set(inventoryFiles.map((file) => file.path));
  const resolvePythonImports = pythonImportResolver(inventoryFiles);
  const extracted: ExtractedFile[] = [];
  let scannedBytes = 0;
  let symbolCount = 0;
  let sourceBudgetReached = false;
  let symbolBudgetReached = false;
  let skippedFiles = 0;
  for (const file of inventoryFiles) {
    if (!SOURCE_LANGUAGES.has(file.language) || file.generated) continue;
    if (extracted.length >= limits.maxAnalyzedFiles || scannedBytes + file.bytes > limits.maxScannedBytes) {
      sourceBudgetReached = true;
      break;
    }
    let text: string;
    try {
      const resolved = guard.resolve(workspace, file.path);
      text = await fsp.readFile(resolved.absPath, "utf8");
    } catch {
      skippedFiles += 1;
      continue;
    }
    const actualBytes = Buffer.byteLength(text, "utf8");
    if (scannedBytes + actualBytes > limits.maxScannedBytes) {
      sourceBudgetReached = true;
      break;
    }
    scannedBytes += actualBytes;
    const symbols: AnalysisSymbol[] = [];
    const imports = file.language === "python" ? resolvePythonImports(file.path, text) : [];
    const seenImports = new Set<string>();
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = index === 0 ? lines[index].replace(/^\uFEFF/, "") : lines[index];
      const declaration = matchDeclaration(file.language, line);
      if (declaration) {
        if (symbolCount < limits.maxSymbols) {
          symbols.push({ ...declaration, path: file.path, line: index + 1, confidence: "strong" });
          symbolCount += 1;
        } else {
          symbolBudgetReached = true;
        }
      }
      for (const specifier of importSpecifiers(file.language, line)) {
        const target = resolveInternalImport(file.path, specifier, fileSet);
        if (target && !seenImports.has(target)) {
          seenImports.add(target);
          imports.push({ target, confidence: "strong", source: "built-in import extraction" });
        }
      }
    }
    extracted.push({ path: file.path, text, symbols, imports });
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
    warnings
  };
}
