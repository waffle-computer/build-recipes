use std::sync::atomic::{AtomicI32, Ordering};

static CLOSED_WRITE: AtomicI32 = AtomicI32::new(0);

uucore::bin_inner!(uu_echo, {
    if let Err(error) = std::io::Write::flush(&mut std::io::stdout()) {
        eprintln!("Error flushing stdout: {error}");
    }
    let errno = CLOSED_WRITE.load(Ordering::Relaxed);
    if errno != 0 {
        eprintln!(
            "echo: write error: {}",
            std::io::Error::from_raw_os_error(errno)
        );
        std::process::exit(1);
    }
});

#[cfg(target_os = "wasi")]
mod stdout_writes {
    use std::ffi::c_int;
    use std::sync::atomic::Ordering;

    const EBADF: i32 = 8;
    const STDOUT: c_int = 1;

    #[repr(C)]
    struct IoVec {
        pointer: *const u8,
        length: usize,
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

    /// Records a failed write to a closed stdout, which Rust's stdout reports as success.
    fn record_closed(fd: c_int, length: usize, result: isize) -> isize {
        if fd == STDOUT
            && length > 0
            && result < 0
            && std::io::Error::last_os_error().raw_os_error() == Some(EBADF)
        {
            super::CLOSED_WRITE.store(EBADF, Ordering::Relaxed);
        }
        result
    }

    unsafe extern "C" {
        fn __real_write(fd: c_int, buffer: *const u8, length: usize) -> isize;
        fn __real_writev(fd: c_int, iovs: *const IoVec, count: c_int) -> isize;
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn __wrap_write(fd: c_int, buffer: *const u8, length: usize) -> isize {
        record_closed(fd, length, unsafe { __real_write(fd, buffer, length) })
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn __wrap_writev(fd: c_int, iovs: *const IoVec, count: c_int) -> isize {
        let length = payload_length(iovs, count);
        record_closed(fd, length, unsafe { __real_writev(fd, iovs, count) })
    }
}
