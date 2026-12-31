import type { LinuxCase, LinuxCommand } from "../../../tools/acceptance/linux-cases.ts"
import { FAMILY } from "../../../tools/release-schema.ts"

const begin = (script: string): LinuxCommand => ({ argv: [FAMILY.AWK, `BEGIN { ${script} }`] })

function statuses(action: string): LinuxCase {
  return {
    name: `system and both pipe directions with ${action}`,
    run: [
      begin(`print system("${action}")`),
      begin(
        `c="echo line; ${action}"; print (c | getline v),v; print (c | getline v),close(c),close(c)`,
      ),
      begin(`c="read v; echo got-$v; ${action}"; print "text" | c; print close(c),close(c)`),
    ],
  }
}

function order(flush: boolean): LinuxCase {
  const sync = flush ? "fflush();" : ""
  return {
    name: `child and parent output ${flush ? "with" : "without"} explicit fflush`,
    run: [
      begin(`print "before"; ${sync} system("echo child"); print "after"`),
      begin(
        `c="read v; echo got-$v"; print "before"; ${sync} print "child" | c; close(c); print "after"`,
      ),
      begin(`print "before" >> "log"; ${sync} system("echo child >> log"); print "after" >> "log"`),
      begin(
        `c="read v; echo got-$v >> log"; print "before" >> "log"; ${sync} print "child" | c; close(c); print "after" >> "log"`,
      ),
    ],
  }
}

export const cases: LinuxCase[] = [
  {
    name: "system and command pipes",
    run: [
      begin('system("printf hello")'),
      begin('"echo first second" | getline; print NR, NF, $2, $0'),
      begin('c="echo value"; $0="original"; print (c | getline v), v, $0, close(c)'),
      begin('print "hello" | "read v; echo got-$v"'),
      begin('printf "%s %.2f\\n","cost",1.25 | "read v n; echo $v=$n"'),
    ],
  },
  statuses("exit 0"),
  statuses("exit 3"),
  statuses("kill -TERM $$"),
  order(false),
  order(true),
  {
    name: "read two pipes and close in reverse order while writing a third",
    run: [
      begin(
        'a="echo a; echo b"; b="echo x; echo y"; w="while read v; do echo row-$v; done"; a | getline p; b | getline q; print p,q | w; b | getline q; a | getline p; print p,q | w; close(b); close(a); print close(w)',
      ),
    ],
  },
  {
    name: "reopen the same command after EOF and close",
    run: [
      begin(
        'c="echo one; echo two; exit 3"; for (i=0;i<2;i++) { while ((r=(c | getline x))>0) print x; print r, close(c) }',
      ),
    ],
  },
  {
    name: "missing executable in the shell, on input and on output",
    // The shell supplies its own diagnostic. Compare what the evaluator sees on both shells.
    run: [
      begin('print system("no-such-awk-command 2>/dev/null")'),
      begin('c="no-such-awk-command 2>/dev/null"; print (c | getline x), close(c)'),
      begin('c="read x; no-such-awk-command 2>/dev/null"; print "data" | c; print close(c)'),
    ],
  },
  {
    name: "close on exec for getline and print files",
    files: { source: "first\nsecond\n", control: "check\n" },
    run: [
      begin(
        String.raw`getline v < "source"; print v > "output"; print system("exec 8<control; for f in /proc/$$/fd/*; do if [ \"$f\" -ef source ] || [ \"$f\" -ef output ]; then echo leaked; fi; if [ \"$f\" -ef control ]; then echo control; fi; done")`,
      ),
      // Upstream doesn't mark the file named on the command line, so a child inherits it.
      {
        argv: [
          FAMILY.AWK,
          String.raw`NR==1 {print system("for f in /proc/$$/fd/*; do if [ \"$f\" -ef source ]; then echo inherited; fi; done")}`,
          "source",
        ],
      },
    ],
  },
  {
    name: "close one output pipe while another stays open",
    // The first shell sees the end of its input only if the second one has no copy of that pipe.
    run: [
      begin(
        'a="while read v; do echo one-$v; done; echo one-end"; b="while read v; do last=$v; done; echo two-$last"; print 1 | a; print 2 | b; print close(a); fflush(); print close(b)',
      ),
    ],
  },
  {
    name: "SIGINT while system waits",
    // The shell's parent is awk, which ignores the signal until its child has ended.
    run: [
      begin('print system("kill -INT $PPID; echo child; exit 4")'),
      begin('print system("kill -INT $$")'),
    ],
  },
  {
    name: "a failed calculation between successful children",
    run: [
      begin('print system("echo first")'),
      begin("v=0; print 1/v"),
      begin('print system("echo last")'),
    ],
  },
]
