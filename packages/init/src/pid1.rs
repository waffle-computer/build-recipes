//! PID 1 supervisor: `/etc/init.toml`, signal self-pipe, `/run/init.sock`,
//! optional `/run/waffle-host.sock` lifecycle channel, continuation-fork TTY supervision,
//! orphan reaping, and ordered shutdown (`SIGTERM` -> `SIGHUP` to idle shells ->
//! `SIGKILL` -> `sync` -> `reboot`).

use std::ffi::{CString, c_char, c_void};
use std::fs;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use crate::client::reboot_magic;
use crate::config::{InitConfig, parse_init_toml};
use crate::dispatch::{
    DEFAULT_HOST_SOCK_PATH, DEFAULT_INIT_SOCK_PATH, ENV_HOST_SOCK, ENV_INIT_SOCK, EXIT_ERR,
    EXIT_EXEC_FAILED, EXIT_OK, PowerMode,
};
use crate::processes::{HangupTimer, RunningProcess, running_processes, runs_interactive_shell};
use crate::protocol::{
    HostLifecycleCommand, InitRequest, MAX_IPC_FRAME_BYTES, TtyFailure, encode_error_reply,
    encode_lifecycle_register, encode_ok_reply, encode_status_reply, encode_tty_exited,
    encode_tty_failed, encode_tty_started, parse_host_command, parse_host_handshake,
    parse_init_request,
};
use crate::sys::{
    self, EAGAIN, ECHILD, EINTR, ENOENT, ENXIO, ESRCH, FD_STDERR, FD_STDIN, FD_STDOUT,
    MSG_NOSIGNAL, O_RDWR, PID_INIT, POLLERR, POLLHUP, POLLIN, POLLNVAL, POLLOUT, PollFd,
    SA_RESTART, SIG_DFL, SIG_IGN, SIG_SETMASK, SIGCHLD, SIGCONT, SIGHUP, SIGINT, SIGKILL, SIGPIPE,
    SIGTERM, SIGTTIN, SIGTTOU, SIGUSR1, SIGUSR2, SOCK_CLOEXEC, SOCK_NONBLOCK, SigSet, TIOCSCTTY, WNOHANG,
};

const DEV_CONSOLE: &str = "/dev/console";
const PROC_OSRELEASE: &str = "/proc/sys/kernel/osrelease";
const PROC_UPTIME: &str = "/proc/uptime";

const MAX_INIT_CLIENTS: usize = 16;
const MAX_HOST_OUTBUF_BYTES: usize = 64 * 1024;
const MAX_CLOSED_TTYS: usize = 128;
const MAX_MOTD_BYTES: usize = 16 * 1024;
const CLIENT_DEADLINE_SECS: u64 = 5;
const HOST_OUTBUF_STALL_SECS: u64 = 5;
const HOST_HANDSHAKE_TIMEOUT_SECS: i64 = 2;
const CLOSE_TTY_ESCALATION_MS: u64 = 500;
const SIGKILL_DRAIN_MS: u64 = 250;
const POLL_IDLE_MS: i32 = 250;
const SHUTDOWN_POLL_SLICE_MS: i32 = 50;

const CHILD_STAGE_SETSID: u32 = 1;
const CHILD_STAGE_OPEN_TTY: u32 = 2;
const CHILD_STAGE_TIOCSCTTY: u32 = 3;
const CHILD_STAGE_DUP2: u32 = 4;
const CHILD_STAGE_CHDIR: u32 = 5;
const CHILD_STAGE_EXEC: u32 = 6;
const CHILD_EXEC_ERROR_BYTES: usize = 8;

static SELF_PIPE_WR: AtomicI32 = AtomicI32::new(-1);

extern "C" fn signal_trampoline(sig: i32) {
    let fd = SELF_PIPE_WR.load(Ordering::Relaxed);
    if fd < 0 {
        return;
    }
    let byte = sig as u8;
    unsafe {
        let _ = sys::write(fd, (&byte as *const u8).cast::<c_void>(), 1);
    }
}

struct ManagedTty {
    pid: i32,
    tty: String,
    generation: u64,
    primary: bool,
    closing: bool,
    kill_deadline: Option<Instant>,
}

struct InitClient {
    fd: i32,
    deadline: Instant,
    in_buf: Vec<u8>,
    out_buf: Vec<u8>,
    out_pos: usize,
    request_done: bool,
}

struct HostChannel {
    fd: i32,
    in_buf: Vec<u8>,
    out_buf: Vec<u8>,
    out_pos: usize,
    out_stalled_since: Option<Instant>,
    write_closed: bool,
}

enum HostRecvStep {
    Continue,
    WaitAgain,
    Closed,
}

struct Supervisor {
    config: InitConfig,
    init_sock_path: String,
    pipe_rd: i32,
    pipe_wr: i32,
    listener_fd: i32,
    host: Option<HostChannel>,
    clients: Vec<InitClient>,
    ttys: Vec<ManagedTty>,
    primary_tty: String,
    primary_generation: u64,
    primary_closed: bool,
    closed_ttys: Vec<(String, u64)>,
    pending_shutdown: Option<(PowerMode, u64)>,
}

struct ChildExecFailure {
    stage: u32,
    /// `None` when the child's report was cut short.
    errno: Option<i32>,
}

