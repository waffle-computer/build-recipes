#[cfg(target_os = "wasi")]
mod wasi;
#[cfg(target_os = "wasi")]
use wasi as uu_tee;

uucore::bin!(uu_tee);
