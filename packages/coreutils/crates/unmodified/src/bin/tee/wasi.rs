//! Upstream ignores SIGPIPE for `-p` and SIGINT for `-i` only when it builds for Unix, and Rust
//! opens a closed standard output or error again only there. This entry does both before upstream starts.
//! It goes away once Rust has a Unix target for Waffle.

extern crate uu_tee as upstream;

use rustix::fd::BorrowedFd;
use rustix::io::Errno;
use std::ffi::{OsString, c_int};
use std::fs::File;
use std::io;

const SIGINT: c_int = 2;
const SIGPIPE: c_int = 13;
/// Both are values that C's `signal.h` keeps free of functions.
const SIG_IGN: usize = usize::MAX - 1;
const SIG_ERR: usize = usize::MAX;

unsafe extern "C" {
    fn signal(number: c_int, handler: usize) -> usize;
}

pub fn uumain(args: impl uucore::Args) -> i32 {
    let args: Vec<OsString> = args.collect();
    let prepared = hold_closed_outputs().and_then(|held| {
        ignore_signals(&args)?;
        Ok(held)
    });
    match prepared {
        Ok(_held) => upstream::uumain(args.into_iter()),
        Err(error) => {
            eprintln!("tee: {error}");
            1
        }
    }
}

fn ignore_signals(args: &[OsString]) -> io::Result<()> {
    // Upstream reports arguments that don't parse.
    let Ok(matches) = upstream::uu_app().try_get_matches_from(args) else {
        return Ok(());
    };
    if matches.get_flag("ignore-interrupts") {
        ignore(SIGINT)?;
    }
    if matches.get_flag("ignore-pipe-errors") || matches.contains_id("output-error") {
        ignore(SIGPIPE)?;
    }
    Ok(())
}

fn ignore(number: c_int) -> io::Result<()> {
    // SAFETY: `SIG_IGN` names no function, so nothing of this program runs on the signal.
    if unsafe { signal(number, SIG_IGN) } == SIG_ERR {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Opens a directory in place of a closed standard output or error. Otherwise the first output file
/// would get its number, and every byte twice or the error messages. Writes to a directory fail as
/// they do on a closed descriptor.
fn hold_closed_outputs() -> io::Result<Vec<File>> {
    let mut held = Vec::new();
    while is_closed(rustix::stdio::stdout()) || is_closed(rustix::stdio::stderr()) {
        held.push(File::open("/")?);
    }
    Ok(held)
}

fn is_closed(descriptor: BorrowedFd) -> bool {
    rustix::fs::fcntl_getfl(descriptor) == Err(Errno::BADF)
}
