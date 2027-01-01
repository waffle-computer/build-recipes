import assert from "node:assert/strict";
import { basename } from "node:path";
import { assertNonEmptyString, assertPlainObject } from "../json-strict.ts";
import { parseTextByPath } from "./license-files.ts";

/**
 * Where the files a build writes before compiling them come from. Each key is an entry that
 * `sortTrace` names, and is in one of the two maps.
 */
export interface GeneratedFiles {
  /** Upstream files whose text ends up in each one: templates, tables and generators. */
  readonly from: Readonly<Record<string, readonly string[]>>;
  /** The reason no upstream text does. */
  readonly written: Readonly<Record<string, string>>;
}

export const NO_GENERATED_FILES: GeneratedFiles = { from: {}, written: {} };

function parseInputs(value: unknown, label: string): string[] {
  assert.ok(
    Array.isArray(value) && value.length > 0,
    `${label} needs the upstream files it is made from, or a reason under "written"`,
  );
  return value.map((path) => assertNonEmptyString(path, label));
}

export function parseGeneratedFiles(value: unknown, label: string): GeneratedFiles {
  const record = assertPlainObject(value, label, ["from", "written"]);
  assert.ok(record.from !== null && typeof record.from === "object", `${label}.from`);
  return {
    from: Object.fromEntries(
      Object.entries(record.from).map(([name, inputs]) => [name, parseInputs(inputs, name)]),
    ),
    written: parseTextByPath(record.written, `${label}.written`),
  };
}

export function isGeneratedFile({ from, written }: GeneratedFiles, name: string): boolean {
  return Object.hasOwn(from, name) || Object.hasOwn(written, name);
}

export function generatorInputs({ from }: GeneratedFiles): string[] {
  const inputs = Array.from(new Set(Object.values(from).flat()));
  inputs.sort();
  return inputs;
}

function isEndOf(path: string, end: string): boolean {
  return path === end || path.endsWith(`/${end}`);
}

/**
 * Whether `template` makes the file at `path`: it is `name.h.in` or `name.in.h` in a directory of
 * the same name, or Gnulib's `sys_name.in.h` for `sys/name.h`. One that only shares the base name
 * may belong to another directory's header.
 */
function isTemplateOf(template: string, path: string): boolean {
  const made = template.replace(/\.in$|\.in(?=\.[^./]+$)/, "");
  if (made === template) return false;
  const file = basename(made);
  return (
    isEndOf(made, path) ||
    (made !== file && isEndOf(path, made)) ||
    (file.includes("_") && isEndOf(path, file.replace("_", "/")))
  );
}

/** The template of a generated file when the source has exactly one. */
function templateOf(members: readonly string[], name: string): string[] {
  const path = name.replace(/^<[^>]+>\//, "").replace(/^(\.\.\/)+/, "");
  const found = members.filter((member) => isTemplateOf(member, path));
  return found.length === 1 ? found : [];
}

/**
 * Keep what `previous` says about the files a build wrote. A new one without an obvious template
 * gets an empty list, which reading the record back rejects until someone fills it in.
 */
export function updateGeneratedFiles(
  previous: GeneratedFiles,
  names: readonly string[],
  members: readonly string[],
): GeneratedFiles {
  const written = names.filter((name) => Object.hasOwn(previous.written, name));
  const made = names.filter((name) => !Object.hasOwn(previous.written, name));
  return {
    from: Object.fromEntries(
      made.map((name) => [name, previous.from[name] ?? templateOf(members, name)]),
    ),
    written: Object.fromEntries(written.map((name) => [name, previous.written[name] ?? ""])),
  };
}
