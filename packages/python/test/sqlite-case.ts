const SQLITE_PATTERNS_SCRIPT = String.raw`import sqlite3

def ask(sql, *values):
    try:
        return database.execute(sql, values).fetchone()
    except sqlite3.OperationalError as error:
        return error

database = sqlite3.connect(":memory:")
database.executescript("""
CREATE TABLE item(text, pattern);
CREATE VIEW matched AS SELECT text LIKE pattern FROM item;
CREATE TABLE log(text, pattern);
CREATE TRIGGER compare AFTER INSERT ON log BEGIN SELECT new.text GLOB new.pattern; END;
""")
for operator, pair in ("LIKE", "%a"), ("GLOB", "*a"):
    longest = pair * 1024
    # The last letter becomes one of two bytes.
    for pattern in longest, longest[:-1] + "é", pair * 25_000:
        text = "a" * pattern.count("a")
        print(operator, len(pattern.encode()), ask(f"SELECT ? {operator} ?", text, pattern))
text = "a" * 25_000
ask("INSERT INTO item VALUES (?, ?)", text, "%a" * 25_000)
print("view", ask("SELECT * FROM matched"))
print("trigger", ask("INSERT INTO log VALUES (?, ?)", text, "*a" * 25_000))
print(*ask("SELECT 'still here'"))
`

const TOO_COMPLEX = "LIKE or GLOB pattern too complex"

/**
 * The longest `LIKE` and `GLOB` patterns, and longer ones. SQLite's own limit, 50,000 bytes, lets a
 * pattern use up the JavaScript engine's stack, which ends Python instead of raising an error.
 */
export const sqlitePatternsCase = {
  name: "sqlite3 raises an error for a LIKE or GLOB pattern over 2048 bytes",
  script: SQLITE_PATTERNS_SCRIPT,
  stdout: [
    "LIKE 2048 (1,)",
    `LIKE 2049 ${TOO_COMPLEX}`,
    `LIKE 50000 ${TOO_COMPLEX}`,
    "GLOB 2048 (1,)",
    `GLOB 2049 ${TOO_COMPLEX}`,
    `GLOB 50000 ${TOO_COMPLEX}`,
    `view ${TOO_COMPLEX}`,
    `trigger ${TOO_COMPLEX}`,
    "still here",
    "",
  ].join("\n"),
} as const
