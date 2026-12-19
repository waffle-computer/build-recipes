//! NDJSON protocol codecs for `/run/init.sock` and `/run/waffle-host.sock` lifecycle.

use crate::config::{MAX_SHUTDOWN_TIMEOUT_MS, MIN_SHUTDOWN_TIMEOUT_MS};
use crate::dispatch::PowerMode;
use crate::json::{JsonValue, parse_json, write_json_string};

pub const MAX_IPC_FRAME_BYTES: usize = 16 * 1024;
pub const ROLE_INIT_LIFECYCLE: &str = "init-lifecycle";

const FIELD_CMD: &str = "cmd";
const FIELD_EVENT: &str = "event";
const FIELD_MODE: &str = "mode";
const FIELD_TIMEOUT_MS: &str = "timeout_ms";
const FIELD_TTY: &str = "tty";
const FIELD_GENERATION: &str = "generation";
const FIELD_OK: &str = "ok";
const FIELD_CONSOLE: &str = "console";

const CMD_STATUS: &str = "status";
const EVENT_OPEN_TTY: &str = "open-tty";
const EVENT_CLOSE_TTY: &str = "close-tty";
const EVENT_SHUTDOWN: &str = "shutdown";
const EVENT_TTY_STARTED: &str = "tty-started";
const EVENT_TTY_EXITED: &str = "tty-exited";
const EVENT_TTY_FAILED: &str = "tty-failed";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InitRequest {
    Shutdown {
        mode: PowerMode,
        timeout_ms: Option<u64>,
    },
    Status,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostLifecycleCommand {
    OpenTty {
        tty: String,
        generation: u64,
    },
    CloseTty {
        tty: String,
        generation: u64,
    },
    Shutdown {
        mode: PowerMode,
        timeout_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostHandshakeReply {
    pub console_tty: Option<String>,
    pub console_generation: u64,
}

pub fn parse_init_request(line: &str) -> Result<InitRequest, String> {
    if line.len() > MAX_IPC_FRAME_BYTES {
        return Err(String::from("frame exceeds 16 KiB limit"));
    }
    let value = parse_json(line)?;
    let cmd = value
        .field(FIELD_CMD)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| String::from("missing string field `cmd`"))?;
    if cmd == CMD_STATUS {
        return Ok(InitRequest::Status);
    }
    let Some(mode) = PowerMode::from_str(cmd) else {
        return Err(format!("unsupported init command `{cmd}`"));
    };
    let timeout_ms = parse_optional_timeout(&value)?;
    Ok(InitRequest::Shutdown { mode, timeout_ms })
}

pub fn parse_host_handshake(line: &str) -> Result<HostHandshakeReply, String> {
    let value = parse_json(line)?;
    if value.field(FIELD_OK).and_then(JsonValue::as_bool) != Some(true) {
        return Err(String::from("host lifecycle registration rejected"));
    }
    let Some(console) = value.field(FIELD_CONSOLE) else {
        return Ok(HostHandshakeReply {
            console_tty: None,
            console_generation: 0,
        });
    };
    let console_tty = console.field(FIELD_TTY).and_then(JsonValue::as_str).map(String::from);
    let console_generation = console
        .field(FIELD_GENERATION)
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    Ok(HostHandshakeReply {
        console_tty,
        console_generation,
    })
}

pub fn parse_host_command(line: &str) -> Result<HostLifecycleCommand, String> {
    if line.len() > MAX_IPC_FRAME_BYTES {
        return Err(String::from("host frame exceeds 16 KiB limit"));
    }
    let value = parse_json(line)?;
    let event = value
        .field(FIELD_EVENT)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| String::from("missing string field `event`"))?;
    match event {
        EVENT_OPEN_TTY => parse_tty_event(&value, true),
        EVENT_CLOSE_TTY => parse_tty_event(&value, false),
        EVENT_SHUTDOWN => parse_host_shutdown(&value),
        _ => Err(format!("unsupported host lifecycle event `{event}`")),
    }
}

fn parse_tty_event(value: &JsonValue, is_open: bool) -> Result<HostLifecycleCommand, String> {
    let tty = value
        .field(FIELD_TTY)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| String::from("missing string field `tty`"))?;
    if !tty.starts_with("/dev/") {
        return Err(format!("refusing non-device tty path `{tty}`"));
    }
    let generation = value
        .field(FIELD_GENERATION)
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| String::from("missing integer field `generation`"))?;
    if is_open {
        return Ok(HostLifecycleCommand::OpenTty {
            tty: String::from(tty),
            generation,
        });
    }
    Ok(HostLifecycleCommand::CloseTty {
        tty: String::from(tty),
        generation,
    })
}

