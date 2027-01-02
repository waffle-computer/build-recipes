//! Streaming NDJSON client over `/run/waffle-host.sock` with `SIGINT` cancellation.

use std::ffi::c_void;
use std::sync::atomic::{AtomicI32, Ordering};

use crate::dispatch::{DEFAULT_HOST_SOCK_PATH, ENV_HOST_SOCK, EXIT_ERR};
use crate::protocol::{
    HostFrame, MAX_HOSTCTL_FRAME_BYTES, encode_cancel, encode_request, parse_host_frame,
};
use crate::sys::{
    self, EAGAIN, EBADF, ECONNREFUSED, EINTR, ENOENT, EPIPE, FD_STDERR, FD_STDOUT, MSG_NOSIGNAL,
    POLLERR, POLLHUP, POLLIN, POLLNVAL, POLLOUT, PollFd, SHUT_WR, SIG_IGN, SIGINT, SIGPIPE,
    SIGTERM,
};

const SIGNAL_EXIT_BASE: i32 = 128;

static CANCEL_PIPE_WR: AtomicI32 = AtomicI32::new(-1);

extern "C" fn cancel_trampoline(sig: i32) {
    let fd = CANCEL_PIPE_WR.load(Ordering::Relaxed);
    if fd < 0 {
        return;
    }
    let byte = sig as u8;
    unsafe {
        let _ = sys::write(fd, (&byte as *const u8).cast::<c_void>(), 1);
    }
}

enum WriteOutcome {
    Ok,
    BrokenPipe,
    Cancelled(i32),
    Err(i32),
}

pub fn invoke_host(cmd: &str, argv: &[String]) -> i32 {
    let cwd = match std::env::current_dir() {
        Ok(path) => path,
        Err(err) => {
            write_stderr(&format!("{cmd}: cannot read working directory: {err}\n"));
            return EXIT_ERR;
        }
    };
    let request = match encode_request(cmd, argv, &cwd) {
        Ok(req) => req,
        Err(err) => {
            write_stderr(&format!("{cmd}: {err}\n"));
            return EXIT_ERR;
        }
    };
    if let Err(err) = sys::install_signal_handler(SIGPIPE, SIG_IGN) {
        write_stderr(&format!("{cmd}: sigaction(SIGPIPE) failed: errno={err}\n"));
        return EXIT_ERR;
    }
    let sock_path =
        std::env::var(ENV_HOST_SOCK).unwrap_or_else(|_| String::from(DEFAULT_HOST_SOCK_PATH));
    let fd = match sys::connect_unix(&sock_path) {
        Ok(fd) => fd,
        Err(err) if err == ENOENT || err == ECONNREFUSED => {
            write_stderr(&format!(
                "{cmd}: host control socket unavailable ({sock_path})\n"
            ));
            return EXIT_ERR;
        }
        Err(err) => {
            write_stderr(&format!("{cmd}: connect({sock_path}) failed: errno={err}\n"));
            return EXIT_ERR;
        }
    };
    let code = run_connected_session(cmd, fd, request.as_bytes());
    unsafe {
        sys::close(fd);
    }
    code
}

fn run_connected_session(cmd: &str, sock_fd: i32, request: &[u8]) -> i32 {
    let (pipe_rd, pipe_wr) = match setup_cancel_pipe() {
        Ok(pair) => pair,
        Err(err) => {
            write_stderr(&format!("{cmd}: failed to set up signal pipe: errno={err}\n"));
            return EXIT_ERR;
        }
    };
    let result = exchange_frames(cmd, sock_fd, pipe_rd, request);
    CANCEL_PIPE_WR.store(-1, Ordering::Release);
    unsafe {
        sys::close(pipe_rd);
        sys::close(pipe_wr);
    }
    result
}

fn setup_cancel_pipe() -> Result<(i32, i32), i32> {
    let (rd, wr) = sys::make_cloexec_pipe()?;
    CANCEL_PIPE_WR.store(wr, Ordering::Release);
    let handler = cancel_trampoline as *const () as usize;
    sys::install_signal_handler(SIGINT, handler)?;
    sys::install_signal_handler(SIGTERM, handler)?;
    Ok((rd, wr))
}

