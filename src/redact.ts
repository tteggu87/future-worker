const OPENAI_SECRET_PATTERN = /\bsk-[A-Za-z0-9_-]{10,}\b/g;
const COMMON_TOKEN_PATTERN = /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|gh[opsru]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9_-]{20,})\b/g;
const BEARER_TOKEN_PATTERN = /\b(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const CLI_TOKEN_PATTERN = /((?:\bngrok\s+config\s+add-authtoken|\bcloudflared\s+service\s+install|--(?:token|access-token|auth-token|api[_-]?key|authtoken))(?:=|\s+))[A-Za-z0-9._~+/=-]{8,}/gi;
const QUERY_TOKEN_PATTERN = /([?&](?:codexpro_token|token|access_token|auth_token|api[_-]?key)=)[^&\s"'`<>]{8,}/gi;
const CODEXPRO_TOKEN_ASSIGNMENT_PATTERN = /\b(codexpro_token\s*=\s*)(?:"[^"\r\n]{8,512}"|'[^'\r\n]{8,512}'|`[^`\r\n]{8,512}`|[A-Za-z0-9_./+=-]{8,512})/gi;
const CODEXPRO_TOKEN_FIELD_PATTERN = /(["']?codexpro_token["']?\s*:\s*)(?:"[^"\r\n]{8,512}"|'[^'\r\n]{8,512}'|`[^`\r\n]{8,512}`|[A-Za-z0-9_./+=-]{8,512})/gi;
const SECRET_ASSIGNMENT_PATTERN = /(\b[A-Za-z0-9_]{0,64}(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Za-z0-9_]{0,64}\s*=\s*)(?:"[^"\r\n]{12,512}"|'[^'\r\n]{12,512}'|`[^`\r\n]{12,512}`|[A-Za-z0-9_./+=-]{20,512})/gi;
const SECRET_FIELD_PATTERN = /(["']?[A-Za-z0-9_]{0,64}(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Za-z0-9_]{0,64}["']?\s*:\s*)(?:"[^"\r\n]{12,512}"|'[^'\r\n]{12,512}'|`[^`\r\n]{12,512}`|[A-Za-z0-9_./+=-]{20,512})/gi;
const MASK = "[REDACTED_SECRET]";
const EXAMPLES = new Set([
  MASK.toLowerCase(),
  "replace-me",
  "replace-with-long-random-token",
  "replace-with-a-long-random-token",
  "keep-this-codexpro-token-stable",
  "keep-this-stable-token",
  "your-ngrok-token",
  "your-token",
  "your-api-key-here",
  "<openai_api_key>",
  "sk-..."
]);
const ENV_REFERENCE = /^(?:process\.env\.|import\.meta\.env\.)[A-Za-z_][A-Za-z0-9_]*$/;
const OAUTH_AUTH_METHOD_FIELD = /^(["']?)token_endpoint_auth_method\1\s*:\s*$/;
const OAUTH_AUTH_METHOD_VALUE = /^(["'`])client_secret_(?:post|basic)\1$/;
// Keep these reference definitions eligible for guarded source snapshots.
const PROFILE_ASSIGNMENT = "CONNECTOR_TOKEN_PROFILE" + "=";
const HTTP_ASSIGNMENT = "CODEXPRO_HTTP_TOKEN" + "=";
const PROFILE_REFERENCE = new RegExp("^" + PROFILE_ASSIGNMENT + String.raw`"\$HOME/\.codexpro/profiles/[a-f0-9]{24}\.json"$`);
const HTTP_FROM_PROFILE = HTTP_ASSIGNMENT + `"$(node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.token || ""))' "$CONNECTOR_TOKEN_PROFILE")"`;

type SecretRule = { pattern: RegExp; kind: "literal" | "example" | "assignment" | "field" };
const SECRET_RULES: SecretRule[] = [
  { pattern: OPENAI_SECRET_PATTERN, kind: "literal" },
  { pattern: COMMON_TOKEN_PATTERN, kind: "literal" },
  { pattern: BEARER_TOKEN_PATTERN, kind: "literal" },
  { pattern: QUERY_TOKEN_PATTERN, kind: "literal" },
  { pattern: CLI_TOKEN_PATTERN, kind: "example" },
  { pattern: CODEXPRO_TOKEN_ASSIGNMENT_PATTERN, kind: "assignment" },
  { pattern: CODEXPRO_TOKEN_FIELD_PATTERN, kind: "field" },
  { pattern: SECRET_ASSIGNMENT_PATTERN, kind: "assignment" },
  { pattern: SECRET_FIELD_PATTERN, kind: "field" }
];

function isExample(value: string): boolean {
  const unquoted = value.replace(/^(["'`])([^\r\n]*)\1$/, "$2");
  return EXAMPLES.has(unquoted.toLowerCase());
}

function isLauncherReference(text: string, index: number, prefix: string): boolean {
  if (prefix !== PROFILE_ASSIGNMENT && prefix !== HTTP_ASSIGNMENT) return false;
  // A shell substitution can contain nested quotes. Check the whole source
  // line from the assignment, including when read and diff output prefix it.
  const newline = text.indexOf("\n", index);
  const assignment = text.slice(index, newline < 0 ? text.length : newline).trimEnd();
  return PROFILE_REFERENCE.test(assignment) || assignment === HTTP_FROM_PROFILE;
}

function isPublicOAuthAuthMethod(text: string, index: number, end: number, prefix: string, value: string): boolean {
  // Match the whole field and literal, rather than exempting every name or
  // value that happens to mention an OAuth authentication method.
  return (index === 0 || /[\s,{]/.test(text[index - 1])) &&
    OAUTH_AUTH_METHOD_FIELD.test(prefix) && OAUTH_AUTH_METHOD_VALUE.test(value) &&
    /^[ \t]*(?:[,}\r\n]|$)/.test(text.slice(end));
}

function* secretRanges(text: string): Generator<{ start: number; end: number }, void> {
  for (const { pattern, kind } of SECRET_RULES) {
    // Always match the original text, including credentials embedded inside
    // a generic assignment that would otherwise look like a reference.
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const prefix = match[1] ?? "";
      const value = match[0].slice(prefix.length);
      if (kind === "assignment" && isLauncherReference(text, index, prefix)) continue;
      const reference = (kind === "assignment" || kind === "field") && ENV_REFERENCE.test(value);
      let end = index + match[0].length;
      if (kind === "field" && isPublicOAuthAuthMethod(text, index, end, prefix, value)) continue;
      if (reference || (kind !== "literal" && isExample(value))) {
        const next = text[end];
        const fieldValueEnds = kind === "field" && (reference || /^["'`]/.test(value)) && /[,}]/.test(next);
        if (!next || /\s/.test(next) || fieldValueEnds || (reference && next === ";")) continue;
        // Unrecognized trailing characters are part of a suspicious value,
        // even if the detection pattern stopped on one of them.
        while (end < text.length && /[^\s"'`]/.test(text[end])) end++;
      }
      yield { start: index + prefix.length, end };
    }
  }
}

export function hasSecretValue(text: string): boolean {
  return !secretRanges(text).next().done;
}

export function redactSensitiveText(text: string): string {
  const ranges = [...secretRanges(text)].sort((left, right) => left.start - right.start);
  let output = "";
  let consumed = 0;
  for (const { start, end } of ranges) {
    if (start >= consumed) output += text.slice(consumed, start) + MASK;
    consumed = Math.max(consumed, end);
  }
  return output + text.slice(consumed);
}

export function redactStructured<T>(value: T, depth = 0): T {
  if (depth > 8) return value;
  if (typeof value === "string") return redactSensitiveText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactStructured(item, depth + 1)) as T;

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = redactStructured(item, depth + 1);
  }
  return out as T;
}
