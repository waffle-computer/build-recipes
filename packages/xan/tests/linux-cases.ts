import type { LinuxCase } from "../../../tools/acceptance/linux-cases.ts"

const people = [
  "name,city,age,joined",
  'Ada,"London, UK",36,2024-02-29',
  'Grace,"New York",85,2023-12-31',
  '"Linus ""Lin""",Helsinki,55,2024-02-29',
  'Barbara,"Boston\nMA",28,2022-07-01',
  "Zoë,Paris,,2021-01-15",
  "",
].join("\n")

/** `people` after gzip. The browser tests read this file too, and they have no gzip that always gives the same bytes. */
const zipped = Uint8Array.fromBase64(
  "H4sIAAAAAAAAAzWMQQrCMBBF9zlFmfUMJKnVumw3ClZx40J3YxskVieQVMQzeQwvJhFcfXjv8YXvDns/vZAvDq/BixtUMzBCF2QIgsVhA1jO0Wo7I23JLtUqcu8Qdu5ZHEMcAesq65KMpdIo6Lw8UgF5AQDX7pa8jB6rX/Z/aTmeOTJCG9IURG0bQFvnwpJekDbqFD5v3HP0CTM2pA2ZSn0BKJtXNLMAAAA=",
)

const ages = "name,team\nAda,red\nGrace,blue\nKen,red\nAda,green\n"

const sales = [
  "day,shop,sold,price",
  "2024-01-01,north,10,2.5",
  "2024-01-02,south,7,3",
  "2024-01-03,north,-3,2.25",
  "2024-01-04,east,,4",
  "2024-01-05,south,21,0.1",
  "2024-01-06,north,10,1e3",
  "",
].join("\n")

const points = [
  "day,x,y",
  "2024-01-01,1,2.5",
  "2024-02-01,2,-4",
  "2024-03-01,3.5,8",
  "2024-06-01,7,16",
  "",
].join("\n")

const LARGE_ROWS = 40_000

/** The multiplier shares no factor with the row count, so every key occurs once and out of order. */
function largeTable() {
  const rows = Array.from({ length: LARGE_ROWS }, (_, row) => {
    const key = (row * 7919) % LARGE_ROWS
    return `${key},group${key % 7},"text ${key}, quoted",${(key % 1000) / 8}`
  })
  return `key,group,text,value\n${rows.join("\n")}\n`
}

const latin1 = Uint8Array.from("nom,ville\nRen\u00e9,Orl\u00e9ans\n", (char) => char.charCodeAt(0))
const utf16 = Uint8Array.from("\u00ff\u00fea\0,\0b\0\n\0", (char) => char.charCodeAt(0))
const binary = Uint8Array.from({ length: 512 }, (_, index) => (index * 31) % 256)

