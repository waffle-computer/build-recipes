import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import { RUNTIME_WORKER, runtimeWorkerUrl } from "../../../tools/family-runtime-helpers.ts"
import { packageRoot } from "../scripts/build-config.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const TEST_DIR = "/workspace/locale-sort-ls"
const LS_DIR = `${TEST_DIR}/ls-entries`
const SORT_EXECUTABLE = "/usr/bin/sort"
const LS_EXECUTABLE = "/usr/bin/ls"
const TEST_TIMEOUT_MS = 60_000
const EXIT_OK = 0

const LOCALE = {
  C: "C",
  C_UTF8: "C.UTF-8",
  POSIX: "POSIX",
  EN_US: "en_US.UTF-8",
  DE_DE: "de_DE.UTF-8",
  FR_FR: "fr_FR.UTF-8",
  ZH_CN: "zh_CN.UTF-8",
  JA_JP: "ja_JP.UTF-8",
  KO_KR: "ko_KR.UTF-8",
  SV_SE: "sv_SE.UTF-8",
  ES_ES: "es_ES.UTF-8",
  RU_RU: "ru_RU.UTF-8",
} as const

interface BinaryMarker {
  readonly label: string
  readonly bytes: Buffer
}

const STRUCTURAL_TAILORING_MARKERS: readonly BinaryMarker[] = [
  { label: "CollationTailoringV1 Han trie", bytes: Buffer.from("Han\xc3ist", "latin1") },
  { label: "CollationTailoringV1 compat attribute", bytes: Buffer.from("\x1ecompat", "latin1") },
  { label: "CollationTailoringV1 phonebk attribute", bytes: Buffer.from("\x1ephonebk", "latin1") },
  { label: "CollationTailoringV1 unihan attribute", bytes: Buffer.from("\x1eunihan", "latin1") },
  {
    label: "CollationReorderingV1 Cyrillic trie",
    bytes: Buffer.from("-Cyrl\x84hr\x85", "latin1"),
  },
  { label: "CollationMetadataV1 fr-CA entry", bytes: Buffer.from("-CA\x85", "latin1") },
  { label: "CollationTailoringV1 symbol", bytes: Buffer.from("CollationTailoringV1", "utf8") },
  { label: "CollationReorderingV1 symbol", bytes: Buffer.from("CollationReorderingV1", "utf8") },
]

const STRUCTURAL_DATETIME_MARKERS: readonly BinaryMarker[] = [
  { label: "Hijri calendar month data", bytes: Buffer.from("Muharram", "utf8") },
  { label: "Hebrew calendar month data", bytes: Buffer.from("Tishri", "utf8") },
  { label: "Persian calendar month data", bytes: Buffer.from("Farvardin", "utf8") },
  { label: "Ethiopian calendar month data", bytes: Buffer.from("Meskerem", "utf8") },
  { label: "Coptic calendar month data", bytes: Buffer.from("Tout", "utf8") },
  { label: "Indian calendar month data", bytes: Buffer.from("Chaitra", "utf8") },
  { label: "icu_calendar_data symbol", bytes: Buffer.from("icu_calendar_data", "utf8") },
  { label: "icu_datetime_data symbol", bytes: Buffer.from("icu_datetime_data", "utf8") },
]

const ENGLISH_MONTHS_SHUFFLED = [
  "DEC",
  "JAN",
  "MAR",
  "FEB",
  "NOV",
  "OCT",
  "SEP",
  "AUG",
  "JUL",
  "JUN",
  "MAY",
  "APR",
] as const

const ENGLISH_MONTHS_SORTED = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
] as const

const decoder = new TextDecoder()

interface ExecResult {
  readonly stdout: Uint8Array
  readonly text: string
}

