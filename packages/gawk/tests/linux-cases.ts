import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { awkCases, unsupportedCases } from "../../awk/tests/awk-cases.ts"

const gawk = FAMILY.GAWK
const utf8 = { LC_ALL: "C.UTF-8" }
const existing = awkCases.map<LinuxCase>(({ name, args, files, stdin }) => ({
  name,
  files,
  run: [{ argv: [gawk, ...args], stdin, env: { ...utf8, AWK_FIXTURE: "from-environment" } }],
}))

const features: LinuxCase[] = [
  {
    name: "gensub selects one occurrence and keeps the original string",
    run: [
      {
        argv: [gawk, String.raw`{print gensub(/([a-z]+)=([0-9]+)/, "\\2:\\1", 2), $0}`],
        stdin: "apples=12 pears=4 plums=7\n",
      },
    ],
  },
  {
    name: "descending totals from a large file reached through a symlink",
    files: {
      "prices 旧": { text: "pear 8\napple 5\npear 2\n".repeat(50_000), mode: 0o440 },
      input: { link: "prices 旧" },
    },
    run: [
      {
        argv: [
          gawk,
          '{cost[$1]+=$2} END {PROCINFO["sorted_in"]="@val_num_desc"; for(k in cost) print k,cost[k]}',
          "input",
        ],
      },
    ],
  },
  {
    name: "FPAT picks quoted values and decimal amounts",
    run: [
      {
        argv: [
          gawk,
          'BEGIN {FPAT="[^,]+|\\"[^\\"]*\\""} {printf "%d %s %.3f\\n", NF, $1, $2*1.25}',
        ],
        stdin: '"north, west",1.25\neast,2\n',
      },
    ],
  },
  {
    name: "CSV handles CRLF, embedded newlines and doubled quotes",
    run: [{ argv: [gawk, "--csv", "{print NR,NF,$2}"], stdin: 'a,"x""y"\r\nb,"two\nlines"\r\n' }],
  },
  {
    name: "hexadecimal floats and out-of-range integer conversions",
    run: [{ argv: [gawk, 'BEGIN {printf "%a %.3F %A %x %o\\n", 8.0, 1.25, 11.5, 1e20, 1e20}'] }],
  },
  {
    name: "UTC leap day with strftime and mktime",
    run: [
      {
        argv: [
          gawk,
          'BEGIN {print strftime("%Y-%m-%d %H:%M:%S",mktime("2024 02 29 12 34 56",1),1)}',
        ],
      },
    ],
  },
  {
    name: "UTF-8 captures count characters in a script with an odd name",
    files: {
      "é script.awk": "{match($0, /界./, a); print label, a[0], RSTART, RLENGTH, length($0)}\n",
    },
    run: [{ argv: [gawk, "-v", "label=出", "-f", "é script.awk"], env: utf8, stdin: "hé世界🌍\n" }],
  },
  {
    name: "NUL records and non-UTF-8 bytes",
    run: [
      {
        argv: [gawk, "-b", 'BEGIN {RS=ORS="\\0"} {print length($0), $0}'],
        stdin: Uint8Array.of(97, 255, 0, 98, 0, 99),
      },
    ],
  },
  {
    name: "relative script and output ignore a forged PWD",
    files: { "script.awk": '{print $0, ENVIRON["PWD"] > "out"}\n', data: "value\n" },
    run: [{ argv: [gawk, "-f", "script.awk", "data"], env: { PWD: "/absent" } }],
  },
  {
    name: "unreadable input reports the error and leaves the file alone",
    files: { locked: { text: "private\n", mode: 0 } },
    run: [{ argv: [gawk, "1", "locked"] }],
  },
  {
    name: "inplace requires the disabled extension",
    files: { data: "one\ntwo\n" },
    run: [{ argv: [gawk, "-i", "inplace", "{print toupper($0)}", "data"] }],
  },
]

export const standalone = existing.concat(features)

const pipes: LinuxCase[] = [
  {
    name: "getline reaches EOF, close returns the status and reopening runs the command again",
    run: [
      {
        argv: [
          gawk,
          String.raw`BEGIN {c="printf 'one\\ntwo\\n'; exit 7"; for(i=1;i<=2;i++) {while ((r=(c | getline x))>0) print x; print r,close(c)}}`,
        ],
      },
    ],
  },
  {
    name: "output pipe writes to a file and returns the command status",
    run: [
      {
        argv: [
          gawk,
          `BEGIN {c="read word; echo got-$word > result; exit 4"; print "hello" | c; print close(c)}`,
        ],
      },
    ],
  },
  {
    name: "coprocess replies before EOF, reads to EOF and exits",
    run: [
      {
        argv: [
          gawk,
          `BEGIN {c="while read x; do echo got-$x; done; exit 3"; print "first" |& c; c |& getline x; print x; print "last" |& c; close(c,"to"); while ((c |& getline x)>0) print x; print close(c)}`,
        ],
      },
    ],
  },
  {
    name: "system flushes stdout and reports nonzero exit",
    run: [
      { argv: [gawk, 'BEGIN {print "before"; s=system("echo child; exit 6"); print "after",s}'] },
    ],
  },
]

export const cases = standalone.concat(
  pipes,
  unsupportedCases.map<LinuxCase>(({ name, program }) => ({
    name,
    run: [{ argv: [gawk, program] }],
  })),
)
