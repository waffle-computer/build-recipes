#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::panic))]
#![cfg_attr(not(target_os = "wasi"), allow(dead_code))]

mod dispatch;
mod json;
mod protocol;

#[cfg(target_os = "wasi")]
mod client;
#[cfg(target_os = "wasi")]
mod sys;

use std::ffi::OsString;
use std::process::ExitCode;

use crate::dispatch::{EXIT_OK, EXIT_USAGE, HostctlAction, resolve_action};

const VERSION_LINE: &str = concat!("waffle-hostctl ", env!("CARGO_PKG_VERSION"));

fn main() -> ExitCode {
    let Ok(raw_args) = std::env::args_os()
        .map(OsString::into_string)
        .collect::<Result<Vec<_>, _>>()
    else {
        eprintln!("hostctl: arguments must be valid UTF-8");
        return ExitCode::from(EXIT_USAGE as u8);
    };
    let argv0 = raw_args.first().map(String::as_str).unwrap_or("hostctl");
    let rest = if raw_args.len() > 1 {
        &raw_args[1..]
    } else {
        &[]
    };
    let code = match resolve_action(argv0, rest) {
        Ok(HostctlAction::Help) => {
            println!(
                "Usage: hostctl <{}> [args...]",
                dispatch::COMMANDS.join("|")
            );
            EXIT_OK
        }
        Ok(HostctlAction::Version) => {
            println!("{VERSION_LINE}");
            EXIT_OK
        }
        Ok(HostctlAction::Invoke { cmd, argv }) => invoke_platform(&cmd, &argv),
        Err(err) => {
            eprintln!("{err}");
            EXIT_USAGE
        }
    };
    ExitCode::from(code as u8)
}

#[cfg(target_os = "wasi")]
fn invoke_platform(cmd: &str, argv: &[String]) -> i32 {
    client::invoke_host(cmd, argv)
}

#[cfg(not(target_os = "wasi"))]
fn invoke_platform(cmd: &str, _argv: &[String]) -> i32 {
    eprintln!("{cmd}: requires wasm32-wasip1");
    dispatch::EXIT_ERR
}
