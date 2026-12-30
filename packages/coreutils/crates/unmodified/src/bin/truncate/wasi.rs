//! `-o` counts in blocks of the file. Outside Unix, upstream doesn't ask for their size and takes
//! 512 bytes, so the file would get the wrong length. This entry refuses the option. It goes away
//! once Rust has a Unix target for Waffle.

extern crate uu_truncate as upstream;

use std::ffi::OsString;

pub fn uumain(args: impl uucore::Args) -> i32 {
    let args: Vec<OsString> = args.collect();
    if counts_in_blocks(&args) {
        eprintln!("truncate: --io-blocks is not supported");
        return 1;
    }
    upstream::uumain(args.into_iter())
}

fn counts_in_blocks(args: &[OsString]) -> bool {
    // Upstream reports arguments that don't parse.
    let matches = upstream::uu_app().try_get_matches_from(args);
    matches.is_ok_and(|matches| matches.get_flag("io-blocks"))
}
