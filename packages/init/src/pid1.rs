//! PID 1 supervisor: `/etc/init.toml`, signal self-pipe, `/run/init.sock`,
//! optional `/run/waffle-host.sock` lifecycle channel, continuation-fork TTY supervision,
//! orphan reaping, and ordered shutdown (`SIGTERM` -> `SIGKILL` -> `sync` -> `reboot`).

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
use crate::protocol::{
    HostLifecycleCommand, InitRequest, MAX_IPC_FRAME_BYTES, encode_error_reply,
    encode_lifecycle_register, encode_ok_reply, encode_status_reply, encode_tty_exited,
    encode_tty_failed, encode_tty_started, parse_host_command, parse_host_handshake,
    parse_init_request,
};
use crate::sys::{
    self, EAGAIN, ECHILD, EINTR, ESRCH, FD_STDERR, FD_STDIN, FD_STDOUT, MSG_NOSIGNAL, O_RDWR,
    PID_INIT, POLLERR, POLLHUP, POLLIN, POLLNVAL, POLLOUT, PollFd, SA_RESTART, SIG_DFL, SIG_IGN,
    SIG_SETMASK, SIGCHLD, SIGHUP, SIGINT, SIGKILL, SIGPIPE, SIGTERM, SIGTTIN, SIGTTOU, SIGUSR1,
    SIGUSR2, SOCK_CLOEXEC, SOCK_NONBLOCK, SigSet, TIOCSCTTY, WNOHANG,
};

const DEV_CONSOLE: &str = "/dev/console";
const PROC_OSRELEASE: &str = "/proc/sys/kernel/osrelease";
const PROC_UPTIME: &str = "/proc/uptime";

