//! Exact WASI-libc FFI bindings for `wasm32-wasip1`.

use std::ffi::{CString, c_char, c_int, c_long, c_void};
use std::mem::size_of;

pub const PID_INIT: i32 = 1;
pub const FD_STDIN: i32 = 0;
pub const FD_STDOUT: i32 = 1;
pub const FD_STDERR: i32 = 2;

pub const O_NONBLOCK: i32 = 0x0004;
pub const O_RDONLY: i32 = 0x0400_0000;
pub const O_WRONLY: i32 = 0x1000_0000;
pub const O_RDWR: i32 = O_RDONLY | O_WRONLY;
pub const O_CLOEXEC: i32 = 0x2000_0000;

pub const F_GETFL: i32 = 3;
pub const F_SETFL: i32 = 4;

pub const AF_UNIX: i32 = 3;
pub const SOCK_STREAM: i32 = 6;
pub const SOCK_CLOEXEC: i32 = 0x2000;
pub const SOCK_NONBLOCK: i32 = 0x4000;
pub const MSG_NOSIGNAL: i32 = 0x4000;
pub const SOL_SOCKET: i32 = 0x7fff_ffff;
pub const SO_RCVTIMEO: i32 = 20;
pub const SO_SNDTIMEO: i32 = 21;

pub const POLLIN: i16 = 0x0001;
pub const POLLOUT: i16 = 0x0002;
pub const POLLERR: i16 = 0x1000;
pub const POLLHUP: i16 = 0x2000;
pub const POLLNVAL: i16 = 0x4000;

pub const SIGHUP: i32 = 1;
pub const SIGINT: i32 = 2;
pub const SIGKILL: i32 = 9;
pub const SIGUSR1: i32 = 10;
pub const SIGUSR2: i32 = 12;
pub const SIGPIPE: i32 = 13;
pub const SIGTERM: i32 = 15;
pub const SIGCHLD: i32 = 17;
pub const SIGCONT: i32 = 18;
pub const SIGTTIN: i32 = 21;
pub const SIGTTOU: i32 = 22;

pub const SIG_DFL: usize = 0;
// Waffle wasi-libc `<signal.h>` defines `SIG_IGN` as `((void (*)(int))-2)`
// because table slot 1 can hold a real handler.
pub const SIG_IGN: usize = usize::MAX - 1;
pub const SIG_SETMASK: i32 = 2;
pub const SA_RESTART: i32 = 0x1000_0000;

pub const WNOHANG: i32 = 1;
pub const TIOCSCTTY: i32 = 0x540e;
pub const SC_NPROCESSORS_ONLN: i32 = 84;

pub const RB_AUTOBOOT: i32 = 0x0123_4567;
pub const RB_HALT_SYSTEM: i32 = 0xcdef_0123u32 as i32;
pub const RB_POWER_OFF: i32 = 0x4321_fedc;

pub const EAGAIN: i32 = 6;
pub const ECHILD: i32 = 12;
pub const ECONNREFUSED: i32 = 14;
pub const EINTR: i32 = 27;
pub const ENOENT: i32 = 44;
pub const ENXIO: i32 = 60;
pub const ESRCH: i32 = 71;

