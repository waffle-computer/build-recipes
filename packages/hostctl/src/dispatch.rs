//! Dispatch hostctl and its aliases by argv[0] basename.

pub const DEFAULT_HOST_SOCK_PATH: &str = "/run/waffle-host.sock";
pub const ENV_HOST_SOCK: &str = "WAFFLE_HOST_SOCK";

pub const EXIT_OK: i32 = 0;
pub const EXIT_ERR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;

const CMD_HOSTCTL: &str = "hostctl";
pub const COMMANDS: &[&str] = &[
    "pkg", "status", "save", "reset", "waffle", "open", "xdg-open",
];

const FLAG_HELP: &str = "--help";
const FLAG_HELP_SHORT: &str = "-h";
const FLAG_VERSION: &str = "--version";
const FLAG_VERSION_SHORT: &str = "-V";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostctlAction {
    Help,
    Version,
    Invoke { cmd: String, argv: Vec<String> },
}

pub fn argv0_basename(argv0: &str) -> &str {
    let trimmed = argv0.trim_end_matches('/');
    let base = match trimmed.rsplit_once('/') {
        Some((_, tail)) => tail,
        None => trimmed,
    };
    base.strip_suffix(".wasm").unwrap_or(base)
}

pub fn resolve_action(argv0: &str, args: &[String]) -> Result<HostctlAction, String> {
    let base = argv0_basename(argv0);
    if COMMANDS.contains(&base) {
        return Ok(HostctlAction::Invoke {
            cmd: String::from(base),
            argv: args.to_vec(),
        });
    }
    if base != CMD_HOSTCTL {
        return Err(format!("hostctl: unknown applet `{argv0}`"));
    }
    resolve_hostctl_subcommand(args)
}

fn resolve_hostctl_subcommand(args: &[String]) -> Result<HostctlAction, String> {
    let Some(first) = args.first().map(String::as_str) else {
        return Err(format!(
            "hostctl: missing command (expected {})",
            COMMANDS.join(", ")
        ));
    };
    if first == FLAG_HELP || first == FLAG_HELP_SHORT {
        return Ok(HostctlAction::Help);
    }
    if first == FLAG_VERSION || first == FLAG_VERSION_SHORT {
        return Ok(HostctlAction::Version);
    }
    if !COMMANDS.contains(&first) {
        return Err(format!(
            "hostctl: unknown command `{first}` (expected {})",
            COMMANDS.join(", ")
        ));
    }
    Ok(HostctlAction::Invoke {
        cmd: String::from(first),
        argv: args[1..].to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatches_symlink_aliases_and_subcommands() {
        assert_eq!(
            resolve_action("/usr/bin/pkg", &[String::from("list")]),
            Ok(HostctlAction::Invoke {
                cmd: String::from("pkg"),
                argv: vec![String::from("list")],
            })
        );
        assert_eq!(
            resolve_action("status", &[]),
            Ok(HostctlAction::Invoke {
                cmd: String::from("status"),
                argv: vec![],
            })
        );
        assert_eq!(
            resolve_action("/usr/bin/save", &[]),
            Ok(HostctlAction::Invoke {
                cmd: String::from("save"),
                argv: vec![],
            })
        );
        assert_eq!(
            resolve_action("/usr/bin/reset", &[]),
            Ok(HostctlAction::Invoke {
                cmd: String::from("reset"),
                argv: vec![],
            })
        );
        assert_eq!(
            resolve_action(
                "/usr/bin/hostctl",
                &[
                    String::from("pkg"),
                    String::from("install"),
                    String::from("jq")
                ]
            ),
            Ok(HostctlAction::Invoke {
                cmd: String::from("pkg"),
                argv: vec![String::from("install"), String::from("jq")],
            })
        );
        assert!(resolve_action("/usr/bin/hostctl", &[]).is_err());
        assert!(resolve_action("/usr/bin/hostctl", &[String::from("bogus")]).is_err());
    }
}