pub fn run_pid1(config_path: &str) -> i32 {
    let pid = unsafe { sys::getpid() };
    if pid != PID_INIT {
        let msg = format!("init: must be run as PID 1 (current pid={pid})\n");
        sys::write_best_effort(FD_STDERR, msg.as_bytes());
        return EXIT_ERR;
    }
    let config = load_config_or_fallback(config_path);
    print_boot_banner();
    let Ok((pipe_rd, pipe_wr)) = setup_signals_and_self_pipe() else {
        sys::write_best_effort(FD_STDERR, b"init: failed to initialize signal self-pipe\n");
        return EXIT_ERR;
    };
    let init_sock_path =
        std::env::var(ENV_INIT_SOCK).unwrap_or_else(|_| String::from(DEFAULT_INIT_SOCK_PATH));
    let listener_fd = match sys::bind_unix_listener(&init_sock_path) {
        Ok(fd) => fd,
        Err(err) => {
            let line = format!("init: warning: {err}\n");
            sys::write_best_effort(FD_STDERR, line.as_bytes());
            -1
        }
    };
    let host_sock_path =
        std::env::var(ENV_HOST_SOCK).unwrap_or_else(|_| String::from(DEFAULT_HOST_SOCK_PATH));
    let (host, console_tty, console_gen) = connect_host_lifecycle(&host_sock_path);

    let mut sup = Supervisor {
        config,
        init_sock_path,
        pipe_rd,
        pipe_wr,
        listener_fd,
        host,
        clients: Vec::new(),
        ttys: Vec::new(),
        primary_tty: console_tty.clone(),
        primary_generation: console_gen,
        primary_closed: false,
        closed_ttys: Vec::new(),
        pending_shutdown: None,
    };
    sup.spawn_console(&console_tty, console_gen, true);
    sup.event_loop();
    EXIT_OK
}

fn load_config_or_fallback(path: &str) -> InitConfig {
    let Ok(raw) = fs::read_to_string(path) else {
        return InitConfig::fallback();
    };
    match parse_init_toml(&raw) {
        Ok(cfg) => cfg,
        Err(err) => {
            let msg = format!("init: invalid {path} ({err}); using fallback /bin/sh\n");
            sys::write_best_effort(FD_STDOUT, msg.as_bytes());
            InitConfig::fallback()
        }
    }
}

fn print_boot_banner() {
    let release = fs::read_to_string(PROC_OSRELEASE)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| String::from("waffle"));
    let uptime = fs::read_to_string(PROC_UPTIME)
        .ok()
        .and_then(|s| s.split_whitespace().next().map(String::from))
        .unwrap_or_else(|| String::from("0.00"));
    let cpus = sys::nprocessors_online();
    let line = format!("waffle init: kernel {release} ({cpus} cpu, up {uptime}s)\n");
    sys::write_best_effort(FD_STDOUT, line.as_bytes());
}

fn setup_signals_and_self_pipe() -> Result<(i32, i32), i32> {
    sys::install_signal_handler(SIGPIPE, SIG_IGN, 0)?;
    let (rd, wr) = sys::make_cloexec_pipe()?;
    SELF_PIPE_WR.store(wr, Ordering::Release);
    let handler = signal_trampoline as *const () as usize;
    for sig in [SIGCHLD, SIGTERM, SIGINT, SIGUSR1, SIGUSR2] {
        sys::install_signal_handler(sig, handler, SA_RESTART)?;
    }
    Ok((rd, wr))
}

fn connect_host_lifecycle(path: &str) -> (Option<HostChannel>, String, u64) {
    let default_tty = String::from(DEV_CONSOLE);
    let Ok(fd) = sys::connect_unix_blocking(path, HOST_HANDSHAKE_TIMEOUT_SECS) else {
        return (None, default_tty, 0);
    };
    let reg = encode_lifecycle_register();
    if !send_blocking_line(fd, reg.as_bytes()) {
        unsafe {
            sys::close(fd);
        }
        return (None, default_tty, 0);
    }
    let Some((reply_line, leftover)) = recv_handshake_line(fd) else {
        unsafe {
            sys::close(fd);
        }
        return (None, default_tty, 0);
    };
    let Ok(reply) = parse_host_handshake(&reply_line) else {
        unsafe {
            sys::close(fd);
        }
        return (None, default_tty, 0);
    };
    if sys::set_nonblock(fd).is_err() {
        unsafe {
            sys::close(fd);
        }
        return (None, default_tty, 0);
    }
    let tty = reply.console_tty.unwrap_or(default_tty);
    let channel = HostChannel {
        fd,
        in_buf: leftover,
        out_buf: Vec::new(),
        out_pos: 0,
        out_stalled_since: None,
        write_closed: false,
    };
    (Some(channel), tty, reply.console_generation)
}

fn send_blocking_line(fd: i32, bytes: &[u8]) -> bool {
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
        return false;
    }
    true
}

fn recv_handshake_line(fd: i32) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(256);
    let mut chunk = [0u8; 256];
    while buf.len() < MAX_IPC_FRAME_BYTES {
        let rc = unsafe { sys::recv(fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0) };
        if rc == 0 {
            return None;
        }
        if rc < 0 {
            if sys::last_errno() == EINTR {
                continue;
            }
            return None;
        }
        buf.extend_from_slice(&chunk[..rc as usize]);
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let leftover = buf[pos + 1..].to_vec();
            let line = String::from_utf8(buf[..pos].to_vec()).ok()?;
            return Some((line, leftover));
        }
    }
    None
}

