#[cfg(target_os = "wasi")]
mod wasi;
#[cfg(target_os = "wasi")]
use wasi as uu_truncate;

uucore::bin!(uu_truncate);
