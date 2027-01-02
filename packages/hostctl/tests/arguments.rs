#![cfg(unix)]

use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::process::Command;

#[test]
fn rejects_non_utf8_arguments_without_panicking() {
    let output = Command::new(env!("CARGO_BIN_EXE_hostctl"))
        .arg("open")
        .arg(OsStr::from_bytes(b"./notes-\xff"))
        .output()
        .expect("run hostctl");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr, b"hostctl: arguments must be valid UTF-8\n");
}