impl Supervisor {
    fn event_loop(&mut self) {
        self.process_host_buffered_lines();
        loop {
            if let Some((mode, timeout_ms)) = self.pending_shutdown.take() {
                self.execute_shutdown(mode, timeout_ms);
                return;
            }
            self.reap_children();
            self.check_close_deadlines();
            self.expire_stale_clients();
            self.expire_stalled_host_output();
            self.reap_closed_host_channel();
            let timeout_ms = self.next_poll_timeout_ms();
            let mut pfds = self.build_pollfds();
            let rc = unsafe { sys::poll(pfds.as_mut_ptr(), pfds.len(), timeout_ms) };
            if rc < 0 && sys::last_errno() != EINTR {
                continue;
            }
            self.handle_poll_events(&pfds);
        }
    }

    fn next_poll_timeout_ms(&self) -> i32 {
        let now = Instant::now();
        let mut best = Duration::from_millis(POLL_IDLE_MS as u64);
        for tty in &self.ttys {
            if let Some(dl) = tty.kill_deadline {
                best = best.min(dl.saturating_duration_since(now));
            }
        }
        for client in &self.clients {
            best = best.min(client.deadline.saturating_duration_since(now));
        }
        if let Some(host) = &self.host
            && let Some(since) = host.out_stalled_since
        {
            let dl = since + Duration::from_secs(HOST_OUTBUF_STALL_SECS);
            best = best.min(dl.saturating_duration_since(now));
        }
        best.as_millis().min(POLL_IDLE_MS as u128) as i32
    }

    fn build_pollfds(&self) -> Vec<PollFd> {
        let mut pfds = Vec::with_capacity(2 + self.clients.len() + usize::from(self.host.is_some()));
        pfds.push(PollFd {
            fd: self.pipe_rd,
            events: POLLIN,
            revents: 0,
        });
        if self.listener_fd >= 0 {
            pfds.push(PollFd {
                fd: self.listener_fd,
                events: POLLIN,
                revents: 0,
            });
        }
        if let Some(host) = &self.host {
            let mut events = POLLIN;
            if !host.write_closed && host.out_pos < host.out_buf.len() {
                events |= POLLOUT;
            }
            pfds.push(PollFd {
                fd: host.fd,
                events,
                revents: 0,
            });
        }
        for client in &self.clients {
            let events = if client.request_done { POLLOUT } else { POLLIN };
            pfds.push(PollFd {
                fd: client.fd,
                events,
                revents: 0,
            });
        }
        pfds
    }

    fn handle_poll_events(&mut self, pfds: &[PollFd]) {
        let self_pipe_revents = pfds.first().map_or(0, |p| p.revents);
        let mut idx = usize::from(!pfds.is_empty());
        let listener_revents = if self.listener_fd >= 0 {
            let rev = pfds.get(idx).map_or(0, |p| p.revents);
            idx += 1;
            rev
        } else {
            0
        };
        let host_revents = if self.host.is_some() {
            let rev = pfds.get(idx).map_or(0, |p| p.revents);
            idx += 1;
            rev
        } else {
            0
        };
        // Process host lifecycle commands (e.g. `close-tty`, `shutdown`) before
        // `SIGCHLD` reaping so intentional close markers win same-wakeup races.
        if self.host.is_some() && host_revents != 0 {
            self.service_host_channel(host_revents);
        }
        if (self_pipe_revents & POLLIN) != 0 {
            self.drain_self_pipe();
        }
        if self.listener_fd >= 0 && (listener_revents & POLLIN) != 0 {
            self.accept_init_clients();
        }
        self.service_init_clients(&pfds[idx..]);
    }

    fn drain_self_pipe(&mut self) {
        let mut buf = [0u8; 64];
        loop {
            let rc = unsafe { sys::read(self.pipe_rd, buf.as_mut_ptr().cast::<c_void>(), buf.len()) };
            if rc <= 0 {
                break;
            }
            for &sig_byte in &buf[..rc as usize] {
                self.handle_signal(sig_byte as i32);
            }
        }
    }

    fn handle_signal(&mut self, sig: i32) {
        match sig {
            SIGCHLD => self.reap_children(),
            SIGTERM | SIGINT => self.request_shutdown(PowerMode::Reboot, None),
            SIGUSR2 => self.request_shutdown(PowerMode::PowerOff, None),
            SIGUSR1 => self.request_shutdown(PowerMode::Halt, None),
            _ => {}
        }
    }

    fn request_shutdown(&mut self, mode: PowerMode, timeout_ms: Option<u64>) {
        if self.pending_shutdown.is_some() {
            return;
        }
        let timeout = timeout_ms.unwrap_or(self.config.shutdown_timeout_ms);
        self.pending_shutdown = Some((mode, timeout));
    }

    fn reap_children(&mut self) {
        loop {
            let mut status: i32 = 0;
            let pid = unsafe { sys::waitpid(-1, &mut status, WNOHANG) };
            if pid > 0 {
                self.on_child_exited(pid, status);
                continue;
            }
            if pid < 0 && sys::last_errno() == EINTR {
                continue;
            }
            break;
        }
    }

    fn on_child_exited(&mut self, pid: i32, status: i32) {
        let Some(pos) = self.ttys.iter().position(|entry| entry.pid == pid) else {
            return;
        };
        let exited = self.ttys.swap_remove(pos);
        let msg = encode_tty_exited(&exited.tty, exited.generation, pid, status);
        self.queue_host_message(&msg);
        let should_respawn = exited.primary
            && self.config.console.respawn
            && !exited.closing
            && !self.primary_closed
            && !self.is_tty_closed(&exited.tty, exited.generation)
            && self.pending_shutdown.is_none();
        if should_respawn {
            self.spawn_console(&exited.tty, exited.generation, true);
        }
    }