const UNIX_PATH_MAX: usize = 108;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PollFd {
    pub fd: i32,
    pub events: i16,
    pub revents: i16,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct SigSet {
    pub bits: [u32; 32],
}

impl SigSet {
    pub const fn empty() -> Self {
        Self { bits: [0; 32] }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct SigAction {
    pub sa_handler: usize,
    pub sa_mask: SigSet,
    pub sa_flags: i32,
    pub sa_restorer: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct SockAddrUn {
    pub sun_family: u16,
    pub sun_path: [u8; UNIX_PATH_MAX],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct TimeVal {
    pub tv_sec: i64,
    pub tv_usec: i64,
}

const _: () = assert!(size_of::<PollFd>() == 8);
const _: () = assert!(size_of::<SigSet>() == 128);
const _: () = assert!(size_of::<SigAction>() == 140);
const _: () = assert!(size_of::<SockAddrUn>() == 110);
const _: () = assert!(size_of::<TimeVal>() == 16);
const _: () = assert!(SIG_IGN == -2isize as usize);

unsafe extern "C" {
    fn __errno_location() -> *mut c_int;
    pub fn getpid() -> i32;
    pub fn setsid() -> i32;
    pub fn fork() -> i32;
    pub fn execve(
        path: *const c_char,
        argv: *const *const c_char,
        envp: *const *const c_char,
    ) -> i32;
    pub fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
    pub fn kill(pid: i32, sig: i32) -> i32;
    pub fn sigaction(sig: i32, act: *const SigAction, oldact: *mut SigAction) -> i32;
    pub fn sigprocmask(how: i32, set: *const SigSet, oldset: *mut SigSet) -> i32;
    pub fn sync();
    pub fn reboot(cmd: i32) -> i32;
    pub fn _exit(status: i32) -> !;
    pub fn open(path: *const c_char, oflag: i32, ...) -> i32;
    pub fn close(fd: i32) -> i32;
    pub fn read(fd: i32, buf: *mut c_void, count: usize) -> isize;
    pub fn write(fd: i32, buf: *const c_void, count: usize) -> isize;
    pub fn dup2(oldfd: i32, newfd: i32) -> i32;
    pub fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    pub fn ioctl(fd: i32, request: i32, ...) -> i32;
    pub fn pipe2(fds: *mut i32, flags: i32) -> i32;
    pub fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    pub fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
    pub fn bind(fd: i32, addr: *const c_void, addrlen: u32) -> i32;
    pub fn listen(fd: i32, backlog: i32) -> i32;
    pub fn accept4(fd: i32, addr: *mut c_void, addrlen: *mut u32, flags: i32) -> i32;
    pub fn connect(fd: i32, addr: *const c_void, addrlen: u32) -> i32;
    pub fn send(fd: i32, buf: *const c_void, len: usize, flags: i32) -> isize;
    pub fn recv(fd: i32, buf: *mut c_void, len: usize, flags: i32) -> isize;
    pub fn setsockopt(
        fd: i32,
        level: i32,
        optname: i32,
        optval: *const c_void,
        optlen: u32,
    ) -> i32;
    pub fn chmod(path: *const c_char, mode: u32) -> i32;
    pub fn unlink(path: *const c_char) -> i32;
    pub fn mkdir(path: *const c_char, mode: u32) -> i32;
    pub fn chdir(path: *const c_char) -> i32;
    pub fn sysconf(name: i32) -> c_long;
}

pub fn last_errno() -> i32 {
    unsafe { *__errno_location() }
}

pub fn set_nonblock(fd: i32) -> Result<(), i32> {
    let flags = unsafe { fcntl(fd, F_GETFL) };
    if flags < 0 {
        return Err(last_errno());
    }
    if unsafe { fcntl(fd, F_SETFL, flags | O_NONBLOCK) } < 0 {
        return Err(last_errno());
    }
    Ok(())
}

pub fn make_cloexec_blocking_pipe() -> Result<(i32, i32), i32> {
    let mut fds = [-1i32; 2];
    if unsafe { pipe2(fds.as_mut_ptr(), O_CLOEXEC) } < 0 {
        return Err(last_errno());
    }
    Ok((fds[0], fds[1]))
}

pub fn make_cloexec_pipe() -> Result<(i32, i32), i32> {
    let (rd, wr) = make_cloexec_blocking_pipe()?;
    if let Err(err) = set_nonblock(rd).and_then(|()| set_nonblock(wr)) {
        unsafe {
            close(rd);
            close(wr);
        }
        return Err(err);
    }
    Ok((rd, wr))
}

pub fn install_signal_handler(sig: i32, handler: usize, flags: i32) -> Result<(), i32> {
    let act = SigAction {
        sa_handler: handler,
        sa_mask: SigSet::empty(),
        sa_flags: flags,
        sa_restorer: 0,
    };
    if unsafe { sigaction(sig, &act, std::ptr::null_mut()) } < 0 {
        return Err(last_errno());
    }
    Ok(())
}

pub fn encode_unix_addr(path: &str) -> Result<(SockAddrUn, u32), String> {
    let bytes = path.as_bytes();
    if bytes.is_empty() || bytes.len() >= UNIX_PATH_MAX || bytes.contains(&0) {
        return Err(format!("invalid Unix socket path: {path}"));
    }
    let mut addr = SockAddrUn {
        sun_family: AF_UNIX as u16,
        sun_path: [0u8; UNIX_PATH_MAX],
    };
    addr.sun_path[..bytes.len()].copy_from_slice(bytes);
    let len = (2 + bytes.len() + 1) as u32;
    Ok((addr, len))
}

pub fn set_socket_timeout(fd: i32, seconds: i64) {
    let tv = TimeVal {
        tv_sec: seconds,
        tv_usec: 0,
    };
    let ptr = (&tv as *const TimeVal).cast::<c_void>();
    let len = size_of::<TimeVal>() as u32;
    unsafe {
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, ptr, len);
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, ptr, len);
    }
}

pub fn write_best_effort(fd: i32, bytes: &[u8]) {
    let mut offset = 0usize;
    while offset < bytes.len() {
        let rc = unsafe {
            write(
                fd,
                bytes[offset..].as_ptr().cast::<c_void>(),
                bytes.len() - offset,
            )
        };
        if rc > 0 {
            offset += rc as usize;
            continue;
        }
        if rc < 0 && last_errno() == EINTR {
            continue;
        }
        return;
    }
}

pub fn ensure_parent_dir(path: &str) {
    let Some((dir, _)) = path.rsplit_once('/') else {
        return;
    };
    if dir.is_empty() {
        return;
    }
    if let Ok(cdir) = CString::new(dir) {
        unsafe {
            mkdir(cdir.as_ptr(), 0o755);
        }
    }
}

pub fn bind_unix_listener(path: &str) -> Result<i32, String> {
    ensure_parent_dir(path);
    if let Ok(cpath) = CString::new(path) {
        unsafe {
            unlink(cpath.as_ptr());
        }
    }
    let (addr, addrlen) = encode_unix_addr(path)?;
    let fd = unsafe { socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0) };
    if fd < 0 {
        return Err(format!("socket({path}) failed: errno={}", last_errno()));
    }
    if unsafe { bind(fd, (&addr as *const SockAddrUn).cast::<c_void>(), addrlen) } < 0 {
        let err = last_errno();
        unsafe {
            close(fd);
        }
        return Err(format!("bind({path}) failed: errno={err}"));
    }
    if let Ok(cpath) = CString::new(path) {
        unsafe {
            chmod(cpath.as_ptr(), 0o600);
        }
    }
    if unsafe { listen(fd, 16) } < 0 {
        let err = last_errno();
        unsafe {
            close(fd);
        }
        return Err(format!("listen({path}) failed: errno={err}"));
    }
    Ok(fd)
}

pub fn connect_unix_blocking(path: &str, timeout_secs: i64) -> Result<i32, i32> {
    let Ok((addr, addrlen)) = encode_unix_addr(path) else {
        return Err(ENOENT);
    };
    let fd = unsafe { socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0) };
    if fd < 0 {
        return Err(last_errno());
    }
    set_socket_timeout(fd, timeout_secs);
    if unsafe { connect(fd, (&addr as *const SockAddrUn).cast::<c_void>(), addrlen) } < 0 {
        let err = last_errno();
        unsafe {
            close(fd);
        }
        return Err(err);
    }
    Ok(fd)
}

pub fn nprocessors_online() -> i64 {
    let n = unsafe { sysconf(SC_NPROCESSORS_ONLN) };
    if n < 1 { 1 } else { n as i64 }
}
