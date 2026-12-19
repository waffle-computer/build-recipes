#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::panic))]
#![cfg_attr(not(target_os = "wasi"), allow(dead_code))]

mod config;
mod dispatch;
mod json;
mod processes;
mod protocol;

#[cfg(target_os = "wasi")]
mod client;
#[cfg(target_os = "wasi")]
mod pid1;
#[cfg(target_os = "wasi")]
mod sys;

use std::fs;
use std::process::ExitCode;

use crate::config::parse_init_toml;
use crate::dispatch::{
    Applet, EXIT_ERR, EXIT_OK, EXIT_USAGE, InitAction, PowerMode, parse_init_args,
    parse_power_args, resolve_applet,
};

const VERSION_LINE: &str = concat!("waffle-init ", env!("CARGO_PKG_VERSION"));

fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().collect();
    let argv0 = raw_args.first().map(String::as_str).unwrap_or("init");
    let rest = if raw_args.len() > 1 {
        &raw_args[1..]
    } else {
        &[]
    };
    let code = match resolve_applet(argv0) {
        Some(Applet::Init) => run_init_applet(rest),
        Some(Applet::Power(mode)) => run_power_cli(mode, rest),
        Some(Applet::Sync) => run_sync_cli(rest),
        None => {
            eprintln!("init: unknown applet `{argv0}`");
            EXIT_USAGE
        }
    };
    ExitCode::from(code as u8)
}

fn run_init_applet(args: &[String]) -> i32 {
    let action = match parse_init_args(args) {
        Ok(action) => action,
        Err(err) => {
            eprintln!("{err}");
            return EXIT_USAGE;
        }
    };
    match action {
        InitAction::Help => {
            println!("Usage: init [--check-config [path]] [--config path] [--version]");
            EXIT_OK
        }
        InitAction::Version => {
            println!("{VERSION_LINE}");
            EXIT_OK
        }
        InitAction::CheckConfig { config_path } => check_config_file(&config_path),
        InitAction::RunPid1 { config_path } => run_pid1_platform(&config_path),
    }
}

fn check_config_file(path: &str) -> i32 {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) => {
            eprintln!("init: cannot read {path}: {err}");
            return EXIT_ERR;
        }
    };
    match parse_init_toml(&raw) {
        Ok(_) => EXIT_OK,
        Err(err) => {
            eprintln!("init: {path}: {err}");
            EXIT_ERR
        }
    }
}

fn run_power_cli(mode: PowerMode, args: &[String]) -> i32 {
    let parsed = match parse_power_args(mode.as_str(), args) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("{err}");
            return EXIT_USAGE;
        }
    };
    if parsed.help {
        println!("Usage: {} [-f|--force] [-n|--no-sync]", mode.as_str());
        return EXIT_OK;
    }
    run_power_platform(mode, parsed)
}

fn run_sync_cli(args: &[String]) -> i32 {
    if !args.is_empty() {
        if args.len() == 1 && (args[0] == "-h" || args[0] == "--help") {
            println!("Usage: sync");
            return EXIT_OK;
        }
        eprintln!("sync: unsupported argument: {}", args[0]);
        return EXIT_USAGE;
    }
    run_sync_platform()
}

#[cfg(target_os = "wasi")]
fn run_pid1_platform(config_path: &str) -> i32 {
    pid1::run_pid1(config_path)
}

#[cfg(not(target_os = "wasi"))]
fn run_pid1_platform(_config_path: &str) -> i32 {
    eprintln!("init: PID 1 runtime requires wasm32-wasip1");
    EXIT_ERR
}

#[cfg(target_os = "wasi")]
fn run_power_platform(mode: PowerMode, args: dispatch::PowerArgs) -> i32 {
    client::run_power_applet(mode, args)
}

#[cfg(not(target_os = "wasi"))]
fn run_power_platform(mode: PowerMode, _args: dispatch::PowerArgs) -> i32 {
    eprintln!("{}: requires wasm32-wasip1", mode.as_str());
    EXIT_ERR
}

#[cfg(target_os = "wasi")]
fn run_sync_platform() -> i32 {
    client::run_sync()
}

#[cfg(not(target_os = "wasi"))]
fn run_sync_platform() -> i32 {
    eprintln!("sync: requires wasm32-wasip1");
    EXIT_ERR
}
