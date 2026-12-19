//! What `/proc` says about the processes still running at shutdown.

use std::fs;
use std::io::ErrorKind;
use std::time::{Duration, Instant};

const PROC_DIR: &str = "/proc";
const STATE_ZOMBIE: u8 = b'Z';
const STATES_WAITING: [u8; 2] = [b'S', b'T'];
/// Where `stat` has the CPU time, counted from the state.
const CPU_TICKS_FIELD: usize = 11;
/// A shell that used no CPU for this long has drawn its prompt and waits for input.
const SETTLE_TIME: Duration = Duration::from_millis(50);
/// Leaves a shell time to save its history before it is hung up again.
const HANGUP_INTERVAL: Duration = Duration::from_millis(500);
/// Shells that ignore `SIGTERM` at a prompt and leave on `SIGHUP`. What matters is that they ignore
/// it, not their names, but Waffle's `/proc` has no `SigIgn` and prints 0 for `sigignore` in `stat`.
/// A shell missing here waits for the timeout.
const SHELLS: [&[u8]; 3] = [b"bash", b"dash", b"sh"];

/// A process that has not exited.
#[derive(Clone, Debug, PartialEq)]
pub struct RunningProcess {
    pub pid: i32,
    /// Asleep or stopped, not running.
    waiting: bool,
    cpu_ticks: u64,
}

/// Every process except `init` that has not exited. `None` when `/proc` can't be read.
pub fn running_processes(init: i32) -> Option<Vec<RunningProcess>> {
    let entries = fs::read_dir(PROC_DIR).ok()?;
    let processes = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&pid| pid != init)
        .filter_map(read_process);
    Some(processes.collect())
}

/// A process whose state can't be read counts as running until it is gone.
fn read_process(pid: i32) -> Option<RunningProcess> {
    match fs::read(format!("{PROC_DIR}/{pid}/stat")) {
        Ok(stat) => parse_process(pid, &stat),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(_) => parse_process(pid, b""),
    }
}

/// The state and the numbers follow the name, which is in parentheses and may contain any byte.
fn parse_process(pid: i32, stat: &[u8]) -> Option<RunningProcess> {
    let name_end = stat.iter().rposition(|&byte| byte == b')');
    let rest = name_end.map_or(&b""[..], |end| &stat[end + 1..]);
    let rest = std::str::from_utf8(rest).unwrap_or_default();
    let fields: Vec<&str> = rest.split_ascii_whitespace().collect();
    let state = fields.first().and_then(|field| field.bytes().next());
    if state == Some(STATE_ZOMBIE) {
        return None;
    }
    let cpu_ticks = fields.get(CPU_TICKS_FIELD);
    Some(RunningProcess {
        pid,
        waiting: state.is_some_and(|state| STATES_WAITING.contains(&state)),
        cpu_ticks: cpu_ticks.and_then(|ticks| ticks.parse().ok()).unwrap_or(0),
    })
}

/// Decides when to hang up the shells that are left.
///
/// Bash only notes a `SIGHUP` that arrives while it draws its prompt, then waits for input all the
/// same. So a shell is hung up once it has settled, and again if it is still there later.
pub struct HangupTimer {
    shells: Vec<RunningProcess>,
    settled_at: Instant,
    next_hangup: Instant,
}

impl HangupTimer {
    pub fn new(now: Instant) -> Self {
        Self {
            shells: Vec::new(),
            settled_at: now,
            next_hangup: now,
        }
    }

    /// Take the shells that are left, if nothing else is. True when they should be hung up now.
    pub fn is_due(&mut self, shells: &[RunningProcess], now: Instant) -> bool {
        if self.shells != shells || shells.iter().any(|shell| !shell.waiting) {
            self.shells = shells.to_vec();
            self.settled_at = now + SETTLE_TIME;
            return false;
        }
        if shells.is_empty() || now < self.settled_at.max(self.next_hangup) {
            return false;
        }
        self.next_hangup = now + HANGUP_INTERVAL;
        true
    }
}

