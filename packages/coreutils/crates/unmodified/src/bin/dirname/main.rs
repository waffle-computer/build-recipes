#[cfg(target_os = "wasi")]
mod wasi;
#[cfg(target_os = "wasi")]
use wasi as uu_dirname;

uucore::bin!(uu_dirname);