fn exchange_frames(cmd: &str, sock_fd: i32, pipe_rd: i32, request: &[u8]) -> i32 {
    match send_all_interruptible(sock_fd, request, pipe_rd) {
        WriteOutcome::Ok => {}
        WriteOutcome::Cancelled(sig) => {
            send_cancel_and_shutdown(sock_fd);
            return SIGNAL_EXIT_BASE + sig;
        }
        WriteOutcome::BrokenPipe => {
            write_stderr(&format!("{cmd}: failed to send request: errno={EPIPE}\n"));
            return EXIT_ERR;
        }
        WriteOutcome::Err(err) => {
            write_stderr(&format!("{cmd}: failed to send request: errno={err}\n"));
            return EXIT_ERR;
        }
    }
    if let Err(err) = sys::set_nonblock(sock_fd) {
        write_stderr(&format!("{cmd}: fcntl(O_NONBLOCK) failed: errno={err}\n"));
        return EXIT_ERR;
    }
    let mut in_buf = Vec::with_capacity(1024);
    loop {
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            send_cancel_and_shutdown(sock_fd);
            return SIGNAL_EXIT_BASE + sig;
        }
        let mut pfds = [
            PollFd {
                fd: pipe_rd,
                events: POLLIN,
                revents: 0,
            },
            PollFd {
                fd: sock_fd,
                events: POLLIN,
                revents: 0,
            },
        ];
        let rc = unsafe { sys::poll(pfds.as_mut_ptr(), pfds.len(), -1) };
        if rc < 0 && sys::last_errno() != EINTR {
            write_stderr(&format!("{cmd}: poll failed: errno={}\n", sys::last_errno()));
            return EXIT_ERR;
        }
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            send_cancel_and_shutdown(sock_fd);
            return SIGNAL_EXIT_BASE + sig;
        }
        if (pfds[1].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) == 0 {
            continue;
        }
        if let Some(code) = drain_host_socket(cmd, sock_fd, pipe_rd, &mut in_buf) {
            return code;
        }
    }
}

fn read_cancel_signal(pipe_rd: i32) -> Option<i32> {
    let mut byte = [0u8; 16];
    let rc = unsafe { sys::read(pipe_rd, byte.as_mut_ptr().cast::<c_void>(), byte.len()) };
    if rc > 0 { Some(byte[0] as i32) } else { None }
}

fn send_cancel_and_shutdown(sock_fd: i32) {
    let cancel = encode_cancel().as_bytes();
    unsafe {
        let _ = sys::send(
            sock_fd,
            cancel.as_ptr().cast::<c_void>(),
            cancel.len(),
            MSG_NOSIGNAL,
        );
        let _ = sys::shutdown(sock_fd, SHUT_WR);
    }
}

enum RecvStep {
    Continue,
    WaitAgain,
    Exit(i32),
}

fn drain_host_socket(
    cmd: &str,
    sock_fd: i32,
    pipe_rd: i32,
    in_buf: &mut Vec<u8>,
) -> Option<i32> {
    let mut chunk = [0u8; 4096];
    loop {
        match step_host_recv(cmd, sock_fd, pipe_rd, in_buf, &mut chunk) {
            RecvStep::Continue => {}
            RecvStep::WaitAgain => return None,
            RecvStep::Exit(code) => return Some(code),
        }
    }
}

fn step_host_recv(
    cmd: &str,
    sock_fd: i32,
    pipe_rd: i32,
    in_buf: &mut Vec<u8>,
    chunk: &mut [u8],
) -> RecvStep {
    if let Some(sig) = read_cancel_signal(pipe_rd) {
        send_cancel_and_shutdown(sock_fd);
        return RecvStep::Exit(SIGNAL_EXIT_BASE + sig);
    }
    let rc = unsafe { sys::recv(sock_fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0) };
    if rc > 0 {
        return handle_host_socket_chunk(cmd, sock_fd, pipe_rd, in_buf, &chunk[..rc as usize]);
    }
    if rc == 0 {
        return RecvStep::Exit(handle_host_socket_eof(cmd, sock_fd, pipe_rd, in_buf));
    }
    let err = sys::last_errno();
    if err == EAGAIN {
        return RecvStep::WaitAgain;
    }
    if err == EINTR {
        return RecvStep::Continue;
    }
    write_stderr(&format!("{cmd}: recv failed: errno={err}\n"));
    RecvStep::Exit(EXIT_ERR)
}