const MAX_INIT_CLIENTS: usize = 16;
const MAX_HOST_OUTBUF_BYTES: usize = 64 * 1024;
const MAX_MOTD_BYTES: usize = 16 * 1024;
const CLIENT_DEADLINE_SECS: u64 = 5;
const HOST_HANDSHAKE_TIMEOUT_SECS: i64 = 2;
const CLOSE_TTY_ESCALATION_MS: u64 = 500;
const SIGKILL_DRAIN_MS: u64 = 250;
const POLL_IDLE_MS: i32 = 250;
const SHUTDOWN_POLL_SLICE_MS: i32 = 50;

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
    pending_shutdown: Option<(PowerMode, u64)>,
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
    let _ = sys::install_signal_handler(SIGPIPE, SIG_IGN, 0);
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
            if host.out_pos < host.out_buf.len() {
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
        let mut idx = 0usize;
        if let Some(pfd) = pfds.get(idx) {
            if (pfd.revents & POLLIN) != 0 {
                self.drain_self_pipe();
            }
            idx += 1;
        }
        if self.listener_fd >= 0 {
            if let Some(pfd) = pfds.get(idx)
                && (pfd.revents & POLLIN) != 0
            {
                self.accept_init_clients();
            }
            idx += 1;
        }
        if self.host.is_some() {
            if let Some(pfd) = pfds.get(idx) {
                self.service_host_channel(pfd.revents);
            }
            idx += 1;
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
        if exited.primary && self.config.console.respawn && self.pending_shutdown.is_none() {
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
                let err = sys::last_errno();
                if err == EINTR {
                    continue;
                }
                break;
            }
            if self.clients.len() >= MAX_INIT_CLIENTS {
                let msg = encode_error_reply("too many concurrent init clients");
                let _ = unsafe {
                    sys::send(fd, msg.as_ptr().cast::<c_void>(), msg.len(), MSG_NOSIGNAL)
                };
                unsafe {
                    sys::close(fd);
                }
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
            } else {
                idx += 1;
            }
        }
    }

    fn service_init_clients(&mut self, pfds: &[PollFd]) {
        let mut to_close = Vec::new();
        let count = self.clients.len().min(pfds.len());
        for i in 0..count {
            let revents = pfds[i].revents;
            if revents == 0 {
                continue;
            }
            if (revents & (POLLERR | POLLNVAL)) != 0 {
                to_close.push(i);
                continue;
            }
            if self.clients[i].request_done {
                if (revents & POLLOUT) != 0 && self.flush_init_client(i) {
                    to_close.push(i);
                }
                continue;
            }
            if (revents & (POLLIN | POLLHUP)) != 0 && self.read_init_client(i) {
                to_close.push(i);
            }
        }
        to_close.sort_unstable();
        for idx in to_close.into_iter().rev() {
            let client = self.clients.swap_remove(idx);
            unsafe {
                sys::close(client.fd);
            }
        }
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
        if (revents & (POLLERR | POLLNVAL)) != 0 {
            self.drop_host_channel();
            return;
        }
        if (revents & POLLOUT) != 0 && !self.flush_host_outbuf() {
            self.drop_host_channel();
            return;
        }
        if (revents & (POLLIN | POLLHUP)) != 0 {
            if !self.read_host_channel() {
                self.drop_host_channel();
                return;
            }
            self.process_host_buffered_lines();
        }
    }

    fn read_host_channel(&mut self) -> bool {
        let Some(host) = &mut self.host else {
            return false;
        };
        let mut chunk = [0u8; 1024];
        loop {
            let rc = unsafe {
                sys::recv(host.fd, chunk.as_mut_ptr().cast::<c_void>(), chunk.len(), 0)
            };
            if rc > 0 {
                host.in_buf.extend_from_slice(&chunk[..rc as usize]);
                if host.in_buf.len() > MAX_IPC_FRAME_BYTES * 2 {
                    return false;
                }
                continue;
            }
            if rc == 0 {
                return false;
            }
            let err = sys::last_errno();
            if err == EAGAIN {
                return true;
            }
            if err == EINTR {
                continue;
            }
            return false;
        }
    }

    fn process_host_buffered_lines(&mut self) {
        loop {
            let next_line = {
                let Some(host) = &mut self.host else {
                    return;
                };
                let Some(pos) = host.in_buf.iter().position(|&b| b == b'\n') else {
                    return;
                };
                let line_bytes: Vec<u8> = host.in_buf.drain(..=pos).collect();
                String::from_utf8(line_bytes[..pos].to_vec()).ok()
            };
            let Some(line) = next_line else {
                continue;
            };
            if line.trim().is_empty() {
                continue;
            }
            self.handle_host_line(&line);
        }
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

    fn close_managed_tty(&mut self, tty: &str, generation: u64) {
        let deadline = Instant::now() + Duration::from_millis(CLOSE_TTY_ESCALATION_MS);
        for entry in &mut self.ttys {
            if entry.tty != tty || entry.generation != generation {
                continue;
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
        if host.out_buf.len() - host.out_pos + msg.len() > MAX_HOST_OUTBUF_BYTES {
            self.drop_host_channel();
            return;
        }
        host.out_buf.extend_from_slice(msg.as_bytes());
        if !self.flush_host_outbuf() {
            self.drop_host_channel();
        }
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
                continue;
            }
            if rc < 0 && sys::last_errno() == EAGAIN {
                return true;
            }
            if rc < 0 && sys::last_errno() == EINTR {
                continue;
            }
            return false;
        }
        host.out_buf.clear();
        host.out_pos = 0;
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
        let prepared = match PreparedChild::build(&self.config, tty, primary) {
            Ok(p) => p,
            Err(err) => {
                let msg = encode_tty_failed(tty, generation, &err);
                self.queue_host_message(&msg);
                return;
            }
        };
        let pid = unsafe { sys::fork() };
        if pid < 0 {
            let err = format!("fork failed: errno={}", sys::last_errno());
            let msg = encode_tty_failed(tty, generation, &err);
            self.queue_host_message(&msg);
            return;
        }
        if pid == 0 {
            self.close_control_fds_in_child();
            prepared.exec_in_child();
        }
        self.ttys.push(ManagedTty {
            pid,
            tty: String::from(tty),
            generation,
            primary,
            kill_deadline: None,
        });
        let msg = encode_tty_started(tty, generation, pid);
        self.queue_host_message(&msg);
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
        self.wait_for_processes_to_exit(Duration::from_millis(timeout_ms));
        if any_other_process_alive() {
            let _ = unsafe { sys::kill(-1, SIGKILL) };
            self.wait_for_processes_to_exit(Duration::from_millis(SIGKILL_DRAIN_MS));
        }
        self.cleanup_before_reboot();
        unsafe {
            sys::sync();
            sys::reboot(reboot_magic(mode));
            sys::_exit(EXIT_OK);
        }
    }

    fn wait_for_processes_to_exit(&mut self, budget: Duration) {
        let deadline = Instant::now() + budget;
        loop {
            let mut status: i32 = 0;
            let mut saw_echild = false;
            loop {
                let pid = unsafe { sys::waitpid(-1, &mut status, WNOHANG) };
                if pid > 0 {
                    continue;
                }
                if pid < 0 && sys::last_errno() == EINTR {
                    continue;
                }
                if pid < 0 && sys::last_errno() == ECHILD {
                    saw_echild = true;
                }
                break;
            }
            if saw_echild && !any_other_process_alive() {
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
                let mut discard = [0u8; 64];
                while unsafe {
                    sys::read(self.pipe_rd, discard.as_mut_ptr().cast::<c_void>(), discard.len())
                } > 0
                {}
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
    primary: bool,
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
            primary,
        })
    }

    fn exec_in_child(&self) -> ! {
        restore_child_signals();
        let _ = unsafe { sys::setsid() };
        let tty_fd = open_child_tty(&self.tty, self.primary);
        if tty_fd >= 0 {
            unsafe {
                let _ = sys::ioctl(tty_fd, TIOCSCTTY, 0i32);
                let _ = sys::dup2(tty_fd, FD_STDIN);
                let _ = sys::dup2(tty_fd, FD_STDOUT);
                let _ = sys::dup2(tty_fd, FD_STDERR);
                if tty_fd > FD_STDERR {
                    sys::close(tty_fd);
                }
            }
        }
        unsafe {
            let _ = sys::chdir(self.cwd.as_ptr());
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
            let err = sys::last_errno();
            let msg = format!(
                "init: exec {} failed: errno={err}\n",
                self.exec_path.to_string_lossy()
            );
            sys::write_best_effort(FD_STDERR, msg.as_bytes());
            sys::_exit(EXIT_EXEC_FAILED);
        }
    }
}

fn open_child_tty(tty: &CString, primary: bool) -> i32 {
    let fd = unsafe { sys::open(tty.as_ptr(), O_RDWR) };
    if fd >= 0 {
        return fd;
    }
    if primary { FD_STDIN } else { -1 }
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
        } else {
            pairs.push((key.clone(), val.clone()));
        }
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
