import path from "node:path";
import type { InventoryFile } from "./types.js";

type ImportTarget = { target: string; confidence: "strong" | "inferred"; source: string };
export type PythonImport = { module: string[]; levels: number; members: string[] };
type Resolution = { targets: string[]; packageDir?: string };

const identifier = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
const tokenAt = /[\p{XID_Start}_][\p{XID_Continue}]*/uy;
const maxStatementTokens = 4096;
const suiteHeads = new Set(["if", "elif", "else", "try", "except", "finally", "for", "while", "with", "def", "class", "async", "case"]);

function skipReplacement(text: string, start: number, nesting: number): number {
  if (nesting > 16) return text.length;
  let depth = 0;
  let format = false;
  for (let i = start; i < text.length;) {
    const char = text[i];
    if (char === "}" && depth === 0) return i + 1;
    if (format) {
      i = char === "{" ? skipReplacement(text, i + 1, nesting + 1) : i + 1;
      continue;
    }
    if (char === "'" || char === '"') {
      i = skipString(text, i, nesting + 1);
      continue;
    }
    if (char === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (char === ":" && depth === 0) format = true;
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if (char === ")" || char === "]" || char === "}") depth -= 1;
    i += 1;
  }
  return text.length;
}

function skipString(text: string, start: number, nesting = 0): number {
  if (nesting > 16) return text.length;
  const quote = text[start];
  const triple = quote.repeat(3);
  const delimiter = text.startsWith(triple, start) ? triple : quote;
  const prefix = text.slice(Math.max(0, start - 3), start);
  const interpolated = /(?:^|[^\p{XID_Continue}])(?:[ft]r?|r[ft])$/iu.test(prefix);
  for (let i = start + delimiter.length; i < text.length;) {
    if (text.startsWith(delimiter, i)) return i + delimiter.length;
    if (text[i] === "\\" && !(interpolated && text[i + 1] === "{")) {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
    } else if (interpolated && text[i] === "{") {
      if (text[i + 1] === "{") {
        i += 2;
        continue;
      }
      i = skipReplacement(text, i + 1, nesting + 1);
    } else {
      if (delimiter.length === 1 && (text[i] === "\n" || text[i] === "\r")) return text.length;
      i += 1;
    }
  }
  return text.length;
}

function* importStatements(text: string): Generator<string[]> {
  let depth = 0;
  let statementStart = true;
  let suiteHeader = false;
  let pendingLambdas = 0;
  let tokens: string[] | undefined;
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === "\\" && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (char === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (depth === 0 && char === ":" && suiteHeader && pendingLambdas > 0) {
      pendingLambdas -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && (char === "\n" || char === "\r" || char === ";" || (char === ":" && suiteHeader))) {
      if (tokens) yield tokens;
      tokens = undefined;
      statementStart = true;
      suiteHeader = false;
      pendingLambdas = 0;
      i += 1;
      continue;
    }
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      tokens = undefined;
      statementStart = false;
      i = skipString(text, i);
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);

    if (statementStart || tokens || (suiteHeader && depth === 0)) {
      tokenAt.lastIndex = i;
      const token = tokenAt.exec(text)?.[0] ?? char;
      if (statementStart) {
        tokens = token === "from" || token === "import" ? [token] : undefined;
        suiteHeader = suiteHeads.has(token);
      } else if (tokens && tokens.length < maxStatementTokens) {
        tokens.push(token);
      } else {
        tokens = undefined;
        if (suiteHeader && token === "lambda") pendingLambdas += 1;
      }
      i += token.length;
    } else {
      i += 1;
    }
    statementStart = false;
  }
  if (tokens && depth === 0) yield tokens;
}

