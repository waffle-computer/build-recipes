import {
  CASE_FOLDER,
  type Fixture,
  type LinuxCase,
  type LinuxCommand,
} from "../../../tools/acceptance/linux-cases.ts"

type Environment = Readonly<Record<string, string>>

const shell = (...args: readonly string[]): LinuxCommand => ({ argv: ["sqlite3", ...args] })
const shellIn = (env: Environment, ...args: readonly string[]): LinuxCommand => ({
  ...shell(...args),
  env,
})
/** Reads its commands from standard input. */
const script = (
  stdin: string | Uint8Array | readonly string[],
  ...args: readonly string[]
): LinuxCommand => ({
  ...shell(...args),
  stdin: typeof stdin === "string" || stdin instanceof Uint8Array ? stdin : lines(stdin),
})

const lines = (items: readonly string[]) => items.map((item) => `${item}\n`).join("")
const nested = (depth: number, open: string, inner: string, close: string) =>
  open.repeat(depth) + inner + close.repeat(depth)

const SHOP = lines([
  "CREATE TABLE customer(id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT);",
  "CREATE TABLE purchase(id INTEGER PRIMARY KEY, customer INTEGER REFERENCES customer(id) ON DELETE CASCADE, item TEXT, price REAL CHECK(price >= 0), note BLOB);",
  "CREATE INDEX purchase_customer ON purchase(customer, price DESC);",
  "CREATE VIEW total AS SELECT name, sum(price) AS spent, count(*) AS items FROM customer JOIN purchase ON customer = customer.id GROUP BY name;",
  "CREATE TRIGGER named BEFORE INSERT ON customer WHEN new.name = '' BEGIN SELECT raise(ABORT, 'a customer needs a name'); END;",
  "INSERT INTO customer VALUES(1,'Ada','London'),(2,'Zoë','Zürich'),(3,'O''Hara',NULL),(4,'日本','東京');",
  "INSERT INTO purchase VALUES(1,1,'engine',1234.5,x'00ff10'),(2,1,'paper',0.1,NULL),(3,2,'waffle 🧇',3e-7,x''),(4,3,'comma, \"quote\"',1e100,'text'),(5,4,'two\nlines',-0.0,NULL);",
])
const shop: Readonly<Record<string, Fixture>> = { "shop.sql": SHOP }
const openShop = script(SHOP, "shop.db")

const MODES = [
  "ascii",
  "box",
  "c",
  "column",
  "csv",
  "html",
  "insert",
  "insert other",
  "jatom",
  "jobject",
  "json",
  "line",
  "list",
  "markdown",
  "psql",
  "qbox",
  "quote",
  "table",
  "tabs",
  "tcl",
  "no-such-mode",
]

const CSV =
  'id,name,note\r\n1,plain,x\r\n2,"two\nlines","say ""hi"""\r\n3,"comma, here",\r\n4,é🧇,last'
const manyRows = `id,word,value\n${Array.from(
  { length: 50_000 },
  (_, index) => `${index},word-${(index * 7919) % 50_000},${index / 8}\n`,
).join("")}`
const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index)
const largeBytes = Uint8Array.from(
  { length: 1_000_000 },
  (_, index) => (index * 31 + (index >> 8)) & 255,
)

const NEW_YORK = { TZ: "EST5EDT,M3.2.0,M11.1.0" } as const
const KOLKATA = { TZ: "IST-5:30" } as const