    fn check_close_deadlines(&mut self) {
        let now = Instant::now();
        for tty in &mut self.ttys {
            let Some(deadline) = tty.kill_deadline else {
                continue;
            };
            if now < deadline {
                continue;
            }
            unsafe {
                sys::kill(-tty.pid, SIGKILL);
                sys::kill(tty.pid, SIGKILL);
            }
            tty.kill_deadline = None;
        }
    }

    fn accept_init_clients(&mut self) {
        loop {
            let fd = unsafe {
                sys::accept4(
                    self.listener_fd,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    SOCK_CLOEXEC | SOCK_NONBLOCK,
                )
            };
            if fd < 0 {
                if sys::last_errno() == EINTR {
                    continue;
                }
                break;
            }
            if self.clients.len() >= MAX_INIT_CLIENTS {
                reject_excess_client(fd);
                continue;
            }
            self.clients.push(InitClient {
                fd,
                deadline: Instant::now() + Duration::from_secs(CLIENT_DEADLINE_SECS),
                in_buf: Vec::new(),
                out_buf: Vec::new(),
                out_pos: 0,
                request_done: false,
            });
        }
    }

    fn expire_stale_clients(&mut self) {
        let now = Instant::now();
        let mut idx = 0usize;
        while idx < self.clients.len() {
            if now >= self.clients[idx].deadline {
                let client = self.clients.swap_remove(idx);
                unsafe {
                    sys::close(client.fd);
                }
                continue;
            }
            idx += 1;
        }
    }

    fn expire_stalled_host_output(&mut self) {
        let Some(since) = self.host.as_ref().and_then(|h| h.out_stalled_since) else {
            return;
        };
        if since.elapsed() >= Duration::from_secs(HOST_OUTBUF_STALL_SECS) {
            self.mark_host_write_closed();
        }
    }

    fn reap_closed_host_channel(&mut self) {
        let is_closed = self.host.as_ref().is_some_and(|h| h.write_closed);
        if !is_closed {
            return;
        }
        let _ = self.drain_host_channel_input();
        self.drop_host_channel();
    }

    fn service_init_clients(&mut self, pfds: &[PollFd]) {
        let mut to_close = Vec::new();
        let count = self.clients.len().min(pfds.len());
        for i in 0..count {
            if self.service_single_init_client(i, pfds[i].revents) {
                to_close.push(i);
            }
        }
        for idx in to_close.into_iter().rev() {
            let client = self.clients.swap_remove(idx);
            unsafe {
                sys::close(client.fd);
            }
        }
    }

    fn service_single_init_client(&mut self, idx: usize, revents: i16) -> bool {
        if revents == 0 {
            return false;
        }
        if (revents & (POLLERR | POLLNVAL)) != 0 {
            return true;
        }
        if self.clients[idx].request_done {
            return (revents & POLLOUT) != 0 && self.flush_init_client(idx);
        }
        (revents & (POLLIN | POLLHUP)) != 0 && self.read_init_client(idx)
    }

    fn read_init_client(&mut self, idx: usize) -> bool {
        let mut chunk = [0u8; 512];
        let fd = self.clients[idx].fd;
        let rc = unsafe { sys::recv(fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0) };
        if rc < 0 {
            let err = sys::last_errno();
            return err != EAGAIN && err != EINTR;
        }
        if rc == 0 {
            if self.clients[idx].in_buf.is_empty() {
                return true;
            }
            return self.finalize_init_client_request(idx);
        }
        self.clients[idx].in_buf.extend_from_slice(&chunk[..rc as usize]);
        if self.clients[idx].in_buf.len() > MAX_IPC_FRAME_BYTES {
            self.set_client_reply(idx, encode_error_reply("request exceeds 16 KiB limit"));
            return self.flush_init_client(idx);
        }
        if self.clients[idx].in_buf.contains(&b'\n') {
            return self.finalize_init_client_request(idx);
        }
        false
    }

    fn finalize_init_client_request(&mut self, idx: usize) -> bool {
        let raw = std::mem::take(&mut self.clients[idx].in_buf);
        let end = raw.iter().position(|&b| b == b'\n').unwrap_or(raw.len());
        let reply = match std::str::from_utf8(&raw[..end]) {
            Ok(line) => self.handle_init_request_line(line),
            Err(_) => encode_error_reply("request is not valid UTF-8"),
        };
        self.set_client_reply(idx, reply);
        self.flush_init_client(idx)
    }

    fn handle_init_request_line(&mut self, line: &str) -> String {
        match parse_init_request(line) {
            Ok(InitRequest::Status) => {
                encode_status_reply(self.ttys.len(), self.pending_shutdown.is_some())
            }
            Ok(InitRequest::Shutdown { mode, timeout_ms }) => {
                self.request_shutdown(mode, timeout_ms);
                encode_ok_reply()
            }
            Err(err) => encode_error_reply(&err),
        }
    }

    fn set_client_reply(&mut self, idx: usize, reply: String) {
        self.clients[idx].out_buf = reply.into_bytes();
        self.clients[idx].out_pos = 0;
        self.clients[idx].request_done = true;
    }

