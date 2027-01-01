/** Strict parsing shared by the hardware receipt and the scene matrix evidence behind it. */
import assert from "node:assert/strict";

export function assertCount(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    `${label} must be a non-negative safe integer`,
  );
  return value;
}

export function assertBoolean(value: unknown, label: string): boolean {
  assert.ok(typeof value === "boolean", `${label} must be a boolean`);
  return value;
}

export function assertNone(found: readonly string[], message: string): void {
  assert.ok(found.length === 0, message);
}

export function parseRecordOf<T>(
  value: unknown,
  label: string,
  parseValue: (entry: unknown, entryLabel: string) => T,
): Readonly<Record<string, T>> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be a JSON object`,
  );
  const parsed: Record<string, T> = {};
  for (const [key, entry] of Object.entries(value)) {
    parsed[key] = parseValue(entry, `${label}.${key}`);
  }
  return parsed;
}

export function parseArray<T>(
  value: unknown,
  label: string,
  parseEntry: (entry: unknown, entryLabel: string) => T,
): readonly T[] {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value.map((entry, index) => parseEntry(entry, `${label}[${index}]`));
}

export function indexUnique<T>(
  entries: readonly T[],
  keyOf: (entry: T) => string,
  label: string,
): Map<string, T> {
  const byKey = new Map<string, T>();
  for (const entry of entries) {
    const key = keyOf(entry);
    assert.ok(!byKey.has(key), `${label} contains duplicate scene "${key}"`);
    byKey.set(key, entry);
  }
  return byKey;
}