export const cases: readonly LinuxCase[] = [
  {
    name: "a database that later processes read",
    files: shop,
    run: [
      openShop,
      shell("shop.db", "SELECT * FROM total ORDER BY name"),
      shell("shop.db", ".tables", ".indexes", ".schema customer", ".databases"),
      shell("-readonly", "shop.db", "INSERT INTO customer VALUES(9,'x','y')"),
      shell(
        "shop.db",
        "PRAGMA foreign_keys=ON; DELETE FROM customer WHERE id=1; SELECT count(*) FROM purchase",
      ),
      shell(
        "shop.db",
        "SELECT count(*), total(price) FROM purchase; PRAGMA integrity_check; PRAGMA foreign_key_check",
      ),
      shell("shop.db", "VACUUM; PRAGMA page_count; PRAGMA freelist_count"),
    ],
  },
  {
    name: "a script from standard input, -init, .read and arguments",
    files: {
      ...shop,
      "first.sql": "SELECT 'first';\n.read second.sql\nSELECT 'after';\n",
      "second.sql": ".print second\nSELECT 'unfinished'",
      "config/sqlite3/sqliterc": ".mode json\n",
    },
    run: [
      script(".read shop.sql\nSELECT count(*) FROM purchase;\n"),
      script(".read first.sql\n.read absent.sql\nSELECT 'still here';\n"),
      shell("-init", "first.sql", ":memory:", "SELECT 1 AS one"),
      // SQLite looks for `.sqliterc` in the home folder of the user database on Linux, and in HOME on WASI.
      shellIn({ XDG_CONFIG_HOME: CASE_FOLDER + "/config" }, ":memory:", "SELECT 1 AS one"),
      shell(
        "-cmd",
        ".mode quote",
        "-cmd",
        "SELECT 'cmd'",
        ":memory:",
        "SELECT x'00', NULL, 'it''s'",
      ),
      script([
        "SELECT 1 -- comment",
        "/* long",
        "comment */ + 2;",
        "SELECT 'a",
        "b';",
        ".exit 7",
        "SELECT 'never';",
      ]),
      script("SELECT 'no newline at the end';SELECT 2"),
      script("SELECT 'windows';\r\n.print also\r\n"),
      script("\ufeffSELECT 'marked';\n"),
      script(""),
    ],
  },
  {
    name: "output modes",
    files: shop,
    run: [
      openShop,
      ...MODES.map((mode) =>
        shell(
          "shop.db",
          `.mode ${mode}`,
          ".headers on",
          "SELECT * FROM purchase",
          "SELECT * FROM customer WHERE 0",
        ),
      ),
      shell("-csv", "-header", "shop.db", "SELECT * FROM purchase"),
      shell("-json", "shop.db", "SELECT * FROM customer"),
      shell(
        "-separator",
        "::",
        "-nullvalue",
        "NIL",
        "-newline",
        "|\n",
        "shop.db",
        "SELECT * FROM customer",
      ),
      shell(
        "shop.db",
        ".mode box --wrap 10",
        "SELECT item, name FROM purchase JOIN customer ON customer = customer.id",
      ),
      shell("shop.db", ".mode column", ".width 5 -8", "SELECT name, city FROM customer"),
      shell("shop.db", ".once out.csv", ".mode csv", "SELECT * FROM customer", "SELECT 'screen'"),
      shell("shop.db", ".output all.txt", "SELECT 1", ".print two", ".output", "SELECT 3"),
      shell("shop.db", ".output absent/file", "SELECT 1"),
    ],
  },
  {
    name: ".dump and loading it again",
    files: shop,
    run: [
      openShop,
      shell("shop.db", ".dump"),
      shell("shop.db", ".output dump.sql", ".dump"),
      shell("again.db", ".read dump.sql"),
      shell("again.db", ".sha3sum"),
      shell("shop.db", ".sha3sum", ".dump customer", ".dump --data-only purchase", ".dump no%"),
      shell("shop.db", ".fullschema", ".schema --indent", ".schema --nosys total"),
    ],
  },
  {
    name: ".import",
    files: {
      "rows.csv": CSV,
      "short.csv": "a,b,c\n1,2\n1,2,3,4\n",
      "tabs.txt": "x\ty\n1\t2\n",
      "open.csv": 'a,b\n1,"never closed\n',
      "nul.csv": Uint8Array.from([0x61, 0x2c, 0x62, 0x0a, 0xff, 0xfe, 0x2c, 0x00, 0x0a]),
      "empty.csv": "",
    },
    run: [
      shell(
        "rows.db",
        ".import --csv rows.csv rows",
        ".mode quote",
        "SELECT * FROM rows",
        ".schema",
      ),
      shell("rows.db", ".import --csv --skip 1 rows.csv rows", "SELECT count(*) FROM rows"),
      shell("rows.db", ".import --csv short.csv short", ".mode quote", "SELECT * FROM short"),
      shell("rows.db", ".mode tabs", ".import tabs.txt tabs", ".mode line", "SELECT * FROM tabs"),
      shell("rows.db", ".import --csv open.csv open", ".mode quote", "SELECT * FROM open"),
      shell("rows.db", ".import --csv nul.csv nul", "SELECT hex(a), hex(b) FROM nul"),
      shell("rows.db", ".import --csv empty.csv empty", ".tables"),
      shell("rows.db", ".import --csv absent.csv absent"),
      shell("rows.db", ".import -v --csv rows.csv verbose"),
      shell("rows.db", ".import"),
    ],
  },
  {
    name: ".backup, .restore, .save, .clone and .recover",
    files: shop,
    run: [
      openShop,
      shell("shop.db", ".backup copy.db"),
      shell("shop.db", ".save saved.db"),
      shell("shop.db", ".clone cloned.db"),
      shell("shop.db", "VACUUM INTO 'vacuumed.db'"),
      shell("other.db", ".restore copy.db", "SELECT count(*) FROM purchase"),
      shell("shop.db", ".recover"),
      shell("shop.db", ".backup absent/copy.db"),
      shell("shop.db", ".dbinfo"),
      shell("shop.db", ".restore absent.db", ".tables"),
      shell("-deserialize", "copy.db", "DELETE FROM customer; SELECT count(*) FROM customer"),
    ],
  },
  {
    name: "errors with their exit codes",
    files: {
      ...shop,
      "text.db": "this is not a database, but it is long enough for a header\n".repeat(20),
    },
    run: [
      openShop,
      script("SELECT * FROM nowhere;\nSELECT 'goes on';\n"),
      script("SELECT * FROM nowhere;\nSELECT 'goes on';\n", "-bail"),
      script(".bail on\nSELEKT 1;\nSELECT 'never';\n"),
      shell(":memory:", "SELECT 1; SELECT * FROM nowhere; SELECT 2", "SELECT 3"),
      shell("-bail", ":memory:", "SELEKT 1", "SELECT 2"),
      shell("shop.db", "INSERT INTO customer VALUES(1,'twice',NULL)"),
      shell("shop.db", "INSERT INTO customer VALUES(8,NULL,NULL)"),
      shell("shop.db", "INSERT INTO customer VALUES(8,'',NULL)"),
      shell("shop.db", "INSERT INTO purchase VALUES(8,1,'x',-1,NULL)"),
      shell("shop.db", "PRAGMA foreign_keys=ON", "INSERT INTO purchase VALUES(8,77,'x',1,NULL)"),
      shell("text.db", ".tables", "SELECT 1", "SELECT * FROM sqlite_schema"),
      shell("absent/new.db", "CREATE TABLE t(x)"),
      shell("-readonly", "absent.db", ".tables"),
      shell(".", "CREATE TABLE t(x)"),
      script([".nonsense", ".mode", ".open", "SELECT 'end';"]),
      shell("-nonsense"),
      shell("-help"),
      script(["SELECT abs(-9223372036854775808);", "SELECT json('{bad');", "SELECT 1/0, 1%0;"]),
      script("SELECT 'never closed;\n"),
      script("CREATE TABLE t(x);\nBEGIN;\nINSERT INTO t VALUES(1);\n", "left-open.db"),
      shell("left-open.db", "SELECT count(*) FROM t"),
      shell("-safe", ":memory:", "SELECT readfile('shop.sql')"),
      shell("-safe", ":memory:", ".system true"),
    ],
  },
  {
    name: "rights",
    files: { ...shop, "locked/inner.txt": "x" },
    run: [
      openShop,
      shell("shop.db", "SELECT writefile('mode.txt', 'text', 384), writefile('run.sh', '#!', 493)"),
      shell(
        ":memory:",
        "SELECT name, printf('%o', mode), size FROM (SELECT name, mode, length(data) AS size FROM fsdir('locked')) ORDER BY name",
      ),
      shell(":memory:", "SELECT lsmode(33188), lsmode(16877)"),
    ],
  },
  {
    name: "a database that nobody may write",
    files: { "empty.db": { text: "", mode: 0o444 } },
    run: [shell("empty.db", "CREATE TABLE t(x)"), shell("empty.db", "SELECT 'read'", ".tables")],
  },
  {
    name: "readfile and writefile",
    files: { "bytes.bin": allBytes, "large.bin": largeBytes, link: { link: "bytes.bin" } },
    run: [
      shell(
        "blobs.db",
        'CREATE TABLE f(name TEXT, data BLOB); INSERT INTO f SELECT value, readfile(value) FROM json_each(\'["bytes.bin","large.bin","link","absent"]\'); SELECT name, length(data), typeof(data) FROM f',
      ),
      shell("blobs.db", "SELECT writefile('copy-' || name, data) FROM f WHERE data NOT NULL"),
      shell("blobs.db", "SELECT hex(data) FROM f WHERE name='bytes.bin'"),
      shell(
        "blobs.db",
        "SELECT data = readfile('copy-large.bin') FROM f WHERE name='large.bin'",
        "SELECT hex(sha3(data, 256)) FROM f WHERE name='large.bin'",
      ),
      shell(
        "blobs.db",
        "SELECT writefile('made/deep/file', 'x')",
        "SELECT writefile('made', 'y')",
        "SELECT writefile('made/z', 'z')",
      ),
      shell(
        "blobs.db",
        "SELECT writefile('dated', 'x', 33188, 1000000000)",
        "SELECT writefile('folder', NULL, 16877)",
        "SELECT writefile('new-link', 'bytes.bin', 41471)",
      ),
      shell("blobs.db", "SELECT writefile('empty', ''), writefile('zeros', zeroblob(5000))"),
      shell("blobs.db", "SELECT length(readfile('.'))"),
      shell("blobs.db", "SELECT name, length(data) FROM fsdir('made') ORDER BY name"),
    ],
  },
  {
    name: "odd names",
    files: { "in 🧇.sql": "SELECT 'waffle';\n" },
    run: [
      ...["a b.db", "ünï-日本.db", "quote'd.db", "percent%20#?.db", "new\nline.db", "-dash.db"].map(
        (name) =>
          shell(
            "--",
            name,
            "CREATE TABLE t(x); INSERT INTO t VALUES(1); SELECT file LIKE '%.db' FROM pragma_database_list",
          ),
      ),
      shell(`${"n".repeat(240)}.db`, "CREATE TABLE t(x)"),
      shell(`${"n".repeat(260)}.db`, "CREATE TABLE t(x)"),
      shell(":memory:", '.read "in 🧇.sql"'),
      shell("file:uri.db?mode=rwc", "CREATE TABLE t(x)"),
      shell("file:uri.db?mode=ro", "INSERT INTO t VALUES(1)"),
      shell("file:never.db?mode=rw", ".tables"),
      shell(
        ":memory:",
        "ATTACH 'a b.db' AS other; INSERT INTO other.t VALUES(2); SELECT sum(x) FROM other.t",
      ),
      shell("", "CREATE TABLE t(x); SELECT count(*) FROM t"),
    ],
  },
  {
    name: "dates",
    run: [NEW_YORK, KOLKATA, {}].flatMap((zone) => [
      shellIn(
        zone,
        ":memory:",
        "SELECT datetime(1700000000,'unixepoch','localtime'), datetime(1720000000,'unixepoch','localtime')",
        "SELECT datetime('2026-03-08 06:59:59','localtime'), datetime('2026-03-08 07:00:00','localtime')",
        "SELECT datetime('2026-07-01 12:00','utc'), unixepoch('2026-01-01 00:00','utc'), datetime(-1e9,'unixepoch','localtime')",
        "SELECT strftime('%Y-%j-%W %H:%M:%f %s %J %w %G-%V','2024-12-30 23:59:59.999'), timediff('2024-02-29','2023-02-28')",
        "SELECT date('2024-02-29','+1 year'), date('2024-01-31','+1 month','floor'), date('now','start of year') > '2025', date('bad')",
      ),
    ]),
  },
  {
    name: "functions that distributions switch on",
    run: [
      shell(
        ":memory:",
        "CREATE VIRTUAL TABLE five USING fts5(title, body, tokenize='porter unicode61')",
        "INSERT INTO five VALUES('Waffles','Crisp waffles with running syrup'),('Café','Crème brûlée'),('Other','nothing here')",
        "SELECT title, highlight(five,1,'[',']') FROM five('waffle AND run*') ORDER BY rank",
        "SELECT snippet(five,-1,'<','>','…',3), round(bm25(five),6) FROM five('creme')",
        "INSERT INTO five(five) VALUES('integrity-check')",
        "SELECT * FROM five('\"unclosed')",
      ),
      shell(
        ":memory:",
        "CREATE VIRTUAL TABLE four USING fts4(body)",
        "INSERT INTO four VALUES('one two three'),('two three four')",
        "SELECT docid, offsets(four) FROM four WHERE four MATCH '(one OR four) AND three'",
      ),
      shell(
        ":memory:",
        "CREATE VIRTUAL TABLE box USING rtree(id, x0, x1, y0, y1)",
        "INSERT INTO box VALUES(1,0,10,0,10),(2,5,6,5,6),(3,20,30,20,30)",
        "SELECT id FROM box WHERE x0>=4 AND x1<=31 ORDER BY id",
        "SELECT rtreecheck('box')",
      ),
      shell(
        ":memory:",
        // The C libraries of both sides round `acosh` differently in the last digit.
        "SELECT sin(1), cos(1), tan(1), asin(0.5), atan2(1,2), exp(1), ln(10), log10(1000), log2(8), pow(2,0.5), sqrt(2), pi(), ceil(1.2), floor(-1.2), trunc(-1.7), mod(7.5,2), degrees(1), radians(180), sinh(1), round(acosh(2),12)",
        "SELECT median(value), percentile(value,25), percentile_cont(value,0.9) FROM generate_series(1,11)",
        "SELECT printf('%.17g %.3f %e %,d %q %w %10s|%-10s|', 0.1, 2.0/3, 12345.678, 1234567, 'it''s', 'a\"b', 'right', 'left')",
        "SELECT 0.1+0.2, 1e308*10, -1e308*10, 1e-320, 9007199254740993, 9223372036854775807+1, 5e-324, round(2.675,2)",
      ),
      shell(
        ":memory:",
        "SELECT json_extract('{\"a\":[1,2,{\"b\":\"ü\"}]}','$.a[2].b'), '{\"a\":1}'->'a', '{\"a\":\"x\"}'->>'a', json_patch('{\"a\":1}','{\"b\":2}')",
        "SELECT json_group_array(value), json_group_object(value, value*2) FROM generate_series(1,4)",
        "SELECT hex(jsonb('[1,2.5,\"three\",null]')), json(jsonb('{a:1,b:0x10,}')), json_valid('{a:1}'), json_pretty('[1,{\"a\":2}]')",
        'SELECT key, type, path FROM json_tree(\'{"a":[1,{"b":null}]}\')',
      ),
      shell(
        "stat.db",
        "CREATE TABLE t(x PRIMARY KEY, y) WITHOUT ROWID; INSERT INTO t SELECT value, hex(zeroblob(50)) FROM generate_series(1,500)",
        "SELECT name, count(*), sum(payload), sum(unused) FROM dbstat GROUP BY name ORDER BY name",
        "SELECT count(*), max(pgno) FROM sqlite_dbpage",
        ".mode column",
        "EXPLAIN QUERY PLAN SELECT * FROM t WHERE x=5",
      ),
      shell(
        ":memory:",
        "SELECT 'abc' REGEXP '^a.c$', 'xyz' REGEXP '[a-c]+', base64(x'00ff10'), base85(x'00ff1020'), sha1('x'), hex(sha3('x'))",
        "SELECT decimal_add('0.1','0.2'), decimal_mul('1e50','3'), ieee754(2.0), unistr('\\00e9'), unhex('C3A9')",
        "SELECT * FROM completion('SELEC') LIMIT 3",
        "SELECT group_concat(value, '-' ORDER BY value DESC) FROM generate_series(1,5)",
        "SELECT value, sum(value) OVER (ORDER BY value ROWS 1 PRECEDING), ntile(2) OVER (ORDER BY value) FROM generate_series(1,4)",
      ),
    ],
  },
  {
    name: "LIKE and GLOB accept 2048 bytes and reject longer patterns without ending the shell",
    get run() {
      return Object.entries({ LIKE: "%a", GLOB: "*a" }).flatMap(([operator, pair]) => {
        const pattern = pair.repeat(1024)
        // Replacing the last ASCII character with é adds one byte without adding a character.
        return [
          script([`SELECT '${"a".repeat(1024)}' ${operator} '${pattern}';`]),
          script([`SELECT 'a' ${operator} '${pattern.slice(0, -1)}é';`, "SELECT 'still here';"]),
          script([
            `SELECT '${"a".repeat(24_000)}' ${operator} '${pair.repeat(24_000)}';`,
            "SELECT 'still here';",
          ]),
        ]
      })
    },
  },
  {
    name: "deep nesting",
    run: [
      script(`SELECT ${nested(200, "(1+", "0", ")")};\n`),
      script(`SELECT ${nested(1100, "(1+", "0", ")")};\n`),
      script(`SELECT ${"1+".repeat(998)}0;\n`),
      script(`SELECT ${"1+".repeat(1100)}0;\n`),
      script(`SELECT length(json('${nested(900, "[", "1", "]")}'));\n`),
      script(`SELECT length(json('${nested(1100, "[", "1", "]")}'));\n`),
      script(`SELECT count(*) FROM json_tree('${nested(900, '{"a":', "1", "}")}');\n`),
      script(`SELECT * FROM ${nested(90, "(SELECT * FROM ", "(SELECT 5 AS x)", ")")};\n`),
      script(`SELECT ${nested(100, "abs(", "-3", ")")}, ${nested(90, "(SELECT ", "4", ")")};\n`),
      script(`SELECT '${"a".repeat(40_000)}' LIKE '${"%a".repeat(400)}%b';\n`),
      script([
        "PRAGMA recursive_triggers=ON;",
        "CREATE TABLE t(x); CREATE TRIGGER again AFTER INSERT ON t WHEN new.x < 1500 BEGIN INSERT INTO t VALUES(new.x+1); END;",
        "INSERT INTO t VALUES(600); SELECT count(*) FROM t;",
        "INSERT INTO t VALUES(1); SELECT count(*) FROM t;",
      ]),
      script(
        `SELECT ${Array.from({ length: 499 }, (_, index) => index).join(" UNION ALL SELECT ")};\n`,
      ),
    ],
  },
  {
    name: "a large load",
    files: { "rows.csv": manyRows },
    run: [
      shell(
        "load.db",
        ".import --csv rows.csv rows",
        "CREATE INDEX by_word ON rows(word)",
        "SELECT count(*), sum(value) FROM rows",
      ),
      shell(
        "load.db",
        "PRAGMA integrity_check",
        "SELECT id FROM rows WHERE word='word-4711'",
        "PRAGMA page_count",
      ),
      shell(
        "load.db",
        "CREATE TABLE more AS SELECT value AS n, hex(value*value) AS h FROM generate_series(1,200000); CREATE UNIQUE INDEX by_h ON more(h, n)",
      ),
      shell(
        "load.db",
        "DELETE FROM more WHERE n%3=0; UPDATE more SET h=h||'x' WHERE n%5=0; PRAGMA integrity_check; SELECT count(*), min(h), max(h) FROM more",
      ),
      shell("load.db", "SELECT h FROM more ORDER BY substr(h,3) DESC, n LIMIT 3"),
      shell("load.db", ".mode csv", ".once out.csv", "SELECT * FROM rows ORDER BY word"),
      shell("load.db", "PRAGMA auto_vacuum=FULL; VACUUM; PRAGMA quick_check; PRAGMA page_count"),
    ],
  },
  {
    name: "journals and page sizes",
    run: [
      ...["delete", "truncate", "persist", "memory", "off"].map((mode) =>
        shell(
          `${mode}.db`,
          `PRAGMA journal_mode=${mode}; CREATE TABLE t(x); INSERT INTO t VALUES(1),(2)`,
        ),
      ),
      // A kept journal holds a random number, and the next writer removes it.
      shell("persist.db", "INSERT INTO t VALUES(3); SELECT count(*) FROM t"),
      shell(
        "small.db",
        "PRAGMA page_size=8192; PRAGMA encoding='UTF-16be'; CREATE TABLE t(x); INSERT INTO t VALUES('é🧇'); SELECT hex(x) FROM t",
      ),
      shell(
        "big.db",
        "PRAGMA page_size=65536; CREATE TABLE t(x); INSERT INTO t VALUES(zeroblob(200000)); PRAGMA page_count",
      ),
      script(
        [
          "CREATE TABLE t(x);",
          "BEGIN;",
          "INSERT INTO t VALUES(1);",
          "SAVEPOINT s;",
          "INSERT INTO t VALUES(2);",
          "ROLLBACK TO s;",
          "COMMIT;",
          "BEGIN;",
          "DELETE FROM t;",
          "ROLLBACK;",
          "SELECT * FROM t;",
        ],
        "rollback.db",
      ),
      shell(
        "mapped.db",
        "PRAGMA mmap_size=1000000; CREATE TABLE t(x); INSERT INTO t VALUES(5); SELECT * FROM t",
      ),
      shell(
        "spill.db",
        "PRAGMA cache_size=5; CREATE TABLE t(x); INSERT INTO t SELECT hex(zeroblob(200)) FROM generate_series(1,3000); SELECT count(*), sum(length(x)) FROM (SELECT x FROM t ORDER BY x, rowid DESC)",
      ),
    ],
  },
  {
    name: "other dot commands",
    files: shop,
    run: [
      openShop,
      script(
        [
          ".parameter set @name \"'Ada'\"",
          ".parameter list",
          "SELECT * FROM customer WHERE name=@name;",
        ],
        "shop.db",
      ),
      script(
        [".changes on", "UPDATE purchase SET price=price+1;", ".echo on", "SELECT 1;"],
        "shop.db",
      ),
      script(
        [
          ".eqp on",
          "SELECT * FROM purchase WHERE customer=2;",
          ".lint fkey-indexes",
          ".expert",
          "SELECT * FROM customer WHERE city='London';",
        ],
        "shop.db",
      ),
      script(
        [".limit", ".show", ".nullvalue NIL", ".separator ; |", "SELECT * FROM customer;"],
        "shop.db",
      ),
      script([".selftest --init", ".selftest"], "shop.db"),
      script([".cd absent", ".open new.db", "CREATE TABLE n(x);", ".open shop.db", ".tables"]),
      script([".help mode", ".help nonsense", ".prompt 'a b'", ".load x"]),
      shell("-echo", "shop.db", "SELECT 1"),
    ],
  },
]