    fn flush_init_client(&mut self, idx: usize) -> bool {
        let client = &mut self.clients[idx];
        while client.out_pos < client.out_buf.len() {
            let slice = &client.out_buf[client.out_pos..];
            let rc = unsafe {
                sys::send(
                    client.fd,
                    slice.as_ptr().cast::<c_void>(),
                    slice.len(),
                    MSG_NOSIGNAL,
                )
            };
            if rc > 0 {
                client.out_pos += rc as usize;
                continue;
            }
            if rc < 0 && sys::last_errno() == EAGAIN {
                return false;
            }
            return true;
        }
        true
    }

    fn service_host_channel(&mut self, revents: i16) {
        // Drain incoming commands before handling error/close so a shutdown command
        // followed immediately by peer EOF is always dispatched even if an earlier
        // reply fails to write to the closed peer.
        if (revents & (POLLIN | POLLHUP)) != 0 && !self.drain_host_channel_input() {
            self.drop_host_channel();
            return;
        }
        if (revents & (POLLERR | POLLNVAL)) != 0 {
            self.process_host_buffered_lines();
            self.drop_host_channel();
            return;
        }
        if (revents & POLLOUT) != 0 && !self.flush_host_outbuf() {
            self.mark_host_write_closed();
        }
        self.reap_closed_host_channel();
    }

    fn drain_host_channel_input(&mut self) -> bool {
        let mut chunk = [0u8; 1024];
        loop {
            match self.step_host_recv(&mut chunk) {
                HostRecvStep::Continue => {}
                HostRecvStep::WaitAgain => return true,
                HostRecvStep::Closed => return false,
            }
        }
    }

    fn step_host_recv(&mut self, chunk: &mut [u8]) -> HostRecvStep {
        let Some(fd) = self.host.as_ref().map(|h| h.fd) else {
            return HostRecvStep::Closed;
        };
        let rc = unsafe { sys::recv(fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0) };
        if rc > 0 {
            let ok = self.append_and_process_host_bytes(&chunk[..rc as usize]);
            return if ok {
                HostRecvStep::Continue
            } else {
                HostRecvStep::Closed
            };
        }
        if rc == 0 {
            self.process_host_buffered_lines();
            return HostRecvStep::Closed;
        }
        let err = sys::last_errno();
        if err == EAGAIN {
            return HostRecvStep::WaitAgain;
        }
        if err == EINTR {
            return HostRecvStep::Continue;
        }
        self.process_host_buffered_lines();
        HostRecvStep::Closed
    }

    fn append_and_process_host_bytes(&mut self, bytes: &[u8]) -> bool {
        let Some(host) = &mut self.host else {
            return false;
        };
        host.in_buf.extend_from_slice(bytes);
        self.process_host_buffered_lines();
        let Some(host) = &self.host else {
            return false;
        };
        host.in_buf.len() <= MAX_IPC_FRAME_BYTES
    }

    fn process_host_buffered_lines(&mut self) {
        loop {
            let Some(next_line) = self.take_next_host_line() else {
                return;
            };
            let Ok(line) = String::from_utf8(next_line) else {
                continue;
            };
            if line.trim().is_empty() {
                continue;
            }
            self.handle_host_line(&line);
        }
    }

    fn take_next_host_line(&mut self) -> Option<Vec<u8>> {
        let host = self.host.as_mut()?;
        let pos = host.in_buf.iter().position(|&b| b == b'\n')?;
        let mut line_bytes: Vec<u8> = host.in_buf.drain(..=pos).collect();
        line_bytes.truncate(pos);
        Some(line_bytes)
    }

    fn handle_host_line(&mut self, line: &str) {
        match parse_host_command(line) {
            Ok(HostLifecycleCommand::OpenTty { tty, generation }) => {
                self.spawn_console(&tty, generation, false);
            }
            Ok(HostLifecycleCommand::CloseTty { tty, generation }) => {
                self.close_managed_tty(&tty, generation);
            }
            Ok(HostLifecycleCommand::Shutdown { mode, timeout_ms }) => {
                self.request_shutdown(mode, timeout_ms);
            }
            Err(_) => {}
        }
    }

    fn record_closed_tty(&mut self, tty: &str, generation: u64) {
        if self.is_tty_closed(tty, generation) {
            return;
        }
        if self.closed_ttys.len() >= MAX_CLOSED_TTYS {
            self.closed_ttys.remove(0);
        }
        self.closed_ttys.push((String::from(tty), generation));
    }

    fn is_tty_closed(&self, tty: &str, generation: u64) -> bool {
        self.closed_ttys
            .iter()
            .any(|(closed_tty, closed_gen)| closed_tty == tty && *closed_gen == generation)
    }

    fn close_managed_tty(&mut self, tty: &str, generation: u64) {
        self.record_closed_tty(tty, generation);
        if tty == self.primary_tty && generation == self.primary_generation {
            self.primary_closed = true;
        }
        let deadline = Instant::now() + Duration::from_millis(CLOSE_TTY_ESCALATION_MS);
        for entry in &mut self.ttys {
            if entry.tty != tty || entry.generation != generation {
                continue;
            }
            entry.closing = true;
            if entry.primary {
                self.primary_closed = true;
            }
            unsafe {
                sys::kill(-entry.pid, SIGHUP);
                sys::kill(entry.pid, SIGHUP);
            }
            entry.kill_deadline = Some(deadline);
        }
    }

    fn queue_host_message(&mut self, msg: &str) {
        let Some(host) = &mut self.host else {
            return;
        };
        if host.write_closed {
            return;
        }
        compact_host_outbuf(host);
        if host.out_buf.len() + msg.len() > MAX_HOST_OUTBUF_BYTES {
            self.mark_host_write_closed();
            return;
        }
        host.out_buf.extend_from_slice(msg.as_bytes());
        if !self.flush_host_outbuf() {
            self.mark_host_write_closed();
        }
    }

