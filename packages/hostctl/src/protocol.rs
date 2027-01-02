//! NDJSON wire protocol over `/run/waffle-host.sock` for `hostctl`.

use std::path::Path;

use crate::json::{JsonValue, parse_json, write_json_string};

pub const MAX_HOSTCTL_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_REQUEST_BYTES: usize = 16 * 1024;

const FIELD_TYPE: &str = "type";
const FIELD_DATA: &str = "data";
const FIELD_CODE: &str = "code";
const FIELD_MESSAGE: &str = "message";

const FRAME_STDOUT: &str = "stdout";
const FRAME_STDERR: &str = "stderr";
const FRAME_EXIT: &str = "exit";
const FRAME_ERROR: &str = "error";
const FRAME_CANCEL: &str = "cancel";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostFrame {
    Stdout(String),
    Stderr(String),
    Exit(i32),
    Error { message: String, code: i32 },
}

pub fn encode_request(cmd: &str, argv: &[String], cwd: Option<&Path>) -> Result<String, String> {
    let mut out = String::from("{\"cmd\":");
    write_json_string(&mut out, cmd);
    out.push_str(",\"argv\":[");
    for (idx, arg) in argv.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_json_string(&mut out, arg);
    }
    out.push(']');
    if let Some(path) = cwd.and_then(Path::to_str) {
        out.push_str(",\"cwd\":");
        write_json_string(&mut out, path);
    }
    out.push_str("}\n");
    if out.len() > MAX_REQUEST_BYTES {
        return Err(String::from("request exceeds 16 KiB limit"));
    }
    Ok(out)
}

pub fn encode_cancel() -> &'static str {
    concat!("{\"type\":\"", "cancel", "\"}\n")
}

pub fn parse_host_frame(line: &str) -> Result<HostFrame, String> {
    if line.len() > MAX_HOSTCTL_FRAME_BYTES {
        return Err(String::from("host frame exceeds 64 KiB limit"));
    }
    let val = parse_json(line)?;
    let kind = val
        .field(FIELD_TYPE)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| String::from("missing string field `type`"))?;
    match kind {
        FRAME_STDOUT => {
            let data = val
                .field(FIELD_DATA)
                .and_then(JsonValue::as_str)
                .ok_or_else(|| String::from("stdout frame missing `data`"))?;
            Ok(HostFrame::Stdout(String::from(data)))
        }
        FRAME_STDERR => {
            let data = val
                .field(FIELD_DATA)
                .and_then(JsonValue::as_str)
                .ok_or_else(|| String::from("stderr frame missing `data`"))?;
            Ok(HostFrame::Stderr(String::from(data)))
        }
        FRAME_EXIT => {
            let code = val
                .field(FIELD_CODE)
                .and_then(JsonValue::as_i64)
                .ok_or_else(|| String::from("exit frame missing integer `code`"))?;
            Ok(HostFrame::Exit(code.clamp(0, 255) as i32))
        }
        FRAME_ERROR => {
            let message = val
                .field(FIELD_MESSAGE)
                .and_then(JsonValue::as_str)
                .ok_or_else(|| String::from("error frame missing `message`"))?;
            let code = val
                .field(FIELD_CODE)
                .and_then(JsonValue::as_i64)
                .unwrap_or(1)
                .clamp(1, 255) as i32;
            Ok(HostFrame::Error {
                message: String::from(message),
                code,
            })
        }
        FRAME_CANCEL => Err(String::from("unexpected cancel frame from host")),
        other => Err(format!("unsupported host frame type `{other}`")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn omits_unavailable_paths_without_substituting_another_directory() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let cwd = Path::new(OsStr::from_bytes(b"/home/user/\xff"));
        let args = [String::from(".")];
        let expected = "{\"cmd\":\"open\",\"argv\":[\".\"]}\n";
        assert_eq!(encode_request("open", &args, Some(cwd)).unwrap(), expected);
        assert_eq!(encode_request("open", &args, None).unwrap(), expected);
        let valid = Path::new("/home/user/\u{fffd}");
        assert!(
            encode_request("open", &args, Some(valid))
                .unwrap()
                .contains("/home/user/\u{fffd}")
        );
    }

    #[test]
    fn encodes_requests_and_parses_all_host_frames() {
        let req = encode_request(
            "pkg",
            &[String::from("install"), String::from("jq")],
            Some(Path::new("/home/user")),
        );
        assert_eq!(
            req,
            Ok(String::from(
                "{\"cmd\":\"pkg\",\"argv\":[\"install\",\"jq\"],\"cwd\":\"/home/user\"}\n"
            ))
        );
        assert_eq!(encode_cancel(), "{\"type\":\"cancel\"}\n");
        assert_eq!(
            parse_host_frame(r#"{"type":"stdout","data":"OPFS: ok\n"}"#),
            Ok(HostFrame::Stdout(String::from("OPFS: ok\n")))
        );
        assert_eq!(
            parse_host_frame(r#"{"type":"stderr","data":"busy\n"}"#),
            Ok(HostFrame::Stderr(String::from("busy\n")))
        );
        assert_eq!(
            parse_host_frame(r#"{"type":"exit","code":0}"#),
            Ok(HostFrame::Exit(0))
        );
        assert_eq!(
            parse_host_frame(r#"{"type":"error","message":"confirmation declined","code":1}"#),
            Ok(HostFrame::Error {
                message: String::from("confirmation declined"),
                code: 1
            })
        );
        assert!(parse_host_frame(r#"{"type":"bogus"}"#).is_err());
    }
}
