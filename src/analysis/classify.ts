import path from "node:path";
import type { AnalysisFileRole, AnalysisLanguage, InventoryFile } from "./types.js";

const LANGUAGE_BY_EXTENSION: Record<string, AnalysisLanguage> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".swift": "swift",
  ".java": "java",
  ".cs": "csharp",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".md": "markdown",
  ".mdx": "markdown",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell"
};

const TEST_PATTERNS = [/(^|\/)(__tests__|test|tests|spec)\//i, /\.(test|spec)\.[^.]+$/i, /_test\.go$/i, /Tests?\.swift$/i];
const PYTHON_TEST_NAME = /^(?:test_.*|.*_test)\.py$/;
const GENERATED_PATTERNS = [/(^|\/)(generated|vendor|vendors|third_party)\//i, /\.generated\./i, /\.g\.(cs|dart)$/i];
const INFRA_PATTERNS = [/(^|\/)(\.github|infra|infrastructure|terraform|deploy|k8s|helm)\//i, /(^|\/)Dockerfile$/i];
const CONFIG_NAMES = new Set(["tsconfig.json"]);
const PROJECT_MANIFESTS: readonly { projectType: string; names?: string[]; extensions?: string[] }[] = [
  { projectType: "node", names: ["package.json"] },
  { projectType: "python", names: ["pyproject.toml", "requirements.txt"] },
  { projectType: "go", names: ["go.mod"] },
  { projectType: "rust", names: ["cargo.toml"] },
  { projectType: "swift", names: ["package.swift"] },
  { projectType: "jvm", names: ["pom.xml", "build.gradle", "build.gradle.kts"] },
  { projectType: "dotnet", extensions: [".csproj", ".sln"] },
  { projectType: "native", names: ["makefile", "cmakelists.txt"] },
  { projectType: "ruby", names: ["gemfile"] },
  { projectType: "php", names: ["composer.json"] },
  { projectType: "deno", names: ["deno.json", "deno.jsonc"] },
  { projectType: "nix", names: ["flake.nix"] }
];
const ENTRYPOINT_NAMES = new Set(["index.ts", "index.js", "main.ts", "main.js", "main.py", "main.go", "main.rs", "lib.rs", "App.swift", "Program.cs"]);

export function classifyLanguage(filePath: string): AnalysisLanguage {
  return LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "unknown";
}

export function isGeneratedFile(filePath: string): boolean {
  return GENERATED_PATTERNS.some((pattern) => pattern.test(filePath));
}

export function isEntrypoint(filePath: string): boolean {
  return ENTRYPOINT_NAMES.has(path.basename(filePath));
}

function manifestProjectType(filePath: string): string | undefined {
  const basename = path.basename(filePath).toLowerCase();
  const extension = path.extname(basename);
  return PROJECT_MANIFESTS.find((manifest) =>
    manifest.names?.includes(basename) || manifest.extensions?.includes(extension)
  )?.projectType;
}

export function isManifestFile(filePath: string): boolean {
  return manifestProjectType(filePath) !== undefined;
}

export function classifyFileRole(filePath: string, language = classifyLanguage(filePath)): AnalysisFileRole {
  const basename = path.basename(filePath);
  if (isManifestFile(filePath)) return "config";
  if (isGeneratedFile(filePath)) return "generated";
  if (TEST_PATTERNS.some((pattern) => pattern.test(filePath)) || (language === "python" && PYTHON_TEST_NAME.test(basename))) return "test";
  if (CONFIG_NAMES.has(basename) || /(^|\/)(config|configs)\//i.test(filePath)) return "config";
  if (language === "markdown" || /(^|\/)docs?\//i.test(filePath)) return "docs";
  if (INFRA_PATTERNS.some((pattern) => pattern.test(filePath))) return "infrastructure";
  if (["typescript", "javascript", "python", "go", "rust", "swift", "java", "csharp", "c", "cpp"].includes(language)) return "source";
  return "other";
}

export function detectProjectTypes(files: InventoryFile[]): string[] {
  const detected = new Set(files.map((file) => manifestProjectType(file.path)));
  return PROJECT_MANIFESTS.map(({ projectType }) => projectType).filter((projectType) => detected.has(projectType));
}

export function detectRiskSignals(filePath: string): string[] {
  const value = filePath.toLowerCase();
  const risks: string[] = [];
  if (/(auth|session|token|oauth|login)/.test(value)) risks.push("authentication");
  if (/(migration|schema|prisma|drizzle)/.test(value)) risks.push("migration");
  if (/(database|storage|repository|model)/.test(value)) risks.push("storage");
  if (/(package\.json|lock|build|webpack|vite|tsconfig)/.test(value)) risks.push("build");
  if (/(config|settings|\.ya?ml|\.toml)/.test(value)) risks.push("configuration");
  if (/(api|public|export|route)/.test(value)) risks.push("public-api");
  return [...new Set(risks)];
}
