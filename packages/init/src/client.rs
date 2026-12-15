//! Client applets (`sync`, `reboot`, `poweroff`, `halt`) talking to PID 1 or kernel ABI.

use std::ffi::c_void;

use crate::dispatch::{
    DEFAULT_INIT_SOCK_PATH, ENV_INIT_SOCK, EXIT_ERR, EXIT_OK, PowerArgs, PowerMode,
};
use crate::json::{JsonValue, parse_json};
use crate::protocol::{MAX_IPC_FRAME_BYTES, encode_power_request};
use crate::sys::{
    self, ECONNREFUSED, EINTR, ENOENT, FD_STDERR, MSG_NOSIGNAL, PID_INIT, RB_AUTOBOOT,
    RB_HALT_SYSTEM, RB_POWER_OFF, SIGTERM, SIGUSR1, SIGUSR2,
};

const CLIENT_TIMEOUT_SECS: i64 = 5;

pub fn run_sync() -> i32 {
    unsafe {
        sys::sync();
    }
    EXIT_OK
}

pub fn run_power_applet(mode: PowerMode, args: PowerArgs) -> i32 {
    if args.force {
        return run_forced_reboot(mode, args.no_sync);
    }
    let sock_path =
        std::env::var(ENV_INIT_SOCK).unwrap_or_else(|_| String::from(DEFAULT_INIT_SOCK_PATH));
    match send_init_request(&sock_path, mode) {
        Ok(()) => EXIT_OK,
        Err(ClientError::SocketAbsent) => fallback_signal_pid1(mode),
        Err(ClientError::Message(msg)) => {
            let line = format!("{}: {msg}\n", mode.as_str());
            sys::write_best_effort(FD_STDERR, line.as_bytes());
            EXIT_ERR
        }
    }
}

fn run_forced_reboot(mode: PowerMode, no_sync: bool) -> i32 {
    if !no_sync {
        unsafe {
            sys::sync();
        }
    }
    let cmd = reboot_magic(mode);
    let rc = unsafe { sys::reboot(cmd) };
    if rc < 0 {
        let line = format!(
            "{}: reboot(2) failed: errno={}\n",
            mode.as_str(),
            sys::last_errno()
        );
        sys::write_best_effort(FD_STDERR, line.as_bytes());
        return EXIT_ERR;
    }
    EXIT_OK
}

pub fn reboot_magic(mode: PowerMode) -> i32 {
    match mode {
        PowerMode::Reboot => RB_AUTOBOOT,
        PowerMode::PowerOff => RB_POWER_OFF,
        PowerMode::Halt => RB_HALT_SYSTEM,
    }
}

fn fallback_signal_pid1(mode: PowerMode) -> i32 {
    let sig = match mode {
        PowerMode::Reboot => SIGTERM,
        PowerMode::PowerOff => SIGUSR2,
        PowerMode::Halt => SIGUSR1,
    };
    if unsafe { sys::kill(PID_INIT, sig) } < 0 {
        let line = format!(
            "{}: init socket absent and kill(1, {sig}) failed: errno={}\n",
            mode.as_str(),
            sys::last_errno()
        );
        sys::write_best_effort(FD_STDERR, line.as_bytes());
        return EXIT_ERR;
    }
    EXIT_OK
}

enum ClientError {
    SocketAbsent,
    Message(String),
}

fn send_init_request(sock_path: &str, mode: PowerMode) -> Result<(), ClientError> {
    let fd = match sys::connect_unix_blocking(sock_path, CLIENT_TIMEOUT_SECS) {
        Ok(fd) => fd,
        Err(err) if err == ENOENT || err == ECONNREFUSED => return Err(ClientError::SocketAbsent),
        Err(err) => {
            return Err(ClientError::Message(format!(
                "connect({sock_path}) failed: errno={err}"
            )));
        }
    };
    let result = send_and_read_reply(fd, mode);
    unsafe {
        sys::close(fd);
    }
    result
}

fn send_and_read_reply(fd: i32, mode: PowerMode) -> Result<(), ClientError> {
    let payload = encode_power_request(mode);
    send_all(fd, payload.as_bytes())?;
    let reply_line = read_line(fd)?;
    let parsed = parse_json(&reply_line)
        .map_err(|err| ClientError::Message(format!("invalid init reply: {err}")))?;
    if parsed.field("ok").and_then(JsonValue::as_bool) == Some(true) {
        return Ok(());
    }
    let err_msg = parsed
        .field("error")
        .and_then(JsonValue::as_str)
        .unwrap_or("request rejected by init");
    Err(ClientError::Message(String::from(err_msg)))
}

fn send_all(fd: i32, bytes: &[u8]) -> Result<(), ClientError> {
    let mut offset = 0usize;
    while offset < bytes.len() {
        let rc = unsafe {
            sys::send(
                fd,
                bytes[offset..].as_ptr().cast::<c_void>(),
                bytes.len() - offset,
                MSG_NOSIGNAL,
            )
        };
        if rc > 0 {
            offset += rc as usize;
            continue;
        }
        if rc < 0 && sys::last_errno() == EINTR {
            continue;
        }
        return Err(ClientError::Message(format!(
            "send failed: errno={}",
            sys::last_errno()
        )));
    }
    Ok(())
}

fn read_line(fd: i32) -> Result<String, ClientError> {
    let mut buf = Vec::with_capacity(256);
    let mut chunk = [0u8; 256];
    while buf.len() < MAX_IPC_FRAME_BYTES {
        let rc = unsafe { sys::recv(fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0) };
        if rc == 0 {
            break;
        }
        if rc < 0 {
            if sys::last_errno() == EINTR {
                continue;
            }
            return Err(ClientError::Message(format!(
                "recv failed: errno={}",
                sys::last_errno()
            )));
        }
        buf.extend_from_slice(&chunk[..rc as usize]);
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            buf.truncate(pos);
            break;
        }
    }
    String::from_utf8(buf).map_err(|_| ClientError::Message(String::from("non-UTF-8 reply")))
}