    fn mark_host_write_closed(&mut self) {
        let Some(host) = &mut self.host else {
            return;
        };
        host.write_closed = true;
        host.out_buf.clear();
        host.out_pos = 0;
        host.out_stalled_since = None;
    }

    fn flush_host_outbuf(&mut self) -> bool {
        let Some(host) = &mut self.host else {
            return false;
        };
        while host.out_pos < host.out_buf.len() {
            let slice = &host.out_buf[host.out_pos..];
            let rc = unsafe {
                sys::send(
                    host.fd,
                    slice.as_ptr().cast::<c_void>(),
                    slice.len(),
                    MSG_NOSIGNAL,
                )
            };
            if rc > 0 {
                host.out_pos += rc as usize;
                host.out_stalled_since = None;
                continue;
            }
            if rc < 0 && sys::last_errno() == EAGAIN {
                compact_host_outbuf(host);
                host.out_stalled_since.get_or_insert_with(Instant::now);
                return true;
            }
            if rc < 0 && sys::last_errno() == EINTR {
                continue;
            }
            return false;
        }
        host.out_buf.clear();
        host.out_pos = 0;
        host.out_stalled_since = None;
        true
    }

    fn drop_host_channel(&mut self) {
        if let Some(host) = self.host.take() {
            unsafe {
                sys::close(host.fd);
            }
        }
    }

    fn spawn_console(&mut self, tty: &str, generation: u64, primary: bool) {
        if self.is_tty_closed(tty, generation) || (primary && self.primary_closed) {
            let failure = TtyFailure::without_errno("tty generation already closed");
            self.report_tty_failed(tty, generation, &failure);
            return;
        }
        let prepared = match PreparedChild::build(&self.config, tty, primary) {
            Ok(p) => p,
            Err(err) => {
                self.report_tty_failed(tty, generation, &TtyFailure::without_errno(err));
                return;
            }
        };
        let (status_rd, status_wr) = match sys::make_cloexec_blocking_pipe() {
            Ok(pair) => pair,
            Err(errno) => {
                self.report_tty_failed(tty, generation, &TtyFailure::from_syscall("pipe2", errno));
                return;
            }
        };
        let pid = unsafe { sys::fork() };
        if pid < 0 {
            let failure = TtyFailure::from_syscall("fork", sys::last_errno());
            unsafe {
                sys::close(status_rd);
                sys::close(status_wr);
            }
            self.report_tty_failed(tty, generation, &failure);
            return;
        }
        if pid == 0 {
            unsafe {
                sys::close(status_rd);
            }
            self.close_control_fds_in_child();
            prepared.exec_in_child(status_wr);
        }
        unsafe {
            sys::close(status_wr);
        }
        let child_status = read_child_exec_status(status_rd);
        unsafe {
            sys::close(status_rd);
        }
        if let Some(failure) = child_status {
            reap_specific_child(pid);
            if primary
                && failure.stage == CHILD_STAGE_OPEN_TTY
                && matches!(failure.errno, Some(ENXIO | ENOENT))
            {
                self.primary_closed = true;
                self.record_closed_tty(tty, generation);
            }
            let failure = describe_child_failure(
                failure,
                tty,
                &prepared.cwd.to_string_lossy(),
                &prepared.exec_path.to_string_lossy(),
            );
            self.report_tty_failed(tty, generation, &failure);
            return;
        }
        self.ttys.push(ManagedTty {
            pid,
            tty: String::from(tty),
            generation,
            primary,
            closing: false,
            kill_deadline: None,
        });
        let msg = encode_tty_started(tty, generation, pid);
        self.queue_host_message(&msg);
    }

    fn report_tty_failed(&mut self, tty: &str, generation: u64, failure: &TtyFailure) {
        self.queue_host_message(&encode_tty_failed(tty, generation, failure));
    }

    fn close_control_fds_in_child(&self) {
        SELF_PIPE_WR.store(-1, Ordering::Relaxed);
        unsafe {
            if self.pipe_rd >= 0 {
                sys::close(self.pipe_rd);
            }
            if self.pipe_wr >= 0 {
                sys::close(self.pipe_wr);
            }
            if self.listener_fd >= 0 {
                sys::close(self.listener_fd);
            }
            if let Some(host) = &self.host {
                sys::close(host.fd);
            }
            for client in &self.clients {
                sys::close(client.fd);
            }
        }
    }

    fn execute_shutdown(&mut self, mode: PowerMode, timeout_ms: u64) {
        sys::write_best_effort(FD_STDOUT, b"init: stopping processes...\n");
        let _ = unsafe { sys::kill(-1, SIGTERM) };
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut hangup = HangupTimer::new(Instant::now());
        self.wait_until(deadline, || {
            if all_processes_exited() {
                return true;
            }
            let shells = self.last_shells();
            if hangup.is_due(&shells, Instant::now()) {
                hang_up(&shells);
            }
            false
        });
        if any_other_process_alive() {
            let _ = unsafe { sys::kill(-1, SIGKILL) };
            let deadline = Instant::now() + Duration::from_millis(SIGKILL_DRAIN_MS);
            self.wait_until(deadline, all_processes_exited);
        }
        self.cleanup_before_reboot();
        unsafe {
            sys::sync();
            sys::reboot(reboot_magic(mode));
            sys::_exit(EXIT_OK);
        }
    }

