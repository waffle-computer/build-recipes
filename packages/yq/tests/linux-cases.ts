import {
  CASE_FOLDER,
  type LinuxCase,
  type LinuxCommand,
} from "../../../tools/acceptance/linux-cases.ts"

const yq = (...args: readonly string[]): LinuxCommand => ({ argv: ["yq", ...args] })
const yqOf = (stdin: string | Uint8Array, ...args: readonly string[]): LinuxCommand => ({
  ...yq(...args),
  stdin,
})
const yqIn = (env: Readonly<Record<string, string>>, ...args: readonly string[]): LinuxCommand => ({
  ...yq(...args),
  env,
})

/** Only a shell can start yq with a closed descriptor. */
const bash = (script: string): LinuxCommand => ({ argv: ["bash", "-c", script] })

/** Without it yq warns when it follows a merge, and its warnings have the time in them. */
const MERGE = "--yaml-fix-merge-anchor-to-spec"

/** Comments in every place, an anchor with its alias and merge, every style of text, and empty lines. */
const config = `# The deployment

# About the name
name: web # after the value
image: &image
  repository: example/web
  tag: "1.10"   # quoted, or it is a number

environments:
  # Before an entry
  - name: test
    replicas: 1
    image: *image
  - name: production
    replicas: 3
    image:
      <<: *image
      tag: '1.9'
script: |
  set -e
  echo "one: two"
folded: >-
  a long line
  in two parts
empty:
none: ~
flow: {a: [1, 2.50, 0x1F], b: "caf\\u00e9"}
date: 2026-01-02
# The end
`
const people = `- {name: Zoë, age: 41, city: Köln}
- {name: Bo, age: 7, city: "New York"}
- {name: Ana, age: 41, city: Lima}
`
const documents = `# first
kind: Service
metadata: {name: front}
---
kind: Deployment
metadata: {name: back}
---
kind: Service
metadata: {name: third}
`
const nested = `owner:
  name: Tom
  tags: [a, b]
  address: {city: Oslo, zip: "0150"}
port: 8080
debug: true
ratio: 1.5
`

const reading: readonly LinuxCase[] = [
  {
    name: "paths, filters and their results",
    files: { "config.yaml": config, "people.yaml": people },
    run: [
      yq(".name", "config.yaml"),
      yq(MERGE, ".environments[1].image.repository", "config.yaml"),
      yq(".environments[] | select(.replicas > 1) | .name", "config.yaml"),
      yq("[.[] | select(.age == 41) | .name] | sort", "people.yaml"),
      yq("sort_by(.age, .name) | .[].name", "people.yaml"),
      yq('group_by(.age) | map({"age": .[0].age, "count": length})', "people.yaml"),
      yq(".missing", "config.yaml"),
      yq('.. | select(tag == "!!int")', "config.yaml"),
      yq("keys", "config.yaml"),
      yq(".environments | length", "config.yaml"),
      yq('.[] | .name + " (" + (.age | tostring) + ")"', "people.yaml"),
      yq('.[] | "\\(.name) from \\(.city | upcase)"', "people.yaml"),
      yq(".[] as $p ireduce ({}; .[$p.name] = $p.age)", "people.yaml"),
      yq('.name | (test("^w"), sub("w", "W"))', "config.yaml"),
      yq(".date | from_yaml | tag", "config.yaml"),
    ],
  },
  {
    name: "comments, anchors, styles and order stay",
    files: { "config.yaml": config },
    run: [
      yq(".", "config.yaml"),
      yq('.environments[0].replicas = 2 | .name = "api"', "config.yaml"),
      yq(MERGE, "explode(.)", "config.yaml"),
      yq(MERGE, ".environments[1].image | explode(.)", "config.yaml"),
      yq("del(.environments[0], .empty)", "config.yaml"),
      yq('... comments=""', "config.yaml"),
      yq('.name line_comment = "new" | .image head_comment = "above"', "config.yaml"),
      yq(".image | anchor", "config.yaml"),
      yq(".environments[0].image | alias", "config.yaml"),
      yq("sort_keys(.)", "config.yaml"),
      yq("-P", ".flow", "config.yaml"),
      yq("-I", "4", "config.yaml"),
      yq("-c", "config.yaml"),
      yq("-C", ".flow", "config.yaml"),
      yq(".script | line", "config.yaml"),
    ],
  },
  {
    name: "several documents and several files",
    files: {
      "all.yaml": documents,
      "one.yaml": "a: 1\nkeep: {x: 1}\nlist: [1]\n",
      "two.yaml": "a: 2\nkeep: {y: 2}\nlist: [2]\n",
    },
    run: [
      yq(".metadata.name", "all.yaml"),
      yq("-N", ".metadata.name", "all.yaml"),
      yq("select(document_index == 1)", "all.yaml"),
      yq('select(.kind == "Service")', "all.yaml"),
      yq(".a", "one.yaml", "two.yaml"),
      yq('filename + " " + (file_index | tostring)', "one.yaml", "two.yaml"),
      yq("ea", "select(fi == 0) * select(fi == 1)", "one.yaml", "two.yaml"),
      yq("ea", "select(fi == 0) *+ select(fi == 1)", "one.yaml", "two.yaml"),
      yq("ea", ". as $item ireduce ({}; . * $item)", "one.yaml", "two.yaml"),
      yq("ea", "[.metadata.name]", "all.yaml"),
      yq("eval-all", "[.]", "one.yaml", "two.yaml"),
      yq('. * load("two.yaml")', "one.yaml"),
      yq("-0", ".a", "one.yaml", "two.yaml"),
      yq(".[] | split_doc", "one.yaml"),
    ],
  },
]

