const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const HEX_40_PATTERN = /^[0-9a-f]{40}$/;
const WHITESPACE_CHARS = new Set([" ", "\t", "\r", "\n"]);

const JSON_TOKEN_KINDS = {
  lbrace: "lbrace",
  rbrace: "rbrace",
  lbracket: "lbracket",
  rbracket: "rbracket",
  colon: "colon",
  comma: "comma",
  string: "string",
  literal: "literal",
} as const;

type JsonTokenKind = (typeof JSON_TOKEN_KINDS)[keyof typeof JSON_TOKEN_KINDS];

type JsonToken = {
  readonly kind: JsonTokenKind;
  readonly value: string;
};

const SINGLE_CHAR_TOKENS: Readonly<Record<string, JsonTokenKind>> = {
  "{": JSON_TOKEN_KINDS.lbrace,
  "}": JSON_TOKEN_KINDS.rbrace,
  "[": JSON_TOKEN_KINDS.lbracket,
  "]": JSON_TOKEN_KINDS.rbracket,
  ":": JSON_TOKEN_KINDS.colon,
  ",": JSON_TOKEN_KINDS.comma,
};

function readJsonString(source: string, start: number): { value: string; next: number } {
  let index = start + 1;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === '"') {
      const raw = source.slice(start, index + 1);
      return { value: JSON.parse(raw) as string, next: index + 1 };
    }
    index += 1;
  }
  throw new Error("Unterminated JSON string");
}

function readJsonLiteral(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const ch = source[index];
    if (ch === undefined || WHITESPACE_CHARS.has(ch) || ch in SINGLE_CHAR_TOKENS) break;
    index += 1;
  }
  return index;
}

function tokenizeJson(source: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    if (ch === undefined || WHITESPACE_CHARS.has(ch)) {
      index += 1;
      continue;
    }
    const single = SINGLE_CHAR_TOKENS[ch];
    if (single !== undefined) {
      tokens.push({ kind: single, value: ch });
      index += 1;
      continue;
    }
    if (ch === '"') {
      const parsed = readJsonString(source, index);
      tokens.push({ kind: JSON_TOKEN_KINDS.string, value: parsed.value });
      index = parsed.next;
      continue;
    }
    const next = readJsonLiteral(source, index);
    tokens.push({ kind: JSON_TOKEN_KINDS.literal, value: source.slice(index, next) });
    index = next;
  }
  return tokens;
}

function scanObjectForDuplicates(
  tokens: readonly JsonToken[],
  start: number,
  path: string,
): number {
  const seen = new Set<string>();
  let index = start + 1;
  if (tokens[index]?.kind === JSON_TOKEN_KINDS.rbrace) return index + 1;
  while (index < tokens.length) {
    const keyToken = tokens[index];
    if (keyToken?.kind !== JSON_TOKEN_KINDS.string)
      throw new Error(`Expected object key at ${path}`);
    if (seen.has(keyToken.value)) {
      throw new Error(`Duplicate JSON key "${keyToken.value}" at ${path}`);
    }
    seen.add(keyToken.value);
    if (tokens[index + 1]?.kind !== JSON_TOKEN_KINDS.colon) {
      throw new Error(`Expected ":" at ${path}`);
    }
    index = scanValueForDuplicates(tokens, index + 2, `${path}.${keyToken.value}`);
    const sep = tokens[index];
    if (sep?.kind === JSON_TOKEN_KINDS.comma) {
      index += 1;
      continue;
    }
    if (sep?.kind === JSON_TOKEN_KINDS.rbrace) return index + 1;
    throw new Error(`Unexpected token in object at ${path}`);
  }
  throw new Error(`Unterminated object at ${path}`);
}

function scanArrayForDuplicates(tokens: readonly JsonToken[], start: number, path: string): number {
  let index = start + 1;
  let element = 0;
  if (tokens[index]?.kind === JSON_TOKEN_KINDS.rbracket) return index + 1;
  while (index < tokens.length) {
    index = scanValueForDuplicates(tokens, index, `${path}[${element}]`);
    element += 1;
    const sep = tokens[index];
    if (sep?.kind === JSON_TOKEN_KINDS.comma) {
      index += 1;
      continue;
    }
    if (sep?.kind === JSON_TOKEN_KINDS.rbracket) return index + 1;
    throw new Error(`Unexpected token in array at ${path}`);
  }
  throw new Error(`Unterminated array at ${path}`);
}

function scanValueForDuplicates(tokens: readonly JsonToken[], start: number, path: string): number {
  const token = tokens[start];
  if (!token) throw new Error(`Unexpected end of JSON at ${path}`);
  if (token.kind === JSON_TOKEN_KINDS.lbrace) return scanObjectForDuplicates(tokens, start, path);
  if (token.kind === JSON_TOKEN_KINDS.lbracket) return scanArrayForDuplicates(tokens, start, path);
  if (token.kind === JSON_TOKEN_KINDS.string || token.kind === JSON_TOKEN_KINDS.literal) {
    return start + 1;
  }
  throw new Error(`Unexpected JSON token "${token.value}" at ${path}`);
}

export function parseStrictJson(source: string): unknown {
  const parsed: unknown = JSON.parse(source);
  const tokens = tokenizeJson(source);
  const end = scanValueForDuplicates(tokens, 0, "$");
  if (end !== tokens.length) throw new Error("Trailing tokens in JSON document");
  return parsed;
}

export function assertPlainObject(
  value: unknown,
  label: string,
  allowedKeys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`${label} contains unknown field "${key}"`);
  }
  return record;
}

export function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function assertPositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

export function assertLowerHex64(value: unknown, label: string): string {
  const text = assertNonEmptyString(value, label);
  if (!HEX_64_PATTERN.test(text)) {
    throw new Error(`${label} must be a 64-character lowercase hexadecimal SHA-256 digest`);
  }
  return text;
}

export function assertLowerHex40(value: unknown, label: string): string {
  const text = assertNonEmptyString(value, label);
  if (!HEX_40_PATTERN.test(text)) {
    throw new Error(`${label} must be a 40-character lowercase hexadecimal Git commit SHA`);
  }
  return text;
}