    /// The interactive shells `init` started, if they are all that is left. They ignore `SIGTERM`,
    /// and leave when their terminals are hung up.
    fn last_shells(&self) -> Vec<RunningProcess> {
        let running = running_processes(PID_INIT).unwrap_or_default();
        let only_shells = running.iter().all(|process| {
            self.ttys.iter().any(|tty| tty.pid == process.pid)
                && runs_interactive_shell(process.pid)
        });
        if only_shells { running } else { Vec::new() }
    }

    /// Wait until `done` or the deadline. `done` runs at least once, and again whenever a child
    /// exits or a poll slice ends.
    fn wait_until(&self, deadline: Instant, mut done: impl FnMut() -> bool) {
        loop {
            if done() {
                return;
            }
            let now = Instant::now();
            if now >= deadline {
                return;
            }
            let remain = deadline.saturating_duration_since(now).as_millis() as i32;
            let slice = remain.clamp(1, SHUTDOWN_POLL_SLICE_MS);
            let mut pfd = PollFd {
                fd: self.pipe_rd,
                events: POLLIN,
                revents: 0,
            };
            let _ = unsafe { sys::poll(&mut pfd, 1, slice) };
            if (pfd.revents & POLLIN) != 0 {
                drain_pipe_nonblocking(self.pipe_rd);
            }
        }
    }

    fn cleanup_before_reboot(&mut self) {
        for client in self.clients.drain(..) {
            unsafe {
                sys::close(client.fd);
            }
        }
        self.drop_host_channel();
        if self.listener_fd >= 0 {
            unsafe {
                sys::close(self.listener_fd);
            }
            self.listener_fd = -1;
        }
        if let Ok(cpath) = CString::new(self.init_sock_path.as_str()) {
            unsafe {
                sys::unlink(cpath.as_ptr());
            }
        }
    }
}

fn compact_host_outbuf(host: &mut HostChannel) {
    if host.out_pos == 0 {
        return;
    }
    if host.out_pos >= host.out_buf.len() {
        host.out_buf.clear();
        host.out_pos = 0;
        return;
    }
    host.out_buf.drain(..host.out_pos);
    host.out_pos = 0;
}

fn reject_excess_client(fd: i32) {
    let msg = encode_error_reply("too many concurrent init clients");
    unsafe {
        let _ = sys::send(fd, msg.as_ptr().cast::<c_void>(), msg.len(), MSG_NOSIGNAL);
        sys::close(fd);
    }
}

fn reap_all_nonblocking() -> bool {
    let mut status: i32 = 0;
    loop {
        let pid = unsafe { sys::waitpid(-1, &mut status, WNOHANG) };
        if pid > 0 {
            continue;
        }
        if pid < 0 && sys::last_errno() == EINTR {
            continue;
        }
        return pid < 0 && sys::last_errno() == ECHILD;
    }
}

fn reap_specific_child(pid: i32) {
    let mut status: i32 = 0;
    loop {
        let rc = unsafe { sys::waitpid(pid, &mut status, 0) };
        if rc < 0 && sys::last_errno() == EINTR {
            continue;
        }
        return;
    }
}

fn drain_pipe_nonblocking(fd: i32) {
    let mut discard = [0u8; 64];
    while unsafe { sys::read(fd, discard.as_mut_ptr().cast::<c_void>(), discard.len()) } > 0 {}
}

fn read_child_exec_status(fd: i32) -> Option<ChildExecFailure> {
    let mut buf = [0u8; CHILD_EXEC_ERROR_BYTES];
    let mut filled = 0usize;
    while filled < buf.len() {
        let rc = unsafe {
            sys::read(
                fd,
                buf[filled..].as_mut_ptr().cast::<c_void>(),
                buf.len() - filled,
            )
        };
        if rc > 0 {
            filled += rc as usize;
            continue;
        }
        if rc == 0 {
            break;
        }
        if sys::last_errno() == EINTR {
            continue;
        }
        return Some(ChildExecFailure {
            stage: CHILD_STAGE_EXEC,
            errno: Some(sys::last_errno()),
        });
    }
    if filled == 0 {
        return None;
    }
    if filled < buf.len() {
        return Some(ChildExecFailure {
            stage: CHILD_STAGE_EXEC,
            errno: None,
        });
    }
    let stage = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    let errno = i32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
    Some(ChildExecFailure {
        stage,
        errno: Some(errno),
    })
}

fn describe_child_failure(
    failure: ChildExecFailure,
    tty: &str,
    cwd: &str,
    exec_path: &str,
) -> TtyFailure {
    let call = match failure.stage {
        CHILD_STAGE_SETSID => String::from("setsid"),
        CHILD_STAGE_OPEN_TTY => format!("open({tty})"),
        CHILD_STAGE_TIOCSCTTY => format!("ioctl({tty}, TIOCSCTTY)"),
        CHILD_STAGE_DUP2 => format!("dup2({tty})"),
        CHILD_STAGE_CHDIR => format!("chdir({cwd})"),
        _ => format!("exec({exec_path})"),
    };
    let Some(errno) = failure.errno else {
        return TtyFailure::without_errno(format!("{call} failed: errno=0"));
    };
    TtyFailure::from_syscall(&call, errno)
}

fn fail_child(status_wr: i32, stage: u32, errno: i32) -> ! {
    let mut payload = [0u8; CHILD_EXEC_ERROR_BYTES];
    payload[..4].copy_from_slice(&stage.to_le_bytes());
    payload[4..].copy_from_slice(&errno.to_le_bytes());
    sys::write_best_effort(status_wr, &payload);
    unsafe {
        sys::close(status_wr);
        sys::_exit(EXIT_EXEC_FAILED);
    }
}

