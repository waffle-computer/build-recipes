import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts";
import { FAMILY } from "../release-schema.ts";

const FOLDER = "/accept-everyday";

/** A script for bash and what it prints. Every one starts in the same folder. */
type ScriptCase = readonly [script: string, stdout: string];

/** Linux prints the same. */
export const everydayScripts: readonly ScriptCase[] = [
  ["echo hello | tee copy.txt; cat copy.txt", "hello\nhello\n"],
  [
    "echo more | tee -a copy.txt 'a b.txt' >/dev/null; cat copy.txt 'a b.txt'",
    "hello\nmore\nmore\n",
  ],
  // The first ends by SIGPIPE, and so does what feeds it.
  ['seq 1 100000 | tee big.txt | head -n 1; echo "${PIPESTATUS[@]}"', "1\n141 141 0\n"],
  ['seq 1 100000 | tac | head -n 2; echo "${PIPESTATUS[@]}"', "100000\n99999\n0 141 0\n"],
  [
    'seq 1 100000 | tee -p whole.txt | head -n 1; echo "${PIPESTATUS[@]}"; tail -n 1 whole.txt',
    "1\n0 0 0\n100000\n",
  ],
  [
    "seq 1 3 >three; tee >(tac >reversed) <three >/dev/null; wait $!; paste -s reversed",
    "3\t2\t1\n",
  ],
  ["comm -12 <(echo a; echo b) <(echo b; echo c)", "b\n"],
  [
    "(umask 222; echo keep >fixed); echo new | tee fixed 2>/dev/null; echo $?; cat fixed",
    "new\n1\nkeep\n",
  ],
  [
    "ln -s 'a b.txt' link; readlink link; realpath link; ln copy.txt hard; cat hard",
    `a b.txt\n${FOLDER}/a b.txt\nhello\nmore\n`,
  ],
  [
    // A name for the link itself.
    "ln link twin; readlink twin",
    "a b.txt\n",
  ],
  ["mkdir -p x/y; rmdir -p x/y; rmdir x 2>/dev/null; echo $?", "1\n"],
  ['dirname "$PWD/a b.txt"; basename "$PWD/a b.txt" .txt', `${FOLDER}\na b\n`],
  // Names with bytes that are no text.
  [
    "echo x | tee $'\\xff.c' >/dev/null; ln -s $'\\xff.c' $'\\xfe'; readlink -n $'\\xfe' | od -An -tx1; cat $'\\xfe'",
    " ff 2e 63\nx\n",
  ],
  [
    "realpath $'\\xfe' | tail -c 5 | od -An -tx1; basename $'/a/\\xff.c' .c | od -An -tx1",
    " 2f ff 2e 63 0a\n ff 0a\n",
  ],
  // The folder is text here, and the last name isn't.
  ["dirname $'a/\\xff/' $'\\xff/'; dirname --help $'a\\xff/f' >/dev/null; echo $?", "a\n.\n0\n"],
  ["dirname $'a\\xff/f' --version >/dev/null; echo $?", "0\n"],
  ["printf 'one\\n' >one; truncate -s 2 one; base64 one; echo b24= | base64 -d", "b24=\non"],
];

/** Linux prints the folder. Here `dirname` refuses a name that isn't UTF-8 (docs/unmodified.md). */
const refusedFolder: ScriptCase = [
  "dirname $'a\\xff/f' 2>&1; echo $?",
  `dirname: "a\\xFF/f": folder names that aren't UTF-8 are not supported\n1\n`,
];

async function runScripts(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER);
  for (const [script, stdout] of everydayScripts.concat([refusedFolder])) {
    const request = commandRequest(["bash", "-c", script], FOLDER, { LC_ALL: "C" });
    const result = await session.exec(request);
    try {
      expectExecution(result, 0, stdout);
    } catch (cause) {
      throw new Error(script, { cause });
    }
  }
}

export const coreutilsAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  {
    name: "bash pipes, links and odd names through the everyday coreutils",
    family: FAMILY.COREUTILS,
    needs: [FAMILY.BASH],
    run: runScripts,
  },
];