fn handle_host_socket_chunk(
    cmd: &str,
    sock_fd: i32,
    pipe_rd: i32,
    in_buf: &mut Vec<u8>,
    bytes: &[u8],
) -> RecvStep {
    in_buf.extend_from_slice(bytes);
    if let Some(code) = consume_complete_lines(cmd, sock_fd, pipe_rd, in_buf) {
        return RecvStep::Exit(code);
    }
    if in_buf.len() > MAX_HOSTCTL_FRAME_BYTES * 2 {
        write_stderr(&format!("{cmd}: host frame exceeded 64 KiB limit\n"));
        return RecvStep::Exit(EXIT_ERR);
    }
    RecvStep::Continue
}

fn handle_host_socket_eof(cmd: &str, sock_fd: i32, pipe_rd: i32, in_buf: &mut Vec<u8>) -> i32 {
    if let Some(code) = consume_trailing_line(cmd, sock_fd, pipe_rd, in_buf) {
        return code;
    }
    write_stderr(&format!("{cmd}: host closed connection before exit\n"));
    EXIT_ERR
}

fn consume_complete_lines(
    cmd: &str,
    sock_fd: i32,
    pipe_rd: i32,
    in_buf: &mut Vec<u8>,
) -> Option<i32> {
    while let Some(pos) = in_buf.iter().position(|&b| b == b'\n') {
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            send_cancel_and_shutdown(sock_fd);
            return Some(SIGNAL_EXIT_BASE + sig);
        }
        let raw: Vec<u8> = in_buf.drain(..=pos).collect();
        if let Some(code) = process_raw_line(cmd, sock_fd, pipe_rd, &raw[..pos]) {
            return Some(code);
        }
    }
    None
}

fn consume_trailing_line(
    cmd: &str,
    sock_fd: i32,
    pipe_rd: i32,
    in_buf: &mut Vec<u8>,
) -> Option<i32> {
    if in_buf.is_empty() {
        return None;
    }
    if let Some(sig) = read_cancel_signal(pipe_rd) {
        send_cancel_and_shutdown(sock_fd);
        return Some(SIGNAL_EXIT_BASE + sig);
    }
    let raw = std::mem::take(in_buf);
    process_raw_line(cmd, sock_fd, pipe_rd, &raw)
}

fn process_raw_line(cmd: &str, sock_fd: i32, pipe_rd: i32, raw: &[u8]) -> Option<i32> {
    if let Some(sig) = read_cancel_signal(pipe_rd) {
        send_cancel_and_shutdown(sock_fd);
        return Some(SIGNAL_EXIT_BASE + sig);
    }
    let Ok(line) = std::str::from_utf8(raw) else {
        write_stderr(&format!("{cmd}: invalid UTF-8 frame from host\n"));
        return Some(EXIT_ERR);
    };
    if line.trim().is_empty() {
        return None;
    }
    match parse_host_frame(line) {
        Ok(HostFrame::Stdout(data)) => {
            stream_output(cmd, sock_fd, FD_STDOUT, data.as_bytes(), pipe_rd)
        }
        Ok(HostFrame::Stderr(data)) => {
            stream_output(cmd, sock_fd, FD_STDERR, data.as_bytes(), pipe_rd)
        }
        Ok(HostFrame::Exit(code)) => {
            if let Some(sig) = read_cancel_signal(pipe_rd) {
                send_cancel_and_shutdown(sock_fd);
                return Some(SIGNAL_EXIT_BASE + sig);
            }
            Some(code)
        }
        Ok(HostFrame::Error { message, code }) => {
            let formatted = if message.ends_with('\n') {
                message
            } else {
                format!("{cmd}: {message}\n")
            };
            if let Some(exit_code) =
                stream_output(cmd, sock_fd, FD_STDERR, formatted.as_bytes(), pipe_rd)
            {
                return Some(exit_code);
            }
            Some(code)
        }
        Err(err) => {
            write_stderr(&format!("{cmd}: invalid host response: {err}\n"));
            Some(EXIT_ERR)
        }
    }
}