const formats: readonly LinuxCase[] = [
  {
    name: "each output format",
    files: { "in.yaml": nested, "people.yaml": people },
    run: [
      yq("-o", "json", "in.yaml"),
      yq("-o", "json", "-I", "0", "in.yaml"),
      yq("-o", "xml", "in.yaml"),
      yq("-o", "props", "in.yaml"),
      yq("-o", "props", "--properties-separator", ":", "in.yaml"),
      yq("-o", "csv", "people.yaml"),
      yq("-o", "tsv", "people.yaml"),
      yq("-o", "csv", "--csv-separator", ";", "[.[] | [.name, .age]]", "people.yaml"),
      yq("-o", "toml", "in.yaml"),
      yq("-o", "ini", '.owner | pick(["name"])', "in.yaml"),
      yq("-o", "shell", "in.yaml"),
      yq("-o", "lua", "in.yaml"),
      yq("-o", "hcl", "in.yaml"),
      yq("-o", "kyaml", "in.yaml"),
      yq("-o", "base64", ".owner.name", "in.yaml"),
      yq("-o", "uri", '.owner.name + " & co"', "in.yaml"),
      yq(".owner | (@json, @yaml, @xml, @props)", "in.yaml"),
      yq(".owner | ((.tags | (@csv, @tsv)), (.name | (@sh, @base64)))", "in.yaml"),
    ],
  },
  {
    name: "each input format",
    files: {
      "a.json":
        '{"b": [1, 2.0, 1e3, "\\u00e9\\ud83e\\uddc7"], "a": {"deep": null}, "big": 12345678901234567890}\n',
      "a.xml":
        '<?xml version="1.0"?>\n<!-- top -->\n<pets><cat id="1">Tom</cat><cat id="2">Meg &amp; Mo</cat><dog/></pets>\n',
      "a.properties": "# About\nserver.port = 8080\nserver.names.0 = one\nserver.names.1 = two\n",
      "a.csv": 'name,age,note\nAna,41,"a, b"\nBo,7,\n',
      "a.tsv": "name\tage\nAna\t41\n",
      "a.toml":
        '# About\ntitle = "T"\n[owner]\nborn = 1979-05-27T07:32:00-08:00\n[[item]]\nn = 1\n[[item]]\nn = 2\n',
      "a.ini": "[core]\neditor = vi\n[user]\nname = Ana\n",
      "a.lua": 'return { ["a"] = 1; b = { "x", "y" }; }\n',
      "a.hcl": 'service "web" {\n  port = 80\n  hosts = ["a", "b"]\n}\n',
      "a.unknown": "a: 1\n",
    },
    run: [
      ...["json", "xml", "properties", "csv", "tsv", "toml", "ini", "lua", "hcl"].map((format) =>
        yq("-o", "yaml", `a.${format}`),
      ),
      yq("a.json"),
      yq("a.toml"),
      yq("a.unknown"),
      yq("-p", "xml", "-o", "json", "a.xml"),
      yqOf("aGVsbG8=\n", "-p", "base64", "-o", "yaml"),
      yqOf("a%20b%26c", "-p", "uri", "-o", "yaml"),
    ],
  },
]