/// True for a shell `init` started that was given options only. Its input is the terminal, so it
/// is interactive. A script or a `-c` command may handle `SIGTERM` and need time to finish.
pub fn runs_interactive_shell(pid: i32) -> bool {
    fs::read(format!("{PROC_DIR}/{pid}/cmdline")).is_ok_and(|cmdline| is_interactive_shell(&cmdline))
}

fn is_interactive_shell(cmdline: &[u8]) -> bool {
    let Some(args) = cmdline.strip_suffix(b"\0") else {
        return false;
    };
    let mut args = args.split(|&byte| byte == 0);
    let Some(program) = args.next() else {
        return false;
    };
    let name = program.rsplit(|&byte| byte == b'/').next().unwrap_or(program);
    let name = name.strip_prefix(b"-").unwrap_or(name);
    SHELLS.contains(&name) && args.all(|arg| arg.starts_with(b"-"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: RunningProcess = RunningProcess {
        pid: 7,
        waiting: true,
        cpu_ticks: 42,
    };

    #[test]
    fn reads_the_state_and_cpu_time_after_a_name_with_parentheses() {
        let stat = b"7 (a) Z (b) S 1 7 7 34816 7 0 0 0 0 0 42 0 0 0 20 0 1 0\n";
        assert_eq!(parse_process(7, stat), Some(SHELL));
        assert_eq!(parse_process(7, b"7 (bash) Z 1 7 7 0 -1"), None);
    }

    #[test]
    fn counts_a_process_it_knows_nothing_about_as_running() {
        let unknown = RunningProcess {
            pid: 7,
            waiting: false,
            cpu_ticks: 0,
        };
        assert_eq!(parse_process(7, b""), Some(unknown));
    }

    #[test]
    fn hangs_up_once_the_shells_settle_and_again_if_they_stay() {
        let start = Instant::now();
        let mut timer = HangupTimer::new(start);
        assert!(!timer.is_due(&[SHELL], start));
        assert!(timer.is_due(&[SHELL], start + SETTLE_TIME));
        let hung_up = start + SETTLE_TIME;
        assert!(!timer.is_due(&[SHELL], hung_up + SETTLE_TIME));
        assert!(timer.is_due(&[SHELL], hung_up + HANGUP_INTERVAL));
    }

    #[test]
    fn waits_while_a_shell_is_busy_or_something_else_is_left() {
        let start = Instant::now();
        let mut timer = HangupTimer::new(start);
        let drew_its_prompt = RunningProcess {
            cpu_ticks: 43,
            ..SHELL
        };
        let drawing = RunningProcess {
            waiting: false,
            ..SHELL
        };
        assert!(!timer.is_due(&[SHELL], start));
        assert!(!timer.is_due(&[drew_its_prompt], start + SETTLE_TIME));
        assert!(!timer.is_due(&[drawing.clone()], start + 2 * SETTLE_TIME));
        assert!(!timer.is_due(&[drawing], start + 4 * SETTLE_TIME));
        assert!(!timer.is_due(&[], start + 6 * SETTLE_TIME));
        assert!(!timer.is_due(&[], start + 8 * SETTLE_TIME));
    }

    #[test]
    fn takes_a_shell_with_options_only_for_interactive() {
        for cmdline in [
            &b"/bin/bash\0"[..],
            b"/bin/bash\0--login\0",
            b"-bash\0",
            b"/usr/bin/dash\0-i\0",
            b"sh\0",
        ] {
            assert!(is_interactive_shell(cmdline), "{cmdline:?}");
        }
    }

    #[test]
    fn leaves_scripts_commands_and_other_programs_alone() {
        for cmdline in [
            &b"/bin/bash\0/etc/start.sh\0"[..],
            b"/bin/bash\0-c\0trap save TERM; serve\0",
            b"/bin/bash\0-lc\0serve\0",
            b"/bin/bash\0\0",
            b"/usr/bin/server\0",
            b"/usr/bin/bashful\0",
            b"",
        ] {
            assert!(!is_interactive_shell(cmdline), "{cmdline:?}");
        }
    }
}
