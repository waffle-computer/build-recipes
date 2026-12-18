#[cfg(not(target_os = "wasi"))]
pub fn initialize() {}

#[cfg(not(target_os = "wasi"))]
pub fn finish(_util: &str) {
    let _ = std::io::Write::flush(&mut std::io::stdout());
}

#[cfg(target_os = "wasi")]
mod wasi {
    use std::ffi::c_int;
    use std::io::{Error, Write};
    use std::sync::atomic::{AtomicI32, AtomicU16, Ordering};

    const EBADF: i32 = 8;
    const STDOUT: c_int = 1;
    /// No process holds this descriptor, so a write to it fails with EBADF.
    const CLOSED_DESCRIPTOR: c_int = -1;
    const FILETYPE_DIRECTORY: u8 = 3;

    static STDIN_INIT_ERRNO: AtomicU16 = AtomicU16::new(0);
    static STDOUT_INIT_ERRNO: AtomicU16 = AtomicU16::new(0);
    static CLOSED_STDOUT_WRITE: AtomicI32 = AtomicI32::new(0);

    #[repr(C)]
    struct IoVec {
        pointer: *const u8,
        length: usize,
    }

    #[repr(C)]
    struct Fdstat {
        filetype: u8,
        flags: u16,
        rights_base: u64,
        rights_inheriting: u64,
    }

    #[link(wasm_import_module = "wasi_snapshot_preview1")]
    unsafe extern "C" {
        fn fd_fdstat_get(fd: u32, stat: *mut Fdstat) -> u16;
    }

    fn probe_descriptor(fd: u32) -> u16 {
        let mut stat = Fdstat {
            filetype: 0,
            flags: 0,
            rights_base: 0,
            rights_inheriting: 0,
        };
        unsafe { fd_fdstat_get(fd, &mut stat) }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn waffle_fd_is_dir(fd: u32) -> u8 {
        let mut stat = Fdstat {
            filetype: 0,
            flags: 0,
            rights_base: 0,
            rights_inheriting: 0,
        };
        let errno = unsafe { fd_fdstat_get(fd, &mut stat) };
        u8::from(errno == 0 && stat.filetype == FILETYPE_DIRECTORY)
    }

    pub fn initialize() {
        STDIN_INIT_ERRNO.store(probe_descriptor(0), Ordering::Relaxed);
        STDOUT_INIT_ERRNO.store(probe_descriptor(1), Ordering::Relaxed);
    }

    pub fn finish(util: &str) {
        if let Err(error) = std::io::stdout().flush() {
            eprintln!("{util}: write error: {error}");
            std::process::exit(1);
        }
        let errno = CLOSED_STDOUT_WRITE.load(Ordering::Relaxed);
        if errno != 0 {
            eprintln!("{util}: write error: {}", Error::from_raw_os_error(errno));
            std::process::exit(1);
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn waffle_stdin_init_errno() -> u16 {
        STDIN_INIT_ERRNO.load(Ordering::Relaxed)
    }

    fn payload_length(iovs: *const IoVec, count: c_int) -> usize {
        let count = usize::try_from(count).unwrap_or(0);
        if count == 0 || iovs.is_null() {
            return 0;
        }
        unsafe { std::slice::from_raw_parts(iovs, count) }
            .iter()
            .fold(0, |total, iov| total.saturating_add(iov.length))
    }

    /// Runs one write and records a failed write to a closed stdout, which Rust's stdout reports
    /// as success. A program that started with stdout closed may since have opened a file as
    /// descriptor 1, so its stdout writes go to a descriptor nothing holds.
    fn observe_write(fd: c_int, length: usize, write: impl FnOnce(c_int) -> isize) -> isize {
        if fd != STDOUT {
            return write(fd);
        }
        let initially_closed = STDOUT_INIT_ERRNO.load(Ordering::Relaxed) != 0;
        if initially_closed && length == 0 {
            return 0;
        }
        let target = if initially_closed {
            CLOSED_DESCRIPTOR
        } else {
            fd
        };
        let result = write(target);
        if result < 0 && length > 0 && Error::last_os_error().raw_os_error() == Some(EBADF) {
            CLOSED_STDOUT_WRITE.store(EBADF, Ordering::Relaxed);
        }
        result
    }

    unsafe extern "C" {
        fn __real_write(fd: c_int, buffer: *const u8, length: usize) -> isize;
        fn __real_writev(fd: c_int, iovs: *const IoVec, count: c_int) -> isize;
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn __wrap_write(fd: c_int, buffer: *const u8, length: usize) -> isize {
        observe_write(fd, length, |target| unsafe {
            __real_write(target, buffer, length)
        })
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn __wrap_writev(fd: c_int, iovs: *const IoVec, count: c_int) -> isize {
        observe_write(fd, payload_length(iovs, count), |target| unsafe {
            __real_writev(target, iovs, count)
        })
    }
}

#[cfg(target_os = "wasi")]
pub use wasi::{finish, initialize};