fn stream_output(
    cmd: &str,
    sock_fd: i32,
    fd: i32,
    bytes: &[u8],
    pipe_rd: i32,
) -> Option<i32> {
    match write_interruptible(fd, bytes, pipe_rd) {
        WriteOutcome::Ok => None,
        WriteOutcome::Cancelled(sig) => {
            send_cancel_and_shutdown(sock_fd);
            Some(SIGNAL_EXIT_BASE + sig)
        }
        WriteOutcome::BrokenPipe => {
            send_cancel_and_shutdown(sock_fd);
            Some(SIGNAL_EXIT_BASE + SIGPIPE)
        }
        WriteOutcome::Err(err) => {
            send_cancel_and_shutdown(sock_fd);
            if fd != FD_STDERR {
                write_stderr(&format!("{cmd}: write failed: errno={err}\n"));
            }
            Some(EXIT_ERR)
        }
    }
}

fn write_interruptible(fd: i32, bytes: &[u8], pipe_rd: i32) -> WriteOutcome {
    let mut offset = 0usize;
    while offset < bytes.len() {
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            return WriteOutcome::Cancelled(sig);
        }
        if let Some(outcome) = wait_writable_or_cancel(fd, pipe_rd) {
            return outcome;
        }
        let rc = unsafe {
            sys::write(
                fd,
                bytes[offset..].as_ptr().cast::<c_void>(),
                bytes.len() - offset,
            )
        };
        if rc > 0 {
            offset += rc as usize;
            continue;
        }
        if let Some(outcome) = classify_write_failure(rc, pipe_rd) {
            return outcome;
        }
    }
    WriteOutcome::Ok
}

fn wait_writable_or_cancel(fd: i32, pipe_rd: i32) -> Option<WriteOutcome> {
    loop {
        let mut pfds = [
            PollFd {
                fd: pipe_rd,
                events: POLLIN,
                revents: 0,
            },
            PollFd {
                fd,
                events: POLLOUT,
                revents: 0,
            },
        ];
        let rc = unsafe { sys::poll(pfds.as_mut_ptr(), pfds.len(), -1) };
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            return Some(WriteOutcome::Cancelled(sig));
        }
        if rc < 0 {
            let err = sys::last_errno();
            if err == EINTR {
                continue;
            }
            return Some(WriteOutcome::Err(err));
        }
        if (pfds[1].revents & POLLNVAL) != 0 {
            return Some(WriteOutcome::Err(EBADF));
        }
        if (pfds[1].revents & (POLLOUT | POLLERR | POLLHUP)) != 0 {
            return None;
        }
    }
}

fn classify_write_failure(rc: isize, pipe_rd: i32) -> Option<WriteOutcome> {
    if rc == 0 {
        return Some(WriteOutcome::BrokenPipe);
    }
    let err = sys::last_errno();
    if err == EINTR {
        return read_cancel_signal(pipe_rd).map(WriteOutcome::Cancelled);
    }
    if err == EAGAIN {
        return None;
    }
    if err == EPIPE {
        return Some(WriteOutcome::BrokenPipe);
    }
    Some(WriteOutcome::Err(err))
}

fn send_all_interruptible(fd: i32, bytes: &[u8], pipe_rd: i32) -> WriteOutcome {
    let mut offset = 0usize;
    while offset < bytes.len() {
        if let Some(sig) = read_cancel_signal(pipe_rd) {
            return WriteOutcome::Cancelled(sig);
        }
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
        if let Some(outcome) = classify_write_failure(rc, pipe_rd) {
            return outcome;
        }
    }
    WriteOutcome::Ok
}

fn write_stderr(text: &str) {
    let _ = sys::write_all(FD_STDERR, text.as_bytes());
}
