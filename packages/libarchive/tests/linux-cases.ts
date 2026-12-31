import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import archives from "./archives.json" with { type: "json" }

const archive = (name: keyof typeof archives) => Uint8Array.fromBase64(archives[name])
const tar = (...args: string[]): LinuxCommand => ({ argv: ["bsdtar", ...args] })
const unzip = (...args: string[]): LinuxCommand => ({ argv: ["unzip", ...args] })
const pipe = (name: keyof typeof archives, ...args: string[]): LinuxCommand => ({
  ...tar(...args),
  stdin: archive(name),
})
const owner = ["--uid=1000", "--gid=1000", "--numeric-owner"]
const destination = { "out/marker": "" }
const item = "src/nested/odd name"
const binary = Uint8Array.from({ length: 131072 }, (_, i) => i % 251)
const payload = {
  [item]: { text: binary, mode: 0o750 },
  "src/skip.tmp": "excluded",
  ...destination,
}
const codecs = [
  ["gzip", "-z", "gz"],
  ["bzip", "-j", "bz2"],
  ["xz", "-J", "xz"],
  ["zstd", "--zstd", "zst"],
] as const

function codecCases([key, flag, ext]: (typeof codecs)[number]): LinuxCase[] {
  const options = key === "gzip" ? ["--options=gzip:!timestamp"] : []
  const create = (file: string, filter: string) =>
    tar(
      "-cf",
      file,
      filter,
      "--format=ustar",
      ...owner.concat(options),
      "--exclude=*.tmp",
      "-C",
      "src",
      "nested/odd name",
      "skip.tmp",
    )
  const suffix = `copy.tar.${ext}`
  return [
    {
      name: `${key} by switch and suffix, identical archive bytes, paths and permissions`,
      files: payload,
      run: [
        create("data", flag),
        tar("-tf", "data"),
        tar("-xf", "data", "-C", "out", "--strip-components=1"),
        create(suffix, "-a"),
        tar("-tf", suffix),
        tar("-xOf", suffix, "nested/odd name"),
      ],
    },
    {
      name: `${key} from Linux on a pipe`,
      files: destination,
      run: [
        pipe(key, "-tf", "-"),
        pipe(key, flag, "-xf", "-", "-C", "out"),
        pipe(key, "-xOf", "-", "alpha.txt"),
      ],
    },
  ]
}

const corrupt = archive("gzip")
corrupt[24] = corrupt[24]! ^ 255
const longName = "n".repeat(155)
// Match by member contents so the terminal's filename escaping cannot obscure a skipped byte.
const patterns = ["*.txt", "x?.txt"]
const locale = { LC_ALL: "C.UTF-8" }
const patternCases: LinuxCase[] = ["--include", "--exclude"].map((option) => ({
  name: `${option} matches x\\377.txt in the default UTF-8 locale`,
  files: { "members.tgz": archive("patternTar") },
  run: patterns.map((pattern) => ({ ...tar("-xOf", "members.tgz", option, pattern), env: locale })),
}))
patternCases.push({
  name: "unzip matches byte names with * in UTF-8 and both wildcards in C",
  files: { "members.zip": archive("patternZip") },
  run: patterns
    .map((pattern) => unzip("-p", "members.zip", pattern))
    .concat({ ...unzip("-p", "members.zip", "*.txt"), env: locale }),
})

