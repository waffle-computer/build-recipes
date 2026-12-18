//! What `/proc` says about the processes still running at shutdown.

use std::fs;
use std::io::ErrorKind;

const PROC_DIR: &str = "/proc";
const STATE_ZOMBIE: u8 = b'Z';
/// Shells that ignore `SIGTERM` at a prompt and leave on `SIGHUP`. What matters is that they ignore
/// it, not their names, but Waffle's `/proc` has no `SigIgn` and prints 0 for `sigignore` in `stat`.
/// A shell missing here waits for the timeout.
const SHELLS: [&[u8]; 3] = [b"bash", b"dash", b"sh"];

/// Every process except `init` that has not exited. `None` when `/proc` can't be read.
pub fn running_processes(init: i32) -> Option<Vec<i32>> {
    let entries = fs::read_dir(PROC_DIR).ok()?;
    let pids = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&pid| pid != init && is_running(pid));
    Some(pids.collect())
}

/// A process whose state can't be read counts as running until it is gone.
fn is_running(pid: i32) -> bool {
    match fs::read(format!("{PROC_DIR}/{pid}/stat")) {
        Ok(stat) => state_of(&stat) != Some(STATE_ZOMBIE),
        Err(err) => err.kind() != ErrorKind::NotFound,
    }
}

/// The state letter follows the name, which is in parentheses and may contain any byte.
fn state_of(stat: &[u8]) -> Option<u8> {
    let name_end = stat.iter().rposition(|&byte| byte == b')')?;
    stat.get(name_end + 2).copied()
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

    #[test]
    fn reads_the_state_after_a_name_with_parentheses() {
        assert_eq!(state_of(b"7 (bash) S 1 7 7"), Some(b'S'));
        assert_eq!(state_of(b"7 (a) Z (b) T 1 7 7"), Some(b'T'));
        assert_eq!(state_of(b"7 (bash)"), None);
        assert_eq!(state_of(b""), None);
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