const writing: readonly LinuxCase[] = [
  {
    name: "-i keeps the rights of a file",
    files: Object.fromEntries(
      [0o644, 0o600, 0o755, 0o640, 0o666].map((mode) => [
        `${mode.toString(8)}.yaml`,
        { text: "# Keep\na: 1 # one\n", mode },
      ]),
    ),
    run: ["644", "600", "755", "640", "666"].map((name) => yq("-i", ".a = 2", `${name}.yaml`)),
  },
  {
    name: "-i refuses a file that nobody may write",
    files: { "444.yaml": { text: "a: 1\n", mode: 0o444 } },
    run: [yq("-i", ".a = 2", "444.yaml"), yq(".a", "444.yaml")],
  },
  {
    name: "-i with links, folders and several files",
    files: {
      "data/real.yaml": { text: "a: 1\n", mode: 0o640 },
      link: { link: "data/real.yaml" },
      "folder-link": { link: "data" },
      "one.yaml": "n: 1\n",
      "two.yaml": "n: 2\n",
      "all.yaml": documents,
    },
    run: [
      yq("-i", ".b = 1", "folder-link/real.yaml"),
      yq("-i", ".a = 2", "link"),
      yq("-i", ".n += 10", "one.yaml", "two.yaml"),
      yq("ea", "-i", "select(fi == 0) * select(fi == 1)", "two.yaml", "one.yaml"),
      yq("-i", '(select(.kind == "Service") | .port) = 80', "all.yaml"),
      yq("-i", "-o", "json", "-P", "data/real.yaml"),
    ],
  },
  {
    name: "-i leaves a file alone when it fails",
    files: { "good.yaml": "a: 1\n", "bad.yaml": "a: [1\n" },
    run: [
      yq("-i", ".a = 1", "bad.yaml"),
      yq("-i", '.a | error("no")', "good.yaml"),
      yq("-i", ".a |", "good.yaml"),
    ],
  },
  {
    name: "-s splits into files",
    files: {
      "all.yaml": documents,
      "people.yaml": people,
      name: ".metadata.name",
    },
    run: [
      yq("-s", ".metadata.name", "all.yaml"),
      yq("-s", '"doc_" + $index', "all.yaml"),
      yq("-s", '"by-kind/" + .kind + "/" + .metadata.name + ".yml"', "all.yaml"),
      yq("-s", ".name", "-o", "json", ".[]", "people.yaml"),
      yq("--split-exp-file", "name", "-N", "all.yaml"),
      yq("-s", `"${CASE_FOLDER}/absolute"`, "select(di == 0)", "all.yaml"),
      yq("-s", ".kind", "-i", "all.yaml"),
    ],
  },
]

