//! Outside Unix, upstream answers `.` with status 0 for a folder whose name isn't UTF-8. A script
//! would go on in the wrong folder, so this entry refuses such a name. It goes away once Rust has a
//! Unix target for Waffle.

extern crate uu_dirname as upstream;

use std::ffi::{OsStr, OsString};
use uucore::display::Quotable;

pub fn uumain(args: impl uucore::Args) -> i32 {
    let args: Vec<OsString> = args.collect();
    if let Some(name) = args.iter().skip(1).find(|name| !has_text_folder(name)) {
        eprintln!(
            "dirname: {}: folder names that aren't UTF-8 are not supported",
            name.quote()
        );
        return 1;
    }
    upstream::uumain(args.into_iter())
}

fn has_text_folder(name: &OsStr) -> bool {
    let bytes = name.as_encoded_bytes();
    let last_slash = bytes.iter().rposition(|byte| *byte == b'/').unwrap_or(0);
    std::str::from_utf8(&bytes[..last_slash]).is_ok()
}