fn parse_host_shutdown(value: &JsonValue) -> Result<HostLifecycleCommand, String> {
    let raw_mode = value
        .field(FIELD_MODE)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| String::from("missing string field `mode`"))?;
    let mode = PowerMode::from_str(raw_mode)
        .ok_or_else(|| format!("invalid shutdown mode `{raw_mode}`"))?;
    let timeout_ms = parse_optional_timeout(value)?;
    Ok(HostLifecycleCommand::Shutdown { mode, timeout_ms })
}

fn parse_optional_timeout(value: &JsonValue) -> Result<Option<u64>, String> {
    let Some(raw) = value.field(FIELD_TIMEOUT_MS) else {
        return Ok(None);
    };
    let ms = raw
        .as_u64()
        .ok_or_else(|| String::from("timeout_ms must be a non-negative integer"))?;
    Ok(Some(ms.clamp(MIN_SHUTDOWN_TIMEOUT_MS, MAX_SHUTDOWN_TIMEOUT_MS)))
}

pub fn encode_power_request(mode: PowerMode) -> String {
    format!("{{\"cmd\":\"{}\"}}\n", mode.as_str())
}

pub fn encode_ok_reply() -> String {
    String::from("{\"ok\":true}\n")
}

pub fn encode_status_reply(children: usize, shutting_down: bool) -> String {
    format!(
        "{{\"ok\":true,\"pid\":1,\"children\":{children},\"shutting_down\":{shutting_down}}}\n"
    )
}

pub fn encode_error_reply(error: &str) -> String {
    let mut out = String::from("{\"ok\":false,\"error\":");
    write_json_string(&mut out, error);
    out.push_str("}\n");
    out
}

pub fn encode_lifecycle_register() -> String {
    format!("{{\"role\":\"{ROLE_INIT_LIFECYCLE}\"}}\n")
}

pub fn encode_tty_started(tty: &str, generation: u64, pid: i32) -> String {
    let mut out = format!("{{\"event\":\"{EVENT_TTY_STARTED}\",\"tty\":");
    write_json_string(&mut out, tty);
    out.push_str(&format!(",\"generation\":{generation},\"pid\":{pid}}}\n"));
    out
}

pub fn encode_tty_exited(tty: &str, generation: u64, pid: i32, status: i32) -> String {
    let mut out = format!("{{\"event\":\"{EVENT_TTY_EXITED}\",\"tty\":");
    write_json_string(&mut out, tty);
    out.push_str(&format!(
        ",\"generation\":{generation},\"pid\":{pid},\"status\":{status}}}\n"
    ));
    out
}

/// Why a terminal could not start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TtyFailure {
    pub error: String,
    /// The failed system call's errno. `None` when no system call failed.
    pub errno: Option<i32>,
}

impl TtyFailure {
    pub fn without_errno(error: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            errno: None,
        }
    }

    pub fn from_syscall(call: &str, errno: i32) -> Self {
        Self {
            error: format!("{call} failed: errno={errno}"),
            errno: Some(errno),
        }
    }
}