const running: readonly LinuxCase[] = [
  {
    name: "standard input",
    files: { "in.yaml": "a: file\n" },
    run: [
      yqOf("a: pipe\n", ".a"),
      yqOf("a: pipe\n"),
      yqOf("a: pipe\n", "-"),
      yqOf("a: pipe\n", ".a", "-"),
      yqOf("a: pipe\n", ".a", "in.yaml"),
      yqOf("a: pipe\n", "ea", "[.a]", "in.yaml", "-"),
      yqOf("", "."),
      yqOf("# only this", "."),
      yqOf('{"a": [1, 2]}', "-p", "json", "-o", "yaml"),
      yqOf(`a: ${"long ".repeat(40_000)}\n`, ".a | length"),
      yqOf("a: \u0001\n", "."),
      yqOf(new Uint8Array([0x61, 0x3a, 0x20, 0xff, 0xfe, 0x0a]), "."),
    ],
  },
  {
    name: "expressions without input and from files",
    files: { "set.yq": "# Set\n.a = 1 |\n.b = 2\n", "in.yaml": "c: 3\n" },
    run: [
      yq("-n", '.a.b[1] = "x"'),
      yq("-n", "-o", "json", '{"x": 1 + 2 * 3, "y": 7 % 4, "z": [3, 1, 2] | sort | reverse}'),
      yq("--from-file", "set.yq", "in.yaml"),
      yq("--expression", ".c", "in.yaml"),
      yq("-n", '"2026-01-02T03:04:05Z" | to_unix'),
      yq("-n", '1767323045 | from_unix | tz("UTC")'),
      yqOf("a: 2026-01-02T03:04:05Z\n", '.a += "3h10m"'),
      yq("-n", '"2026-01-02T03:04:05Z" | format_datetime("Monday, 02-Jan-06 15:04")'),
    ],
  },
  {
    name: "local time and other time zones",
    run: [
      yqIn({ TZ: "America/New_York" }, "-n", "(1767323045, 1783047845) | from_unix"),
      yqIn({ TZ: "America/New_York" }, "-n", '"2026-07-03T03:04:05Z" | tz("Local")'),
      yqIn({ TZ: "Nowhere/Land" }, "-n", "1767323045 | from_unix"),
      yq("-n", '"2026-01-02T03:04:05Z" | tz("Asia/Tokyo")'),
      yq("-n", '"2026-01-02T03:04:05Z" | tz("Nowhere/Land")'),
    ],
  },
  {
    name: "the environment and the current folder",
    files: { "in.yaml": "a: 1\n", "sub/in.yaml": "a: 2\n" },
    run: [
      yqIn({ NAME: "Zoë: 1", NUMBER: "3" }, "-n", ".a = strenv(NAME) | .b = env(NUMBER)"),
      yqIn({ NAME: "web" }, "-n", '"${NAME} and ${NOBODY:-none}" | envsubst'),
      yqIn({ NAME: "web" }, "-n", '"${NOBODY}" | envsubst(nu)'),
      yqIn({ NAME: "a" }, "--security-disable-env-ops", "-n", "env(NAME)"),
      // The other cases start without PWD.
      yqIn({ PWD: CASE_FOLDER }, ".a", "sub/in.yaml"),
      yqIn({ PWD: "/nowhere" }, ".a", "sub/in.yaml"),
      yqIn({ PWD: "sub" }, ".a", "in.yaml"),
      yq(".a", "sub/../in.yaml"),
      yq(".a", "./sub//in.yaml"),
      yq(".a", `${CASE_FOLDER}/sub/in.yaml`),
    ],
  },
  {
    name: "exit codes and messages",
    files: { "in.yaml": "a: false\nb: 1\n", "bad.yaml": "a: b: c\n", "bad.json": '{"a": }' },
    run: [
      yq("-e", ".a", "in.yaml"),
      yq("-e", ".b", "in.yaml"),
      yq("-e", ".missing", "in.yaml"),
      yq(".a[", "in.yaml"),
      yq("nothing(1)", "in.yaml"),
      yq(".b.c", "in.yaml"),
      yq('.b + {"x": 1}', "in.yaml"),
      yq(".", "bad.yaml"),
      yq(".", "bad.json"),
      yq("--no-such-option"),
      yq("-o", "nothing", "in.yaml"),
      yq("-i", "-n", ".a"),
      yq("-n", ".a", "in.yaml"),
      yq("--front-matter", "nothing", "in.yaml"),
      yq("-n", 'system("ls")'),
      yq("--security-disable-file-ops", '. * load("in.yaml")', "in.yaml"),
      yq("sort", "in.yaml"),
    ],
  },
  {
    name: "front matter",
    files: { "post.md": "---\ntitle: Old\n---\n# Text\n\na: b: c\n" },
    run: [
      yq("--front-matter", "extract", ".title", "post.md"),
      yq("--front-matter", "process", '.title = "New"', "post.md"),
      yq("-i", "--front-matter", "process", '.title = "Newer"', "post.md"),
    ],
  },
  {
    name: "help, version and completion",
    run: [
      yq("--version"),
      yq("--help"),
      yq("eval-all", "--help"),
      yq("completion", "bash"),
      yq("completion", "nothing"),
    ],
  },
]

/** yq warns about the merge here. Nothing of that belongs into a file or an answer. */
const merged = "d: &d\n  host: a\n  x: 1\ndev:\n  <<: *d\n  host: b\n"

/** They need bash as well. */
export const shellCases: readonly LinuxCase[] = [
  {
    name: "a closed input, output or error",
    files: { "split.yaml": merged, "warned.yaml": merged, "all.yaml": merged },
    run: [
      bash(`yq -s '"part" + $index' 'explode(.)' split.yaml 2>&-`),
      bash("yq -i 'explode(.)' warned.yaml 2>&-"),
      bash("yq -i '.d.x = 2' all.yaml <&- >&- 2>&-"),
      bash("yq .d.x warned.yaml >&-"),
    ],
  },
]
/** The cases for yq alone, which every run has. */
export const programCases: readonly LinuxCase[] = reading.concat(formats, writing, running)
export const cases: readonly LinuxCase[] = programCases.concat(shellCases)
