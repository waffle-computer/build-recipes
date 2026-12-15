//! Strict `/etc/init.toml` v1 parser (version, shutdown_timeout_ms, [console], [env]).

pub const SUPPORTED_CONFIG_VERSION: u64 = 1;
pub const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 2000;
pub const MIN_SHUTDOWN_TIMEOUT_MS: u64 = 100;
pub const MAX_SHUTDOWN_TIMEOUT_MS: u64 = 60_000;
pub const DEFAULT_FALLBACK_SHELL: &str = "/bin/sh";
pub const DEFAULT_CWD: &str = "/";
pub const DEFAULT_PATH_ENV: &str = "/usr/bin:/bin:/sbin";

const SECTION_CONSOLE: &str = "console";
const SECTION_ENV: &str = "env";

const KEY_VERSION: &str = "version";
const KEY_SHUTDOWN_TIMEOUT_MS: &str = "shutdown_timeout_ms";
const KEY_COMMAND: &str = "command";
const KEY_ARGV: &str = "argv";
const KEY_CWD: &str = "cwd";
const KEY_RESPAWN: &str = "respawn";
const KEY_MOTD: &str = "motd";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsoleConfig {
    pub command: Vec<String>,
    pub cwd: String,
    pub respawn: bool,
    pub motd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitConfig {
    pub version: u64,
    pub shutdown_timeout_ms: u64,
    pub console: ConsoleConfig,
    pub env: Vec<(String, String)>,
}

impl InitConfig {
    pub fn fallback() -> Self {
        Self {
            version: SUPPORTED_CONFIG_VERSION,
            shutdown_timeout_ms: DEFAULT_SHUTDOWN_TIMEOUT_MS,
            console: ConsoleConfig {
                command: vec![String::from(DEFAULT_FALLBACK_SHELL)],
                cwd: String::from(DEFAULT_CWD),
                respawn: false,
                motd: None,
            },
            env: vec![(String::from("PATH"), String::from(DEFAULT_PATH_ENV))],
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Section {
    Root,
    Console,
    Env,
}

struct PartialConfig {
    version: Option<u64>,
    shutdown_timeout_ms: u64,
    command_array: Option<Vec<String>>,
    command_scalar: Option<String>,
    argv: Option<Vec<String>>,
    cwd: String,
    respawn: bool,
    motd: Option<String>,
    env: Vec<(String, String)>,
}

impl PartialConfig {
    fn new() -> Self {
        Self {
            version: None,
            shutdown_timeout_ms: DEFAULT_SHUTDOWN_TIMEOUT_MS,
            command_array: None,
            command_scalar: None,
            argv: None,
            cwd: String::from(DEFAULT_CWD),
            respawn: false,
            motd: None,
            env: Vec::new(),
        }
    }

    fn finish(self) -> Result<InitConfig, String> {
        let version = self.version.unwrap_or(SUPPORTED_CONFIG_VERSION);
        if version != SUPPORTED_CONFIG_VERSION {
            return Err(format!(
                "unsupported init.toml version {version} (expected {SUPPORTED_CONFIG_VERSION})"
            ));
        }
        let command = resolve_console_command(self.command_array, self.command_scalar, self.argv)?;
        Ok(InitConfig {
            version,
            shutdown_timeout_ms: self.shutdown_timeout_ms,
            console: ConsoleConfig {
                command,
                cwd: self.cwd,
                respawn: self.respawn,
                motd: self.motd,
            },
            env: self.env,
        })
    }
}

fn resolve_console_command(
    command_array: Option<Vec<String>>,
    command_scalar: Option<String>,
    argv: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    if let Some(arr) = command_array {
        if argv.is_some() {
            return Err(String::from(
                "[console] cannot combine array `command` with `argv`",
            ));
        }
        if arr.is_empty() || arr[0].is_empty() {
            return Err(String::from("[console].command must be a non-empty array"));
        }
        return Ok(arr);
    }
    if let Some(bin) = command_scalar {
        if bin.is_empty() {
            return Err(String::from("[console].command cannot be empty"));
        }
        let mut resolved = argv.unwrap_or_else(|| vec![bin.clone()]);
        if resolved.is_empty() {
            resolved.push(bin);
        } else if resolved[0] != bin {
            resolved.insert(0, bin);
        }
        return Ok(resolved);
    }
    if argv.is_some() {
        return Err(String::from("[console].argv requires [console].command"));
    }
    Ok(vec![String::from(DEFAULT_FALLBACK_SHELL)])
}

pub fn parse_init_toml(input: &str) -> Result<InitConfig, String> {
    let mut section = Section::Root;
    let mut partial = PartialConfig::new();
    for (idx, raw_line) in input.lines().enumerate() {
        let line_no = idx + 1;
        let line = strip_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            section = parse_section_header(line, line_no)?;
            continue;
        }
        let (key, value) = split_key_value(line, line_no)?;
        apply_entry(section, key, value, line_no, &mut partial)?;
    }
    partial.finish()
}

fn parse_section_header(line: &str, line_no: usize) -> Result<Section, String> {
    if !line.ends_with(']') {
        return Err(format!("line {line_no}: unclosed section header"));
    }
    let name = line[1..line.len() - 1].trim();
    match name {
        SECTION_CONSOLE => Ok(Section::Console),
        SECTION_ENV => Ok(Section::Env),
        _ => Err(format!("line {line_no}: unknown section [{name}]")),
    }
}

fn split_key_value(line: &str, line_no: usize) -> Result<(&str, &str), String> {
    let Some((raw_key, raw_val)) = line.split_once('=') else {
        return Err(format!("line {line_no}: expected key = value"));
    };
    let key = raw_key.trim();
    let val = raw_val.trim();
    if key.is_empty() || val.is_empty() {
        return Err(format!("line {line_no}: empty key or value"));
    }
    Ok((key, val))
}

fn apply_entry(
    section: Section,
    key: &str,
    val: &str,
    line_no: usize,
    out: &mut PartialConfig,
) -> Result<(), String> {
    match section {
        Section::Root => apply_root_entry(key, val, line_no, out),
        Section::Console => apply_console_entry(key, val, line_no, out),
        Section::Env => apply_env_entry(key, val, line_no, out),
    }
}

fn apply_root_entry(
    key: &str,
    val: &str,
    line_no: usize,
    out: &mut PartialConfig,
) -> Result<(), String> {
    match key {
        KEY_VERSION => {
            out.version = Some(parse_u64(val, line_no)?);
            Ok(())
        }
        KEY_SHUTDOWN_TIMEOUT_MS => {
            let ms = parse_u64(val, line_no)?;
            if !(MIN_SHUTDOWN_TIMEOUT_MS..=MAX_SHUTDOWN_TIMEOUT_MS).contains(&ms) {
                return Err(format!(
                    "line {line_no}: shutdown_timeout_ms must be {MIN_SHUTDOWN_TIMEOUT_MS}..={MAX_SHUTDOWN_TIMEOUT_MS}"
                ));
            }
            out.shutdown_timeout_ms = ms;
            Ok(())
        }
        _ => Err(format!("line {line_no}: unknown top-level key `{key}`")),
    }
}

fn apply_console_entry(
    key: &str,
    val: &str,
    line_no: usize,
    out: &mut PartialConfig,
) -> Result<(), String> {
    match key {
        KEY_COMMAND => {
            if out.command_array.is_some() || out.command_scalar.is_some() {
                return Err(format!("line {line_no}: duplicate [console].command"));
            }
            if val.starts_with('[') {
                out.command_array = Some(parse_string_array(val, line_no)?);
                return Ok(());
            }
            out.command_scalar = Some(parse_toml_string(val, line_no)?);
            Ok(())
        }
        KEY_ARGV => {
            if out.argv.is_some() {
                return Err(format!("line {line_no}: duplicate [console].argv"));
            }
            out.argv = Some(parse_string_array(val, line_no)?);
            Ok(())
        }
        KEY_CWD => {
            let cwd = parse_toml_string(val, line_no)?;
            if !cwd.starts_with('/') {
                return Err(format!("line {line_no}: [console].cwd must be absolute"));
            }
            out.cwd = cwd;
            Ok(())
        }
        KEY_RESPAWN => {
            out.respawn = parse_bool(val, line_no)?;
            Ok(())
        }
        KEY_MOTD => {
            let motd = parse_toml_string(val, line_no)?;
            out.motd = if motd.is_empty() { None } else { Some(motd) };
            Ok(())
        }
        _ => Err(format!("line {line_no}: unknown [console] key `{key}`")),
    }
}

fn apply_env_entry(
    key: &str,
    val: &str,
    line_no: usize,
    out: &mut PartialConfig,
) -> Result<(), String> {
    if !is_valid_env_key(key) {
        return Err(format!("line {line_no}: invalid [env] variable name `{key}`"));
    }
    let decoded = parse_toml_string(val, line_no)?;
    for (existing_key, existing_val) in &mut out.env {
        if existing_key == key {
            *existing_val = decoded;
            return Ok(());
        }
    }
    out.env.push((String::from(key), decoded));
    Ok(())
}

fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, &b) in bytes.iter().enumerate() {
        if in_double {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            continue;
        }
        if b == b'"' {
            in_double = true;
        } else if b == b'\'' {
            in_single = true;
        } else if b == b'#' {
            return &line[..idx];
        }
    }
    line
}

fn parse_u64(raw: &str, line_no: usize) -> Result<u64, String> {
    let cleaned = raw.replace('_', "");
    cleaned
        .parse::<u64>()
        .map_err(|_| format!("line {line_no}: expected unsigned integer, got `{raw}`"))
}

fn parse_bool(raw: &str, line_no: usize) -> Result<bool, String> {
    match raw {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(format!("line {line_no}: expected boolean, got `{raw}`")),
    }
}

fn parse_string_array(raw: &str, line_no: usize) -> Result<Vec<String>, String> {
    if !raw.starts_with('[') || !raw.ends_with(']') {
        return Err(format!("line {line_no}: expected array [...]"));
    }
    let inner = raw[1..raw.len() - 1].trim();
    if inner.is_empty() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    let mut rest = inner;
    loop {
        let trimmed = rest.trim_start();
        if trimmed.is_empty() {
            break;
        }
        let (item, after) = parse_toml_string_prefix(trimmed, line_no)?;
        items.push(item);
        let tail = after.trim_start();
        if tail.is_empty() {
            break;
        }
        if let Some(next) = tail.strip_prefix(',') {
            rest = next;
            continue;
        }
        return Err(format!("line {line_no}: expected ',' in string array"));
    }
    Ok(items)
}

fn parse_toml_string(raw: &str, line_no: usize) -> Result<String, String> {
    let (decoded, rest) = parse_toml_string_prefix(raw, line_no)?;
    if !rest.trim().is_empty() {
        return Err(format!("line {line_no}: unexpected trailing text after string"));
    }
    Ok(decoded)
}

fn parse_toml_string_prefix(raw: &str, line_no: usize) -> Result<(String, &str), String> {
    let (decoded, rest) = if let Some(after_open) = raw.strip_prefix('\'') {
        let Some(end) = after_open.find('\'') else {
            return Err(format!("line {line_no}: unterminated literal string"));
        };
        (String::from(&after_open[..end]), &after_open[end + 1..])
    } else if let Some(after_open) = raw.strip_prefix('"') {
        decode_basic_toml_string(after_open, line_no)?
    } else {
        return Err(format!("line {line_no}: expected quoted string"));
    };
    if decoded.contains('\0') {
        return Err(format!("line {line_no}: NUL byte is not allowed in string"));
    }
    Ok((decoded, rest))
}

fn decode_basic_toml_string(input: &str, line_no: usize) -> Result<(String, &str), String> {
    let mut out = String::new();
    let mut chars = input.char_indices();
    while let Some((idx, ch)) = chars.next() {
        if ch == '"' {
            return Ok((out, &input[idx + 1..]));
        }
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let Some((_, esc)) = chars.next() else {
            return Err(format!("line {line_no}: unterminated escape sequence"));
        };
        decode_toml_escape(esc, &mut chars, &mut out, line_no)?;
    }
    Err(format!("line {line_no}: unterminated double-quoted string"))
}

fn decode_toml_escape(
    esc: char,
    chars: &mut std::str::CharIndices<'_>,
    out: &mut String,
    line_no: usize,
) -> Result<(), String> {
    match esc {
        '"' => out.push('"'),
        '\\' => out.push('\\'),
        'n' => out.push('\n'),
        'r' => out.push('\r'),
        't' => out.push('\t'),
        'b' => out.push('\x08'),
        'f' => out.push('\x0c'),
        'u' => out.push(read_unicode_scalar(chars, 4, line_no)?),
        'U' => out.push(read_unicode_scalar(chars, 8, line_no)?),
        _ => return Err(format!("line {line_no}: unsupported escape \\{esc}")),
    }
    Ok(())
}

fn read_unicode_scalar(
    chars: &mut std::str::CharIndices<'_>,
    digits: usize,
    line_no: usize,
) -> Result<char, String> {
    let mut value: u32 = 0;
    for _ in 0..digits {
        let Some((_, ch)) = chars.next() else {
            return Err(format!("line {line_no}: truncated unicode escape"));
        };
        let Some(d) = ch.to_digit(16) else {
            return Err(format!("line {line_no}: invalid hex digit `{ch}`"));
        };
        value = (value << 4) | d;
    }
    char::from_u32(value).ok_or_else(|| format!("line {line_no}: invalid unicode scalar"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_TOML: &str = r#"
# Waffle OS default init configuration
version = 1
shutdown_timeout_ms = 2000

[console]
command = ["/bin/bash", "--login"]
cwd = "/home/user"
respawn = false
motd = "/etc/motd"

[env]
PATH = "/usr/bin:/bin:/sbin"
HOME = "/home/user"
TERMCAP = "xterm-256color|xterm:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:"
"#;

    #[test]
    fn parses_revision4_default_init_toml() {
        let Ok(cfg) = parse_init_toml(SAMPLE_TOML) else {
            panic!("expected valid init.toml");
        };
        assert_eq!(cfg.version, 1);
        assert_eq!(cfg.shutdown_timeout_ms, 2000);
        assert_eq!(cfg.console.command, vec!["/bin/bash", "--login"]);
        assert_eq!(cfg.console.cwd, "/home/user");
        assert!(!cfg.console.respawn);
        assert_eq!(cfg.console.motd.as_deref(), Some("/etc/motd"));
        assert_eq!(
            cfg.env.get(2).map(|(k, v)| (k.as_str(), v.as_str())),
            Some((
                "TERMCAP",
                r"xterm-256color|xterm:co#80:li#24:am:ce=\E[K:up=\E[A:le=^H:cl=\E[H\E[2J:"
            ))
        );
    }

    #[test]
    fn supports_scalar_command_with_argv() {
        let toml = "version = 1\n[console]\ncommand = \"/bin/dash\"\nargv = [\"-l\"]\n";
        let Ok(cfg) = parse_init_toml(toml) else {
            panic!("expected valid scalar command");
        };
        assert_eq!(cfg.console.command, vec!["/bin/dash", "-l"]);
    }

    #[test]
    fn rejects_unknown_sections_keys_and_versions() {
        assert!(parse_init_toml("version = 2\n").is_err());
        assert!(parse_init_toml("unknown_key = 1\n").is_err());
        assert!(parse_init_toml("[service.foo]\ncommand = [\"/bin/true\"]\n").is_err());
        assert!(parse_init_toml("[console]\nbogus = true\n").is_err());
        assert!(parse_init_toml("shutdown_timeout_ms = 5\n").is_err());
    }

    #[test]
    fn rejects_duplicate_command_and_nul_bytes() {
        assert!(
            parse_init_toml(
                "version = 1\n[console]\ncommand = [\"/bin/sh\"]\ncommand = \"/bin/dash\"\n"
            )
            .is_err()
        );
        assert!(
            parse_init_toml(
                "version = 1\n[console]\ncommand = \"/bin/dash\"\ncommand = [\"/bin/sh\"]\n"
            )
            .is_err()
        );
        assert!(
            parse_init_toml(
                "version = 1\n[console]\ncommand = [\"/bin/sh\", \"arg\\u0000tail\"]\n"
            )
            .is_err()
        );
        assert!(
            parse_init_toml(
                "version = 1\n[console]\ncommand = \"/bin/sh\"\nargv = [\"-c\", \"a\\U00000000b\"]\n"
            )
            .is_err()
        );
        assert!(parse_init_toml("version = 1\n[console]\ncwd = \"/tmp\\u0000\"\n").is_err());
        assert!(parse_init_toml("version = 1\n[env]\nFOO = 'bar\0baz'\n").is_err());
    }
}
