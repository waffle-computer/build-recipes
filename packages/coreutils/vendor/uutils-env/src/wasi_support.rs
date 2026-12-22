// Local WASI execution and restrictions for upstream env. See ../wasi.patch and provenance.json.
use std::ffi::{CStr, CString, c_char, c_int};
use std::io;
use uucore::error::{UResult, USimpleError};

pub fn validate_options(matches: &clap::ArgMatches) -> UResult<()> {
    let signal_option = ["ignore-signal", "default-signal", "block-signal"]
        .into_iter()
        .any(|option| matches.contains_id(option));
    if signal_option || matches.get_flag("list-signal-handling") {
        return Err(USimpleError::new(
            125,
            "signal options are unsupported on WASI",
        ));
    }
    Ok(())
}

/// Becomes `program`, which libc looks for in PATH. Returns only when that failed.
pub fn execvp(program: &CStr, argv: &[CString]) -> io::Error {
    let mut pointers: Vec<*const c_char> = argv.iter().map(|text| text.as_ptr()).collect();
    pointers.push(std::ptr::null());
    // SAFETY: both strings and the list end with a NUL, and outlive the call.
    unsafe { libc_execvp(program.as_ptr(), pointers.as_ptr()) };
    io::Error::last_os_error()
}

unsafe extern "C" {
    #[link_name = "execvp"]
    fn libc_execvp(file: *const c_char, argv: *const *const c_char) -> c_int;
}
