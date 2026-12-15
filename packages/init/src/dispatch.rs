//! Multi-call argv[0] basename dispatch and CLI argument parsing.

pub const DEFAULT_CONFIG_PATH: &str = "/etc/init.toml";
pub const DEFAULT_INIT_SOCK_PATH: &str = "/run/init.sock";
pub const DEFAULT_HOST_SOCK_PATH: &str = "/run/waffle-host.sock";
pub const ENV_INIT_SOCK: &str = "WAFFLE_INIT_SOCK";
pub const ENV_HOST_SOCK: &str = "WAFFLE_HOST_SOCK";

pub const EXIT_OK: i32 = 0;
pub const EXIT_ERR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_EXEC_FAILED: i32 = 127;

const APPLET_INIT: &str = "init";
const APPLET_REBOOT: &str = "reboot";
const APPLET_POWEROFF: &str = "poweroff";
const APPLET_HALT: &str = "halt";
const APPLET_SYNC: &str = "sync";

const FLAG_CHECK_CONFIG: &str = "--check-config";
const FLAG_CONFIG: &str = "--config";
const FLAG_HELP: &str = "--help";
const FLAG_HELP_SHORT: &str = "-h";
const FLAG_VERSION: &str = "--version";
const FLAG_VERSION_SHORT: &str = "-V";
const FLAG_FORCE: &str = "-f";
const FLAG_FORCE_LONG: &str = "--force";
const FLAG_NO_SYNC: &str = "-n";
const FLAG_NO_SYNC_LONG: &str = "--no-sync";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PowerMode {
    Reboot,
    PowerOff,
    Halt,
}

impl PowerMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reboot => APPLET_REBOOT,
            Self::PowerOff => APPLET_POWEROFF,
            Self::Halt => APPLET_HALT,
        }
    }

    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            APPLET_REBOOT => Some(Self::Reboot),
            APPLET_POWEROFF => Some(Self::PowerOff),
            APPLET_HALT => Some(Self::Halt),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applet {
    Init,
    Power(PowerMode),
    Sync,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitAction {
    RunPid1 { config_path: String },
    CheckConfig { config_path: String },
    Help,
    Version,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PowerArgs {
    pub force: bool,
    pub no_sync: bool,
    pub help: bool,
}

pub fn argv0_basename(argv0: &str) -> &str {
    let trimmed = argv0.trim_end_matches('/');
    let base = match trimmed.rsplit_once('/') {
        Some((_, tail)) => tail,
        None => trimmed,
    };
    base.strip_suffix(".wasm").unwrap_or(base)
}

pub fn resolve_applet(argv0: &str) -> Option<Applet> {
    match argv0_basename(argv0) {
        APPLET_INIT => Some(Applet::Init),
        APPLET_REBOOT => Some(Applet::Power(PowerMode::Reboot)),
        APPLET_POWEROFF => Some(Applet::Power(PowerMode::PowerOff)),
        APPLET_HALT => Some(Applet::Power(PowerMode::Halt)),
        APPLET_SYNC => Some(Applet::Sync),
        _ => None,
    }
}

pub fn parse_init_args(args: &[String]) -> Result<InitAction, String> {
    if args.is_empty() {
        return Ok(InitAction::RunPid1 {
            config_path: String::from(DEFAULT_CONFIG_PATH),
        });
    }
    let first = args[0].as_str();
    if first == FLAG_HELP || first == FLAG_HELP_SHORT {
        return Ok(InitAction::Help);
    }
    if first == FLAG_VERSION || first == FLAG_VERSION_SHORT {
        return Ok(InitAction::Version);
    }
    if first == FLAG_CHECK_CONFIG {
        return parse_single_path_arg(args, true);
    }
    if first == FLAG_CONFIG {
        return parse_single_path_arg(args, false);
    }
    Err(format!("init: unsupported argument: {first}"))
}

fn parse_single_path_arg(args: &[String], check_only: bool) -> Result<InitAction, String> {
    if check_only && args.len() == 1 {
        return Ok(InitAction::CheckConfig {
            config_path: String::from(DEFAULT_CONFIG_PATH),
        });
    }
    if args.len() != 2 || args[1].is_empty() {
        return Err(format!("init: {} requires a single config path", args[0]));
    }
    let config_path = args[1].clone();
    if check_only {
        return Ok(InitAction::CheckConfig { config_path });
    }
    Ok(InitAction::RunPid1 { config_path })
}

pub fn parse_power_args(applet: &str, args: &[String]) -> Result<PowerArgs, String> {
    let mut parsed = PowerArgs {
        force: false,
        no_sync: false,
        help: false,
    };
    for arg in args {
        parse_one_power_arg(applet, arg, &mut parsed)?;
    }
    Ok(parsed)
}

fn parse_one_power_arg(applet: &str, arg: &str, out: &mut PowerArgs) -> Result<(), String> {
    if arg == FLAG_HELP || arg == FLAG_HELP_SHORT {
        out.help = true;
        return Ok(());
    }
    if arg == FLAG_FORCE || arg == FLAG_FORCE_LONG {
        out.force = true;
        return Ok(());
    }
    if arg == FLAG_NO_SYNC || arg == FLAG_NO_SYNC_LONG {
        out.no_sync = true;
        return Ok(());
    }
    if arg.starts_with('-') && !arg.starts_with("--") && arg.len() > 2 {
        return parse_short_cluster(applet, &arg[1..], out);
    }
    Err(format!("{applet}: unsupported argument: {arg}"))
}

fn parse_short_cluster(applet: &str, cluster: &str, out: &mut PowerArgs) -> Result<(), String> {
    for ch in cluster.chars() {
        match ch {
            'f' => out.force = true,
            'n' => out.no_sync = true,
            'h' => out.help = true,
            _ => return Err(format!("{applet}: unsupported flag: -{ch}")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_multicall_basenames() {
        assert_eq!(resolve_applet("/sbin/init"), Some(Applet::Init));
        assert_eq!(resolve_applet("init.wasm"), Some(Applet::Init));
        assert_eq!(
            resolve_applet("/usr/bin/reboot"),
            Some(Applet::Power(PowerMode::Reboot))
        );
        assert_eq!(
            resolve_applet("/sbin/poweroff"),
            Some(Applet::Power(PowerMode::PowerOff))
        );
        assert_eq!(
            resolve_applet("halt"),
            Some(Applet::Power(PowerMode::Halt))
        );
        assert_eq!(resolve_applet("/usr/bin/sync"), Some(Applet::Sync));
        assert_eq!(resolve_applet("/usr/bin/other"), None);
    }

    #[test]
    fn parses_init_and_power_flags() {
        assert_eq!(
            parse_init_args(&[]),
            Ok(InitAction::RunPid1 {
                config_path: String::from(DEFAULT_CONFIG_PATH)
            })
        );
        assert_eq!(
            parse_init_args(&[String::from("--check-config")]),
            Ok(InitAction::CheckConfig {
                config_path: String::from(DEFAULT_CONFIG_PATH)
            })
        );
        assert_eq!(
            parse_init_args(&[
                String::from("--check-config"),
                String::from("/tmp/init.toml")
            ]),
            Ok(InitAction::CheckConfig {
                config_path: String::from("/tmp/init.toml")
            })
        );
        assert_eq!(
            parse_power_args("reboot", &[String::from("-fn")]),
            Ok(PowerArgs {
                force: true,
                no_sync: true,
                help: false
            })
        );
        assert!(parse_power_args("halt", &[String::from("--bad")]).is_err());
    }
}