function parseImport(tokens: string[]): PythonImport[] {
  let index = 1;
  const take = (token: string) => {
    if (tokens[index] !== token) return false;
    index += 1;
    return true;
  };
  const name = () => {
    const value = tokens[index];
    if (!value || !identifier.test(value) || ["import", "from", "as"].includes(value)) return undefined;
    index += 1;
    return value.normalize("NFKC");
  };
  const moduleName = () => {
    const first = name();
    if (!first) return undefined;
    const parts = [first];
    while (take(".")) {
      const part = name();
      if (!part) return undefined;
      parts.push(part);
    }
    return parts;
  };
  const alias = () => !take("as") || name() !== undefined;

  if (tokens[0] === "import") {
    const imports: PythonImport[] = [];
    do {
      const module = moduleName();
      if (!module || !alias()) return [];
      imports.push({ module, levels: 0, members: [] });
    } while (take(","));
    return index === tokens.length ? imports : [];
  }

  let levels = 0;
  while (take(".")) levels += 1;
  const module = tokens[index] === "import" && levels > 0 ? [] : moduleName();
  if (!module || !take("import") || (levels === 0 && module[0] === "__future__")) return [];
  if (take("*")) return index === tokens.length ? [{ module, levels, members: [] }] : [];
  const parenthesized = take("(");
  const members: string[] = [];
  do {
    if (parenthesized && members.length && tokens[index] === ")") break;
    const member = name();
    if (!member || !alias()) return [];
    members.push(member);
  } while (take(","));
  if (parenthesized && !take(")")) return [];
  return index === tokens.length ? [{ module, levels, members }] : [];
}

export function parsePythonImports(source: string): PythonImport[] {
  const parsed: PythonImport[] = [];
  for (const statement of importStatements(source)) {
    for (const item of parseImport(statement)) parsed.push(item);
  }
  return parsed;
}

export function resolvePythonImportsFromParsed(inventory: InventoryFile[]): (fromPath: string, parsed: readonly PythonImport[]) => ImportTarget[] {
  const files = new Set(inventory.filter((file) => file.language === "python" && !file.generated).map((file) => file.path));
  const directories = new Set<string>();
  for (const file of files) {
    for (let dir = path.posix.dirname(file); dir !== "." && !directories.has(dir); dir = path.posix.dirname(dir)) {
      directories.add(dir);
    }
  }

  function resolve(root: string, parts: string[]): Resolution | undefined {
    let dir = root;
    const targets: string[] = [];
    if (!parts.length && files.has(`${dir}/__init__.py`)) targets.push(`${dir}/__init__.py`);
    for (const [index, part] of parts.entries()) {
      dir = dir ? `${dir}/${part}` : part;
      const init = `${dir}/__init__.py`;
      const module = `${dir}.py`;
      if (files.has(init)) targets.push(init);
      else if (files.has(module)) {
        return index === parts.length - 1 ? { targets: [...targets, module] } : undefined;
      } else if (!directories.has(dir)) return undefined;
    }
    return { targets, packageDir: dir };
  }

  return (fromPath, parsed) => {
    const imports = new Map<string, ImportTarget>();
    const add = (target: string, confidence: ImportTarget["confidence"]) => {
      if (target === fromPath || imports.get(target)?.confidence === "strong") return;
      imports.set(target, {
        target,
        confidence,
        source: confidence === "strong" ? "built-in Python import extraction" : "possible Python from-import submodule"
      });
    };
    const packageParts = fromPath.split("/").slice(0, -1);
    const sourceRootDepth = packageParts[0] === "src" && !files.has("src/__init__.py") ? 1 : 0;
    for (const { module, levels, members } of parsed) {
      let base: Resolution | undefined;
      if (levels > 0) {
        if (levels > packageParts.length - sourceRootDepth) continue;
        base = resolve(packageParts.slice(0, packageParts.length - levels + 1).join("/"), module);
      } else {
        const roots = ["", "src"].filter((root) => resolve(root, module.slice(0, 1)));
        if (roots.length === 1) base = resolve(roots[0], module);
      }
      if (!base) continue;
      for (const target of base.targets) add(target, "strong");
      if (!base.packageDir) continue;
      for (const member of members) {
        for (const target of resolve(base.packageDir, [member])?.targets ?? []) add(target, "inferred");
      }
    }
    return [...imports.values()];
  };
}

export function pythonImportResolver(inventory: InventoryFile[]): (fromPath: string, source: string) => ImportTarget[] {
  const resolveParsed = resolvePythonImportsFromParsed(inventory);
  return (fromPath, source) => resolveParsed(fromPath, parsePythonImports(source));
}
