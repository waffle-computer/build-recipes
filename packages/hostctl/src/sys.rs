//! Exact WASI-libc (`waffle-v0.4.26`) FFI bindings for `hostctl`.

use std::ffi::{c_int, c_void};
use std::mem::size_of;

pub const FD_STDOUT: i32 = 1;
pub const FD_STDERR: i32 = 2;

pub const O_NONBLOCK: i32 = 0x0004;
pub const O_CLOEXEC: i32 = 0x2000_0000;
pub const F_GETFL: i32 = 3;
pub const F_SETFL: i32 = 4;

pub const AF_UNIX: i32 = 3;
pub const SOCK_STREAM: i32 = 6;
pub const SOCK_CLOEXEC: i32 = 0x2000;
pub const MSG_NOSIGNAL: i32 = 0x4000;
pub const SHUT_WR: i32 = 2;

pub const POLLIN: i16 = 0x0001;
pub const POLLOUT: i16 = 0x0002;
pub const POLLERR: i16 = 0x1000;
pub const POLLHUP: i16 = 0x2000;
pub const POLLNVAL: i16 = 0x4000;

pub const SIGINT: i32 = 2;
pub const SIGPIPE: i32 = 13;
pub const SIGTERM: i32 = 15;
// Waffle wasi-libc `<signal.h>` defines `SIG_IGN` as `((void (*)(int))-2)`
// because table slot 1 can hold a real handler.
pub const SIG_IGN: usize = usize::MAX - 1;

pub const EAGAIN: i32 = 6;
pub const EBADF: i32 = 8;
pub const ECONNREFUSED: i32 = 14;
pub const EINTR: i32 = 27;
pub const ENOENT: i32 = 44;
pub const EPIPE: i32 = 64;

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

const _: () = assert!(size_of::<PollFd>() == 8);
const _: () = assert!(size_of::<SigSet>() == 128);
const _: () = assert!(size_of::<SigAction>() == 140);
const _: () = assert!(size_of::<SockAddrUn>() == 110);
const _: () = assert!(SIG_IGN == -2isize as usize);

unsafe extern "C" {
    fn __errno_location() -> *mut c_int;
    pub fn sigaction(sig: i32, act: *const SigAction, oldact: *mut SigAction) -> i32;
    pub fn pipe2(fds: *mut i32, flags: i32) -> i32;
    pub fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    pub fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    pub fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
    pub fn connect(fd: i32, addr: *const c_void, addrlen: u32) -> i32;
    pub fn send(fd: i32, buf: *const c_void, len: usize, flags: i32) -> isize;
    pub fn recv(fd: i32, buf: *mut c_void, len: usize, flags: i32) -> isize;
    pub fn shutdown(fd: i32, how: i32) -> i32;
    pub fn read(fd: i32, buf: *mut c_void, count: usize) -> isize;
    pub fn write(fd: i32, buf: *const c_void, count: usize) -> isize;
    pub fn close(fd: i32) -> i32;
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

pub fn make_cloexec_pipe() -> Result<(i32, i32), i32> {
    let mut fds = [-1i32; 2];
    if unsafe { pipe2(fds.as_mut_ptr(), O_CLOEXEC) } < 0 {
        return Err(last_errno());
    }
    if let Err(err) = set_nonblock(fds[0]).and_then(|()| set_nonblock(fds[1])) {
        unsafe {
            close(fds[0]);
            close(fds[1]);
        }
        return Err(err);
    }
    Ok((fds[0], fds[1]))
}

pub fn install_signal_handler(sig: i32, handler: usize) -> Result<(), i32> {
    let act = SigAction {
        sa_handler: handler,
        sa_mask: SigSet::empty(),
        sa_flags: 0,
        sa_restorer: 0,
    };
    if unsafe { sigaction(sig, &act, std::ptr::null_mut()) } < 0 {
        return Err(last_errno());
    }
    Ok(())
}

pub fn connect_unix(path: &str) -> Result<i32, i32> {
    let bytes = path.as_bytes();
    if bytes.is_empty() || bytes.len() >= UNIX_PATH_MAX || bytes.contains(&0) {
        return Err(ENOENT);
    }
    let mut addr = SockAddrUn {
        sun_family: AF_UNIX as u16,
        sun_path: [0u8; UNIX_PATH_MAX],
    };
    addr.sun_path[..bytes.len()].copy_from_slice(bytes);
    let addrlen = (2 + bytes.len() + 1) as u32;
    let fd = unsafe { socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0) };
    if fd < 0 {
        return Err(last_errno());
    }
    if unsafe { connect(fd, (&addr as *const SockAddrUn).cast::<c_void>(), addrlen) } < 0 {
        let err = last_errno();
        unsafe {
            close(fd);
        }
        return Err(err);
    }
    Ok(fd)
}

pub fn write_all(fd: i32, bytes: &[u8]) -> Result<(), i32> {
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
        return Err(last_errno());
    }
    Ok(())
}
