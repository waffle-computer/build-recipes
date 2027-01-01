export const FixtureName = {
  CLEAN: "clean-fixture",
  SMUDGE: "smudge-fixture",
  MASK: "mask-fixture",
  SHELL: "upload-pack-fixture",
  TRUE: "true",
  HOOK: "hook-fixture",
  MARKER: "marker-fixture",
  TEXTCONV: "textconv-fixture",
  PAGER: "pager-fixture",
  CWD_SUCCESSOR: "cwd-successor",
  NOEXEC: "noexec-tool",
} as const;

export type FixtureId = (typeof FixtureName)[keyof typeof FixtureName];