const fileCases: LinuxCase[] = [
  {
    name: "old keys, verbose list, selection, cwd, multiple directories and pipes",
    files: {
      "fixture.tar": archive("plain"),
      "fixture.tar.gz": archive("gzip"),
      "source/item": "x",
      ...destination,
    },
    run: [
      tar("-tf", "fixture.tar"),
      tar("tf", "fixture.tar"),
      tar("-tvf", "fixture.tar"),
      tar("-tf", "fixture.tar.gz"),
      tar("-ztf", "fixture.tar.gz"),
      tar("-tf", "fixture.tar", "alpha.txt"),
      pipe("plain", "-tf", "-"),
      pipe("gzip", "-ztf", "-"),
      tar("-C", "source", "-tf", "fixture.tar"),
      tar("-xOf", "fixture.tar", "alpha.txt"),
      tar("-xf", "fixture.tar", "-C", "out", "--exclude=tree"),
      {
        ...tar("-cf", "copy.tar", ...owner, "-C", "source", "item", "-C", "../out", "alpha.txt"),
        env: { PWD: "/wrong" },
      },
      tar("tf", "copy.tar"),
    ],
  },
  {
    name: "padded zstd output from bsdtar -b 1 to a pipe",
    run: [pipe("paddedZstd", "-tf", "-")],
  },
  {
    name: "invalid archive, missing archive and member, damaged gzip",
    files: {
      "invalid.tar": "this is not a tar archive\n",
      "bad.gz": corrupt,
      "ok.gz": archive("gzip"),
    },
    run: [
      tar("-tf", "missing.tar"),
      tar("-tf", "invalid.tar"),
      tar("-tf", "bad.gz"),
      tar("-xf", "ok.gz", "missing"),
    ],
  },
  {
    name: "deferred directory modes, hard links, symbolic links, implicit parents and special bits",
    files: destination,
    run: [
      pipe("meta", "-xpf", "-", "-C", "out"),
      pipe("meta", "-xof", "-", "--no-same-owner"),
      tar("-cf", "links.tar", ...owner, "program", "copy", "symlink", "dangling"),
      tar("-tf", "links.tar"),
    ],
  },
  {
    name: "a GNU sparse archive with data at both ends of a hole",
    run: [
      pipe("sparse", "-xSf", "-"),
      tar("-cf", "repacked.tar", "--format=ustar", ...owner, "holes"),
      tar("-xOf", "repacked.tar", "holes"),
    ],
  },
  {
    name: "long paths, spaces, tabs, newlines and an existing destination",
    files: { [longName]: "long", "two words": "text", "a\tb\nc": "lines", "out/two words": "keep" },
    run: [
      tar("-cf", "long.tar", ...owner, longName, "two words", "a\tb\nc"),
      tar("-tf", "long.tar"),
      tar("-xkf", "long.tar", "-C", "out"),
    ],
  },
  {
    name: "byte names and modes survive a second archive",
    files: destination,
    run: [
      pipe("rawNames", "-xpf", "-"),
      tar(
        "-cf",
        "names.tar",
        ...owner,
        "--format=ustar",
        "--mtime=@1700000000",
        "--exclude=names.tar",
        "--exclude=out",
        ".",
      ),
      tar("-xpf", "names.tar", "-C", "out"),
    ],
  },
  {
    name: "list parent paths and extract a leading slash without the parent member",
    files: { outside: "untouched", ...destination },
    run: [
      pipe("paths", "-tf", "-"),
      pipe("paths", "-xf", "-", "-C", "out", "--exclude=../outside"),
    ],
  },
  {
    name: "FIFO and device entries",
    run: [pipe("node", "-xf", "-")],
  },
  {
    name: "ZIP64 listing, test, selective extraction, binary stdout and no overwrite",
    files: { "data.zip": archive("zip64"), "out/alpha.txt": "keep" },
    run: [
      unzip("-Z1", "data.zip"),
      unzip("-l", "data.zip"),
      unzip("-t", "data.zip"),
      unzip("-p", "data.zip", "tree/sub/binary"),
      unzip("-n", "data.zip", "-d", "out"),
      unzip("-oq", "data.zip", "alpha.txt", "-d", "single"),
      tar("-tf", "data.zip"),
    ],
  },
  {
    name: "zip refuses parent paths and absolute names",
    files: { outside: "untouched", "names.zip": archive("zipPaths"), ...destination },
    run: [unzip("-o", "names.zip", "-d", "out")],
  },
  {
    name: "bad zip diagnostics and missing file",
    files: { "bad.zip": "damaged archive" },
    run: [unzip("-t", "bad.zip"), unzip("-l", "absent.zip")],
  },
  {
    name: "write ZIP64 from Linux ustar, then stream one member",
    files: { "source.tar": archive("plain") },
    run: [
      tar("-cf", "created.zip", "--format=zip", "--options=zip:zip64", "@source.tar"),
      unzip("-t", "created.zip"),
      unzip("-p", "created.zip", "alpha.txt"),
    ],
  },
]
export const cases: readonly LinuxCase[] = codecs
  .flatMap(codecCases)
  .concat(fileCases, patternCases)