export const cases: readonly LinuxCase[] = [
  {
    name: "version, no command, unknown command and unknown option",
    run: [
      { argv: ["xan", "--version"] },
      { argv: ["xan"] },
      { argv: ["xan", "nothing"] },
      { argv: ["xan", "count", "--nothing"] },
      { argv: ["xan", "slice", "--help"] },
    ],
  },
  {
    name: "count and headers of files, stdin and several files",
    files: { "people.csv": people, "ages.csv": ages, "empty.csv": "", "only.csv": "a,b\n" },
    run: [
      { argv: ["xan", "count", "people.csv"] },
      { argv: ["xan", "count", "-n", "people.csv"] },
      { argv: ["xan", "count", "-H"], stdin: people },
      { argv: ["xan", "count", "empty.csv"] },
      { argv: ["xan", "count", "only.csv"] },
      { argv: ["xan", "headers", "people.csv"] },
      { argv: ["xan", "headers", "-j", "people.csv", "ages.csv"] },
      { argv: ["xan", "headers", "--csv", "people.csv", "ages.csv"] },
      { argv: ["xan", "h", "--color", "always", "ages.csv"] },
      { argv: ["xan", "headers", "empty.csv"] },
    ],
  },
  {
    name: "view and flatten in fixed widths",
    files: { "people.csv": people },
    run: [
      { argv: ["xan", "view", "people.csv"] },
      { argv: ["xan", "view", "--cols", "40", "people.csv"] },
      { argv: ["xan", "v", "--cols", "120", "--color", "always", "-l", "2", "people.csv"] },
      { argv: ["xan", "view", "-I", "-M", "people.csv"] },
      { argv: ["xan", "view", "--theme", "nothing", "people.csv"] },
      { argv: ["xan", "flatten", "--cols", "50", "people.csv"] },
    ],
  },
  {
    name: "select, search, filter and slice",
    files: { "people.csv": people },
    run: [
      { argv: ["xan", "select", "city,name", "people.csv"] },
      { argv: ["xan", "select", "!age", "people.csv"] },
      { argv: ["xan", "select", "-e", "name, age * 2 as double", "people.csv"] },
      { argv: ["xan", "select", "nothing", "people.csv"] },
      { argv: ["xan", "search", "-s", "city", "on", "people.csv"] },
      { argv: ["xan", "search", "-r", "^[A-G].*a$", "people.csv"] },
      { argv: ["xan", "search", "-v", "-e", "Ada", "people.csv"] },
      { argv: ["xan", "search", "-r", "(", "people.csv"] },
      { argv: ["xan", "filter", "age > 30", "people.csv"] },
      { argv: ["xan", "slice", "-s", "1", "-e", "3", "people.csv"] },
      { argv: ["xan", "slice", "-L", "2", "people.csv"] },
      { argv: ["xan", "slice", "-I", "0,3", "people.csv"] },
      { argv: ["xan", "slice", "-l", "1"], stdin: people },
    ],
  },
  {
    name: "sort, dedup and join",
    files: { "people.csv": people, "ages.csv": ages },
    run: [
      { argv: ["xan", "sort", "-s", "name", "people.csv"] },
      { argv: ["xan", "sort", "-N", "-R", "-s", "age", "people.csv"] },
      { argv: ["xan", "sort", "-u", "-s", "joined", "people.csv"] },
      { argv: ["xan", "sort", "--check", "-s", "name", "people.csv"] },
      { argv: ["xan", "dedup", "-s", "name", "ages.csv"] },
      { argv: ["xan", "dedup", "-l", "-s", "name", "ages.csv"] },
      { argv: ["xan", "join", "name", "people.csv", "name", "ages.csv"] },
      { argv: ["xan", "join", "--left", "name", "people.csv", "name", "ages.csv"] },
      { argv: ["xan", "join", "--full", "name", "people.csv", "name", "ages.csv"] },
    ],
  },
  {
    name: "aggregates, groups, frequencies and statistics",
    files: { "sales.csv": sales },
    run: [
      { argv: ["xan", "agg", "sum(sold), mean(price) as mean, count()", "sales.csv"] },
      { argv: ["xan", "agg", "sum(shop)", "sales.csv"] },
      { argv: ["xan", "agg", "sum(", "sales.csv"] },
      { argv: ["xan", "groupby", "shop", "sum(sold) as sold, max(price)", "sales.csv"] },
      { argv: ["xan", "groupby", "-S", "shop", "count()"], stdin: sales },
      { argv: ["xan", "frequency", "-s", "shop,sold", "sales.csv"] },
      { argv: ["xan", "freq", "-s", "shop", "-l", "1", "sales.csv"] },
      { argv: ["xan", "stats", "sales.csv"] },
      { argv: ["xan", "stats", "-A", "-s", "sold", "sales.csv"] },
      { argv: ["xan", "map", "year(day) as year, upper(shop) as big", "sales.csv"] },
    ],
  },
  {
    name: "plot and histogram in fixed sizes",
    files: { "sales.csv": sales, "points.csv": points },
    run: [
      { argv: ["xan", "plot", "--cols", "60", "--rows", "15", "x", "y", "points.csv"] },
      { argv: ["xan", "plot", "x", "sold", "points.csv"] },
      { argv: ["xan", "plot", "-LT", "--cols", "60", "--rows", "15", "day", "y", "points.csv"] },
      { argv: ["xan", "hist", "--cols", "50", "-l", "shop", "-v", "price", "sales.csv"] },
      { argv: ["xan", "freq", "-s", "shop", "-o", "shops.csv", "sales.csv"] },
      { argv: ["xan", "hist", "--color", "always", "--cols", "50", "shops.csv"] },
    ],
  },
  {
    name: "split into files, partition and format in place",
    files: { "in put/sales é.csv": sales, "rights.csv": { text: ages, mode: 0o600 } },
    run: [
      { argv: ["xan", "split", "-S", "2", "-O", "chunks", "in put/sales é.csv"] },
      { argv: ["xan", "split", "-c", "2", "-f", "part-{}.csv", "in put/sales é.csv"] },
      { argv: ["xan", "partition", "-O", "by shop", "shop", "in put/sales é.csv"] },
      { argv: ["xan", "fmt", "-t", ";", "--crlf", "-o", "out.csv", "in put/sales é.csv"] },
      { argv: ["xan", "fmt", "--quote-always", "rights.csv"] },
      { argv: ["xan", "fmt", "--tabs", "-i", "rights.csv"] },
      { argv: ["xan", "count", "-d", ";", "out.csv"] },
    ],
  },
  {
    name: "to and from other formats",
    files: {
      "people.csv": people,
      "sales.csv": sales,
      "rows.ndjson": '{"a":1,"b":{"c":"x"}}\n{"a":null,"d":[1,2]}\n',
      "table.md": "| a | b |\n| - | - |\n| 1 | two |\n",
      "bad.json": '{"a":',
    },
    run: [
      { argv: ["xan", "to", "json", "people.csv"] },
      { argv: ["xan", "to", "ndjson", "--nulls", "sales.csv"] },
      { argv: ["xan", "to", "md", "people.csv"] },
      { argv: ["xan", "to", "html", "people.csv"] },
      { argv: ["xan", "to", "npy", "-s", "price", "-o", "price.npy", "sales.csv"] },
      { argv: ["xan", "from", "price.npy"] },
      { argv: ["xan", "to", "nothing", "people.csv"] },
      { argv: ["xan", "from", "rows.ndjson"] },
      { argv: ["xan", "from", "table.md"] },
      { argv: ["xan", "from", "bad.json"] },
      { argv: ["xan", "from", "-f", "txt", "-c", "line"], stdin: "one\ntwo, three\n" },
      { argv: ["xan", "to", "xlsx", "-o", "sales.xlsx", "sales.csv"] },
      { argv: ["xan", "from", "sales.xlsx"] },
      // The spreadsheet holds the time it was written, so another table takes its place.
      { argv: ["xan", "range", "2", "-o", "sales.xlsx"] },
    ],
  },
  {
    name: "quotes, delimiters and broken rows",
    files: {
      "quotes.csv": 'a,b\n"x ""y"" z","1\n2"\n"open,2\n',
      "ragged.csv": "a,b\n1,2,3\n4\n",
      "escaped.csv": 'a,b\n"x \\"y\\"",2\n',
      "tabs.tsv": "a\tb\n1\t2,3\n",
      "crlf.csv": "a,b\r\n1,2\r\n",
    },
    run: [
      { argv: ["xan", "select", "b", "quotes.csv"] },
      { argv: ["xan", "select", "a", "ragged.csv"] },
      { argv: ["xan", "count", "-c", "ragged.csv"] },
      { argv: ["xan", "fixlengths", "ragged.csv"] },
      { argv: ["xan", "input", "--escape", "\\", "escaped.csv"] },
      { argv: ["xan", "input", "--no-quoting", "quotes.csv"] },
      { argv: ["xan", "select", "b", "tabs.tsv"] },
      { argv: ["xan", "select", "a", "crlf.csv"] },
      { argv: ["xan", "select", "-d", "ab", "a", "crlf.csv"] },
    ],
  },
  {
    name: "other encodings and binary input",
    files: {
      "bom.csv": "\u{feff}name,x\nZoë,1\n",
      "latin1.csv": latin1,
      "utf16.csv": utf16,
      "binary.csv": binary,
    },
    run: [
      { argv: ["xan", "select", "name", "bom.csv"] },
      { argv: ["xan", "select", "ville", "latin1.csv"] },
      { argv: ["xan", "view", "latin1.csv"] },
      { argv: ["xan", "to", "json", "latin1.csv"] },
      { argv: ["xan", "headers", "utf16.csv"] },
      { argv: ["xan", "count", "binary.csv"] },
      { argv: ["xan", "cat", "rows", "binary.csv"] },
    ],
  },
  {
    name: "gzip input by name and by option",
    files: {
      "people.csv.gz": zipped,
      people: zipped,
      "broken.csv.gz": zipped.subarray(0, 60),
    },
    run: [
      { argv: ["xan", "count", "people.csv.gz"] },
      { argv: ["xan", "select", "name", "people.csv.gz"] },
      { argv: ["xan", "input", "--gzip", "people"] },
      { argv: ["xan", "select", "name", "broken.csv.gz"] },
      { argv: ["xan", "slice", "-B", "20", "people.csv.gz"] },
    ],
  },
  {
    name: "dedup reads its on-disk index to keep the first row for each key",
    files: { "ages.csv": ages },
    run: [
      { argv: ["xan", "dedup", "-e", "-s", "name", "ages.csv"] },
      { argv: ["xan", "dedup", "-e", "-s", "name", "-o", "unique.csv", "ages.csv"] },
    ],
  },
  {
    name: `${LARGE_ROWS} rows`,
    files: { "large.csv": largeTable() },
    run: [
      { argv: ["xan", "count", "large.csv"] },
      { argv: ["xan", "sort", "-N", "-s", "key", "large.csv"] },
      { argv: ["xan", "sort", "-e", "-s", "text", "large.csv"] },
      { argv: ["xan", "groupby", "group", "sum(value), median(value)", "large.csv"] },
      { argv: ["xan", "dedup", "-s", "group", "large.csv"] },
      { argv: ["xan", "stats", "-s", "key,value", "large.csv"] },
      { argv: ["xan", "slice", "-L", "3", "large.csv"] },
    ],
  },
  {
    // Not `count -p` and the like, which print a message when there is only one processor.
    name: "as many threads as the computer has processors",
    files: { "large.csv": largeTable(), "sales.csv": sales },
    run: [
      { argv: ["xan", "sort", "-p", "-N", "-s", "key", "large.csv"] },
      { argv: ["xan", "map", "-p", "value * 2 as double", "large.csv"] },
      { argv: ["xan", "search", "-p", "-s", "text", "77", "large.csv"] },
      { argv: ["xan", "parallel", "count", "large.csv", "sales.csv"] },
    ],
  },
  {
    name: "seeded sample and shuffle",
    files: { "sales.csv": sales },
    run: [
      { argv: ["xan", "sample", "--seed", "7", "3", "sales.csv"] },
      { argv: ["xan", "shuffle", "--seed", "7", "sales.csv"] },
      { argv: ["xan", "range", "5"] },
    ],
  },
]