pub fn encode_tty_failed(tty: &str, generation: u64, failure: &TtyFailure) -> String {
    let mut out = format!("{{\"event\":\"{EVENT_TTY_FAILED}\",\"tty\":");
    write_json_string(&mut out, tty);
    out.push_str(&format!(",\"generation\":{generation},\"error\":"));
    write_json_string(&mut out, &failure.error);
    if let Some(errno) = failure.errno {
        out.push_str(&format!(",\"errno\":{errno}"));
    }
    out.push_str("}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_init_sock_commands_and_rejects_unknown() {
        assert_eq!(
            parse_init_request(r#"{"cmd":"reboot"}"#),
            Ok(InitRequest::Shutdown {
                mode: PowerMode::Reboot,
                timeout_ms: None
            })
        );
        assert_eq!(
            parse_init_request(r#"{"cmd":"poweroff","timeout_ms":500}"#),
            Ok(InitRequest::Shutdown {
                mode: PowerMode::PowerOff,
                timeout_ms: Some(500)
            })
        );
        assert_eq!(
            parse_init_request(r#"{"cmd":"status"}"#),
            Ok(InitRequest::Status)
        );
        assert!(parse_init_request(r#"{"cmd":"spawn-tty"}"#).is_err());
    }

    #[test]
    fn parses_and_encodes_host_lifecycle_events() {
        assert_eq!(
            parse_host_handshake(
                r#"{"ok":true,"console":{"tty":"/dev/console","generation":7}}"#
            ),
            Ok(HostHandshakeReply {
                console_tty: Some(String::from("/dev/console")),
                console_generation: 7
            })
        );
        assert_eq!(
            parse_host_command(r#"{"event":"open-tty","tty":"/dev/pts/1","generation":9}"#),
            Ok(HostLifecycleCommand::OpenTty {
                tty: String::from("/dev/pts/1"),
                generation: 9
            })
        );
        assert_eq!(
            parse_host_command(r#"{"event":"close-tty","tty":"/dev/pts/1","generation":9}"#),
            Ok(HostLifecycleCommand::CloseTty {
                tty: String::from("/dev/pts/1"),
                generation: 9
            })
        );
        assert_eq!(
            parse_host_command(r#"{"event":"shutdown","mode":"halt","timeout_ms":1000}"#),
            Ok(HostLifecycleCommand::Shutdown {
                mode: PowerMode::Halt,
                timeout_ms: Some(1000)
            })
        );
        assert!(parse_host_command(r#"{"event":"open-tty","tty":"/etc/passwd","generation":1}"#).is_err());
        assert_eq!(
            encode_tty_started("/dev/pts/1", 9, 12),
            "{\"event\":\"tty-started\",\"tty\":\"/dev/pts/1\",\"generation\":9,\"pid\":12}\n"
        );
        assert_eq!(
            encode_tty_exited("/dev/pts/1", 9, 12, 0),
            "{\"event\":\"tty-exited\",\"tty\":\"/dev/pts/1\",\"generation\":9,\"pid\":12,\"status\":0}\n"
        );
    }

    #[test]
    fn encodes_the_errno_of_a_failed_system_call_next_to_its_text() {
        assert_eq!(
            encode_tty_failed("/dev/pts/1", 9, &TtyFailure::from_syscall("fork", 6)),
            "{\"event\":\"tty-failed\",\"tty\":\"/dev/pts/1\",\"generation\":9,\"error\":\"fork failed: errno=6\",\"errno\":6}\n"
        );
    }

    #[test]
    fn leaves_the_errno_out_when_no_system_call_failed() {
        assert_eq!(
            encode_tty_failed(
                "/dev/pts/1",
                9,
                &TtyFailure::without_errno("tty generation already closed")
            ),
            "{\"event\":\"tty-failed\",\"tty\":\"/dev/pts/1\",\"generation\":9,\"error\":\"tty generation already closed\"}\n"
        );
    }
}