fn hang_up(shells: &[RunningProcess]) {
    for shell in shells {
        unsafe {
            sys::kill(shell.pid, SIGHUP);
            sys::kill(shell.pid, SIGCONT);
        }
    }
}

fn all_processes_exited() -> bool {
    reap_all_nonblocking() && !any_other_process_alive()
}

fn any_other_process_alive() -> bool {
    let rc = unsafe { sys::kill(-1, 0) };
    if rc == 0 {
        return true;
    }
    sys::last_errno() != ESRCH
}

struct PreparedChild {
    tty: CString,
    cwd: CString,
    exec_path: CString,
    argv: Vec<CString>,
    envp: Vec<CString>,
    motd: Vec<u8>,
}

impl PreparedChild {
    fn build(config: &InitConfig, tty: &str, primary: bool) -> Result<Self, String> {
        let Some(first) = config.console.command.first() else {
            return Err(String::from("empty console command"));
        };
        let tty_c = CString::new(tty).map_err(|_| String::from("interior NUL in tty path"))?;
        let cwd_c = CString::new(config.console.cwd.as_str())
            .map_err(|_| String::from("interior NUL in cwd"))?;
        let exec_path =
            CString::new(first.as_str()).map_err(|_| String::from("interior NUL in executable"))?;
        let mut argv = Vec::with_capacity(config.console.command.len());
        for arg in &config.console.command {
            let c = CString::new(arg.as_str()).map_err(|_| String::from("interior NUL in argv"))?;
            argv.push(c);
        }
        let envp = build_merged_envp(&config.env);
        let motd = if primary {
            read_motd_bytes(config.console.motd.as_deref())
        } else {
            Vec::new()
        };
        Ok(Self {
            tty: tty_c,
            cwd: cwd_c,
            exec_path,
            argv,
            envp,
            motd,
        })
    }

    fn exec_in_child(&self, status_wr: i32) -> ! {
        restore_child_signals();
        if unsafe { sys::setsid() } < 0 {
            fail_child(status_wr, CHILD_STAGE_SETSID, sys::last_errno());
        }
        let tty_fd = unsafe { sys::open(self.tty.as_ptr(), O_RDWR) };
        if tty_fd < 0 {
            fail_child(status_wr, CHILD_STAGE_OPEN_TTY, sys::last_errno());
        }
        if unsafe { sys::ioctl(tty_fd, TIOCSCTTY, 0i32) } < 0 {
            fail_child(status_wr, CHILD_STAGE_TIOCSCTTY, sys::last_errno());
        }
        for target in [FD_STDIN, FD_STDOUT, FD_STDERR] {
            if unsafe { sys::dup2(tty_fd, target) } < 0 {
                fail_child(status_wr, CHILD_STAGE_DUP2, sys::last_errno());
            }
        }
        if tty_fd > FD_STDERR {
            unsafe {
                sys::close(tty_fd);
            }
        }
        if unsafe { sys::chdir(self.cwd.as_ptr()) } < 0 {
            fail_child(status_wr, CHILD_STAGE_CHDIR, sys::last_errno());
        }
        if !self.motd.is_empty() {
            sys::write_best_effort(FD_STDOUT, &self.motd);
        }
        let mut argv_ptrs: Vec<*const c_char> = self.argv.iter().map(|s| s.as_ptr()).collect();
        argv_ptrs.push(std::ptr::null());
        let mut envp_ptrs: Vec<*const c_char> = self.envp.iter().map(|s| s.as_ptr()).collect();
        envp_ptrs.push(std::ptr::null());
        unsafe {
            sys::execve(
                self.exec_path.as_ptr(),
                argv_ptrs.as_ptr(),
                envp_ptrs.as_ptr(),
            );
        }
        fail_child(status_wr, CHILD_STAGE_EXEC, sys::last_errno());
    }
}

fn restore_child_signals() {
    for sig in [
        SIGCHLD, SIGTERM, SIGINT, SIGUSR1, SIGUSR2, SIGPIPE, SIGTTIN, SIGTTOU,
    ] {
        let _ = sys::install_signal_handler(sig, SIG_DFL, 0);
    }
    let empty = SigSet::empty();
    unsafe {
        sys::sigprocmask(SIG_SETMASK, &empty, std::ptr::null_mut());
    }
}

fn build_merged_envp(overrides: &[(String, String)]) -> Vec<CString> {
    let mut pairs: Vec<(String, String)> = std::env::vars().collect();
    for (key, val) in overrides {
        if let Some((_, existing)) = pairs.iter_mut().find(|(k, _)| k == key) {
            *existing = val.clone();
            continue;
        }
        pairs.push((key.clone(), val.clone()));
    }
    let mut envp = Vec::with_capacity(pairs.len());
    for (k, v) in pairs {
        if let Ok(entry) = CString::new(format!("{k}={v}")) {
            envp.push(entry);
        }
    }
    envp
}

fn read_motd_bytes(motd_path: Option<&str>) -> Vec<u8> {
    let Some(path) = motd_path else {
        return Vec::new();
    };
    let Ok(mut bytes) = fs::read(path) else {
        return Vec::new();
    };
    if bytes.len() > MAX_MOTD_BYTES {
        bytes.truncate(MAX_MOTD_BYTES);
    }
    bytes
}
