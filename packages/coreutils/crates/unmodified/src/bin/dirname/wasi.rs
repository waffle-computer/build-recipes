//! Outside Unix, upstream answers `.` with status 0 for a folder whose name isn't UTF-8. A script
//! would go on in the wrong folder, so this entry refuses such a name. It goes away once Rust has a
//! Unix target for Waffle.

extern crate uu_dirname as upstream;

use std::ffi::{OsStr, OsString};
use uucore::display::Quotable;

pub fn uumain(args: impl uucore::Args) -> i32 {
    let args: Vec<OsString> = args.collect();
    if let Some(name) = refused_name(&args) {
        eprintln!(
            "dirname: {}: folder names that aren't UTF-8 are not supported",
            name.quote()
        );
        return 1;
    }
    upstream::uumain(args.into_iter())
}

fn refused_name(args: &[OsString]) -> Option<OsString> {
    // Upstream answers `--help` and `--version`, and reports arguments that don't parse.
    let matches = upstream::uu_app().try_get_matches_from(args).ok()?;
    let mut names = matches.get_many::<OsString>("dir")?;
    names.find(|name| !has_text_folder(name)).cloned()
}

fn has_text_folder(name: &OsStr) -> bool {
    let bytes = name.as_encoded_bytes();
    // Slashes at the end belong to the last name.
    let end = last_position(bytes, |byte| byte != b'/').map_or(0, |last| last + 1);
    let folder = last_position(&bytes[..end], |byte| byte == b'/').unwrap_or(0);
    std::str::from_utf8(&bytes[..folder]).is_ok()
}

fn last_position(bytes: &[u8], is_match: impl Fn(u8) -> bool) -> Option<usize> {
    bytes.iter().rposition(|byte| is_match(*byte))
}