async function runGuest(
  session: FamilyAcceptanceSession,
  executable: string,
  argv: readonly string[],
  input: Uint8Array | string,
  locale: string,
  cwd = TEST_DIR,
): Promise<ExecResult> {
  const stdin = session.filledPipe(input)
  try {
    const result = await session.exec({
      executable,
      argv: Array.from(argv),
      cwd,
      env: { PATH: "/usr/bin:/bin", LC_ALL: locale, LANG: locale, TZ: "UTC" },
      fds: [
        { child: 0, parent: stdin },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
    assert.equal(result.exit.kind, "exited")
    assert.equal(result.exit.code, EXIT_OK, decoder.decode(result.stderr))
    assert.equal(decoder.decode(result.stderr), "")
    return { stdout: result.stdout, text: decoder.decode(result.stdout) }
  } finally {
    session.descriptors.close(stdin)
  }
}

async function runSortLines(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  lines: readonly string[],
  locale: string,
): Promise<string[]> {
  const input = `${lines.join("\n")}\n`
  const { text } = await runGuest(session, SORT_EXECUTABLE, ["sort"].concat(args), input, locale)
  assert.ok(text.endsWith("\n"), `Expected trailing newline from sort: ${JSON.stringify(text)}`)
  return text.slice(0, -1).split("\n")
}

async function verifyByteOrderLocales(session: FamilyAcceptanceSession): Promise<void> {
  const asciiInput = ["a", "B", "-b", "_a", "01", "0_1"]
  const expectedAscii = ["-b", "01", "0_1", "B", "_a", "a"]
  const invalidUtf8Input = new Uint8Array([0xff, 0x0a, 0x80, 0x0a, 0x61, 0x0a, 0xfe, 0x0a])
  const expectedInvalidUtf8 = new Uint8Array([0x61, 0x0a, 0x80, 0x0a, 0xfe, 0x0a, 0xff, 0x0a])

  for (const locale of [LOCALE.C, LOCALE.C_UTF8, LOCALE.POSIX]) {
    const actual = await runSortLines(session, [], asciiInput, locale)
    assert.deepEqual(actual, expectedAscii, `byte order under ${locale}`)

    const raw = await runGuest(session, SORT_EXECUTABLE, ["sort"], invalidUtf8Input, locale)
    assert.deepEqual(
      Array.from(raw.stdout),
      Array.from(expectedInvalidUtf8),
      `invalid UTF-8 byte order under ${locale}`,
    )
  }
}

async function verifyRootUcaCollation(session: FamilyAcceptanceSession): Promise<void> {
  const shiftedInput = ["b", "-b", "a", "_a", "ab", "a-b", "01", "0_1", "0-1"]
  const expectedShifted = ["0_1", "0-1", "01", "_a", "a", "a-b", "ab", "-b", "b"]
  const uniqueInput = ["ab", "a-b", "01", "0_1", "0-1", "a", "_a", "a"]
  const expectedUnique = ["0_1", "0-1", "01", "_a", "a", "a-b", "ab"]
  const canonicalUniqueInput = ["ab", "a-b", "01", "0_1", "0-1", "a", "_a", "e\u0301", "\u00e9"]
  const expectedCanonicalUnique = ["0_1", "0-1", "01", "_a", "a", "a-b", "ab", "e\u0301"]

  for (const locale of [LOCALE.EN_US, LOCALE.DE_DE, LOCALE.FR_FR]) {
    assert.deepEqual(
      await runSortLines(session, [], shiftedInput, locale),
      expectedShifted,
      `UCA shifted punctuation under ${locale}`,
    )
    assert.deepEqual(
      await runSortLines(session, ["-u"], uniqueInput, locale),
      expectedUnique,
      `sort -u preserves quaternary punctuation distinctions under ${locale}`,
    )
    assert.deepEqual(
      await runSortLines(session, ["-u", "-k1,1"], canonicalUniqueInput, locale),
      expectedCanonicalUnique,
      `sort -u -k1,1 preserves quaternary distinctions and collapses canonical equivalents under ${locale}`,
    )
  }

  // Canonical equivalence preserves input order under -s -k1,1 (no byte tie-breaker).
  assert.deepEqual(
    await runSortLines(
      session,
      ["-s", "-k1,1"],
      ["\u00e9 2", "e\u0301 1", "a 2", "a 1"],
      LOCALE.EN_US,
    ),
    ["a 2", "a 1", "\u00e9 2", "e\u0301 1"],
    "sort -s -k1,1 preserves canonical and equal-key input order",
  )
  assert.deepEqual(
    await runSortLines(session, ["-k1,1"], ["b 1", "-b 2", "a 3"], LOCALE.EN_US),
    ["a 3", "-b 2", "b 1"],
    "sort -k1,1 applies UCA shifted punctuation on key 1",
  )
  assert.deepEqual(
    await runSortLines(session, ["-f"], ["b", "A", "a", "B"], LOCALE.EN_US),
    ["A", "a", "B", "b"],
    "sort -f case folding",
  )
  assert.deepEqual(
    await runSortLines(session, ["-d"], ["a-c", "ab", "a_b"], LOCALE.EN_US),
    ["a_b", "ab", "a-c"],
    "sort -d dictionary order",
  )
  assert.deepEqual(
    await runSortLines(session, ["-i"], ["b", "\x07a", "c"], LOCALE.EN_US),
    ["\x07a", "b", "c"],
    "sort -i ignore nonprinting",
  )
}

async function verifyMonthsAndNumeric(session: FamilyAcceptanceSession): Promise<void> {
  for (const locale of [LOCALE.C, LOCALE.C_UTF8, LOCALE.EN_US]) {
    assert.deepEqual(
      await runSortLines(session, ["-M"], ENGLISH_MONTHS_SHUFFLED, locale),
      Array.from(ENGLISH_MONTHS_SORTED),
      `sort -M English months under ${locale}`,
    )
  }

  assert.deepEqual(
    await runSortLines(session, ["-n"], ["10", "2", "1.5", "1.25", "-3"], LOCALE.EN_US),
    ["-3", "1.25", "1.5", "2", "10"],
    "sort -n under en_US.UTF-8",
  )
  assert.deepEqual(
    await runSortLines(session, ["-h"], ["1M", "2K", "512", "1.5K"], LOCALE.EN_US),
    ["512", "1.5K", "2K", "1M"],
    "sort -h under en_US.UTF-8",
  )
  assert.deepEqual(
    await runSortLines(session, ["-g"], ["1e2", "20", "1.5e1", "1.25e1"], LOCALE.EN_US),
    ["1.25e1", "1.5e1", "20", "1e2"],
    "sort -g under en_US.UTF-8",
  )
  // icu_decimal remains intact for all CLDR locales: German comma decimals parse numerically.
  assert.deepEqual(
    await runSortLines(session, ["-n"], ["10", "2", "1,5", "1,25"], LOCALE.DE_DE),
    ["1,25", "1,5", "2", "10"],
    "sort -n comma decimal under de_DE.UTF-8",
  )
  assert.deepEqual(
    await runSortLines(session, ["-g"], ["20", "1,5e1", "1,25e1"], LOCALE.DE_DE),
    ["1,25e1", "1,5e1", "20"],
    "sort -g comma decimal under de_DE.UTF-8",
  )
}

async function verifyTailoredLocaleFallbacks(session: FamilyAcceptanceSession): Promise<void> {
  // Hangul Jamo data remains intact, so Korean syllables sort cleanly without CJK Han tailorings.
  assert.deepEqual(
    await runSortLines(session, [], ["\ub2e4", "\uac00", "\ub098"], LOCALE.KO_KR),
    ["\uac00", "\ub098", "\ub2e4"],
    "ko_KR.UTF-8 Hangul Jamo ordering",
  )
  for (const locale of [LOCALE.ZH_CN, LOCALE.JA_JP, LOCALE.SV_SE, LOCALE.ES_ES, LOCALE.RU_RU]) {
    const actual = await runSortLines(session, [], ["b", "a", "-b"], locale)
    assert.deepEqual(actual, ["a", "-b", "b"], `non-panic UCA root fallback under ${locale}`)
  }
}

async function verifyLsLocaleAndLongFormat(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(LS_DIR)
  const names = ["B", "a", "-b", "_a", "01", "0_1"]
  for (const file of names) {
    await session.filesystem.writeFile(`${LS_DIR}/${file}`, `${file}\n`)
  }

  const expectedByteOrder = ["-b", "01", "0_1", "B", "_a", "a"]
  for (const locale of [LOCALE.C, LOCALE.C_UTF8]) {
    const { text } = await runGuest(session, LS_EXECUTABLE, ["ls", "-1"], "", locale, LS_DIR)
    assert.deepEqual(text.trimEnd().split("\n"), expectedByteOrder, `ls -1 under ${locale}`)
  }

  const ucaResult = await runGuest(session, LS_EXECUTABLE, ["ls", "-1"], "", LOCALE.EN_US, LS_DIR)
  assert.deepEqual(
    ucaResult.text.trimEnd().split("\n"),
    ["0_1", "01", "_a", "a", "-b", "B"],
    "ls -1 UCA root order under en_US.UTF-8",
  )

  const longLinePattern = /^-rw-r--r-- 1 \S+ \S+ \d+ [A-Z][a-z]{2} [ \d]\d \d\d:\d\d \S+$/
  for (const locale of [LOCALE.C, LOCALE.C_UTF8, LOCALE.EN_US]) {
    const { text } = await runGuest(session, LS_EXECUTABLE, ["ls", "-l"], "", locale, LS_DIR)
    const lines = text.trimEnd().split("\n")
    assert.ok(lines[0]?.startsWith("total "), `ls -l header under ${locale}: ${text}`)
    const entries = lines.slice(1)
    assert.equal(entries.length, names.length, `ls -l entry count under ${locale}`)
    for (const line of entries) {
      assert.match(line, longLinePattern, `ls -l timestamp format under ${locale}: ${line}`)
    }
  }
}

test("staged sort.wasm and ls.wasm structurally omit tailoring and calendar data", () => {
  const sortBytes = readFileSync(resolve(packageRoot, "dist/sort.wasm"))
  for (const marker of STRUCTURAL_TAILORING_MARKERS.concat(STRUCTURAL_DATETIME_MARKERS)) {
    assert.equal(sortBytes.includes(marker.bytes), false, `sort.wasm contains ${marker.label}`)
  }

  const lsBytes = readFileSync(resolve(packageRoot, "dist/ls.wasm"))
  for (const marker of STRUCTURAL_TAILORING_MARKERS) {
    assert.equal(lsBytes.includes(marker.bytes), false, `ls.wasm contains ${marker.label}`)
  }
})

test(
  "sort and ls preserve byte order, root UCA collation, decimal locales, and English sort -M",
  async () => {
    const coreutils = loadCoreutilsPrograms({ only: ["sort", "ls"] })
    const runtime = createRuntime({
      workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
      filesystem: { storage: "memory" },
      programs: { onDemand: [coreutils.pick("sort"), coreutils.pick("ls")] },
    })
    try {
      await runtime.programs.ready
      await withProgramAcceptance(
        {
          runtime,
          workerUrl: runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1),
          packages: [],
        },
        async (session) => {
          await session.filesystem.mkdirp(TEST_DIR)
          await verifyByteOrderLocales(session)
          await verifyRootUcaCollation(session)
          await verifyMonthsAndNumeric(session)
          await verifyTailoredLocaleFallbacks(session)
          await verifyLsLocaleAndLongFormat(session)
        },
      )
    } finally {
      await runtime.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)
