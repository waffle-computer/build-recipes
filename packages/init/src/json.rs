//! Minimal zero-dependency bounded JSON parser and encoder for init IPC.

const MAX_JSON_DEPTH: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub fn as_object(&self) -> Option<&[(String, JsonValue)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }

    pub fn field(&self, key: &str) -> Option<&JsonValue> {
        let entries = self.as_object()?;
        for (k, v) in entries {
            if k == key {
                return Some(v);
            }
        }
        None
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Int(v) if *v >= 0 => Some(*v as u64),
            _ => None,
        }
    }
}

pub fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = Parser::new(input);
    let value = parser.parse_value(0)?;
    parser.skip_ws();
    if !parser.is_eof() {
        return Err(String::from("unexpected trailing bytes in JSON"));
    }
    Ok(value)
}

pub fn write_json_string(out: &mut String, text: &str) {
    out.push('"');
    for ch in text.chars() {
        push_escaped_char(out, ch);
    }
    out.push('"');
}

fn push_escaped_char(out: &mut String, ch: char) {
    match ch {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        '\t' => out.push_str("\\t"),
        '\x08' => out.push_str("\\b"),
        '\x0c' => out.push_str("\\f"),
        c if (c as u32) < 0x20 => {
            let code = c as u32;
            out.push_str(&format!("\\u{code:04x}"));
        }
        c => out.push(c),
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn is_eof(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonValue, String> {
        if depth > MAX_JSON_DEPTH {
            return Err(String::from("JSON nesting depth exceeded"));
        }
        self.skip_ws();
        let byte = self
            .peek()
            .ok_or_else(|| String::from("unexpected end of JSON"))?;
        match byte {
            b'{' => self.parse_object(depth + 1),
            b'[' => self.parse_array(depth + 1),
            b'"' => self.parse_string().map(JsonValue::Str),
            b't' => self.expect_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.expect_literal(b"false", JsonValue::Bool(false)),
            b'n' => self.expect_literal(b"null", JsonValue::Null),
            b'-' | b'0'..=b'9' => self.parse_int(),
            _ => Err(format!("unexpected JSON token at byte {}", self.pos)),
        }
    }

    fn expect_literal(&mut self, lit: &[u8], value: JsonValue) -> Result<JsonValue, String> {
        let end = self.pos.saturating_add(lit.len());
        if self.bytes.get(self.pos..end) != Some(lit) {
            return Err(format!("invalid JSON literal at byte {}", self.pos));
        }
        self.pos = end;
        Ok(value)
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonValue, String> {
        self.bump();
        self.skip_ws();
        let mut entries = Vec::new();
        if self.peek() == Some(b'}') {
            self.bump();
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.bump() != Some(b':') {
                return Err(String::from("expected ':' in JSON object"));
            }
            let val = self.parse_value(depth)?;
            entries.push((key, val));
            self.skip_ws();
            match self.bump() {
                Some(b',') => continue,
                Some(b'}') => return Ok(JsonValue::Object(entries)),
                _ => return Err(String::from("expected ',' or '}' in JSON object")),
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonValue, String> {
        self.bump();
        self.skip_ws();
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.bump();
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.bump() {
                Some(b',') => continue,
                Some(b']') => return Ok(JsonValue::Array(items)),
                _ => return Err(String::from("expected ',' or ']' in JSON array")),
            }
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.bump() != Some(b'"') {
            return Err(String::from("expected '\"' for JSON string"));
        }
        let mut out = String::new();
        while let Some(b) = self.bump() {
            if b == b'"' {
                return Ok(out);
            }
            if b == b'\\' {
                self.parse_escape(&mut out)?;
                continue;
            }
            if b < 0x20 {
                return Err(String::from("unescaped control character in JSON string"));
            }
            self.push_utf8_char(b, &mut out)?;
        }
        Err(String::from("unterminated JSON string"))
    }

    fn push_utf8_char(&mut self, first: u8, out: &mut String) -> Result<(), String> {
        if first < 0x80 {
            out.push(first as char);
            return Ok(());
        }
        let start = self.pos - 1;
        let width = utf8_char_width(first)?;
        let end = start + width;
        let slice = self
            .bytes
            .get(start..end)
            .ok_or_else(|| String::from("truncated UTF-8 in JSON string"))?;
        let text = std::str::from_utf8(slice).map_err(|_| String::from("invalid UTF-8"))?;
        out.push_str(text);
        self.pos = end;
        Ok(())
    }

    fn parse_escape(&mut self, out: &mut String) -> Result<(), String> {
        let esc = self
            .bump()
            .ok_or_else(|| String::from("unterminated JSON escape"))?;
        match esc {
            b'"' => out.push('"'),
            b'\\' => out.push('\\'),
            b'/' => out.push('/'),
            b'b' => out.push('\x08'),
            b'f' => out.push('\x0c'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => self.parse_unicode_escape(out)?,
            _ => return Err(String::from("unsupported JSON escape sequence")),
        }
        Ok(())
    }

    fn parse_unicode_escape(&mut self, out: &mut String) -> Result<(), String> {
        let unit = self.read_hex4()?;
        if (0xD800..=0xDBFF).contains(&unit) {
            if self.bump() != Some(b'\\') || self.bump() != Some(b'u') {
                return Err(String::from("unpaired high surrogate in JSON string"));
            }
            let low = self.read_hex4()?;
            if !(0xDC00..=0xDFFF).contains(&low) {
                return Err(String::from("invalid low surrogate in JSON string"));
            }
            let cp = 0x10000 + (((unit as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
            let ch = char::from_u32(cp).ok_or_else(|| String::from("invalid surrogate pair"))?;
            out.push(ch);
            return Ok(());
        }
        let ch = char::from_u32(unit as u32)
            .ok_or_else(|| String::from("invalid unicode scalar in JSON string"))?;
        out.push(ch);
        Ok(())
    }

    fn read_hex4(&mut self) -> Result<u16, String> {
        let mut val: u16 = 0;
        for _ in 0..4 {
            let b = self
                .bump()
                .ok_or_else(|| String::from("truncated \\uXXXX escape"))?;
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => return Err(String::from("invalid hex digit in \\uXXXX escape")),
            };
            val = (val << 4) | digit;
        }
        Ok(val)
    }

    fn parse_int(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.bump();
        }
        let digits_start = self.pos;
        while let Some(b) = self.peek() {
            if b.is_ascii_digit() {
                self.bump();
            } else {
                break;
            }
        }
        if self.pos == digits_start {
            return Err(String::from("invalid JSON number"));
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err(String::from("floating-point JSON numbers are not supported"));
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| String::from("invalid UTF-8 in number"))?;
        let parsed = slice
            .parse::<i64>()
            .map_err(|_| String::from("JSON integer out of range"))?;
        Ok(JsonValue::Int(parsed))
    }
}

fn utf8_char_width(first: u8) -> Result<usize, String> {
    if first & 0b1110_0000 == 0b1100_0000 {
        return Ok(2);
    }
    if first & 0b1111_0000 == 0b1110_0000 {
        return Ok(3);
    }
    if first & 0b1111_1000 == 0b1111_0000 {
        return Ok(4);
    }
    Err(String::from("invalid UTF-8 lead byte"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_objects_arrays_escapes_and_ints() {
        let v = parse_json(r#"{"event":"open-tty","tty":"/dev/pts/1","generation":42,"ok":true}"#);
        let Ok(obj) = v else {
            assert!(false, "expected valid JSON");
            return;
        };
        assert_eq!(obj.field("event").and_then(JsonValue::as_str), Some("open-tty"));
        assert_eq!(obj.field("tty").and_then(JsonValue::as_str), Some("/dev/pts/1"));
        assert_eq!(obj.field("generation").and_then(JsonValue::as_u64), Some(42));
        assert_eq!(obj.field("ok").and_then(JsonValue::as_bool), Some(true));
    }

    #[test]
    fn encodes_escaped_strings_round_trip() {
        let raw = "line1\n\"quoted\"\t\\slash\x07";
        let mut encoded = String::new();
        write_json_string(&mut encoded, raw);
        let parsed = parse_json(&encoded);
        assert_eq!(parsed, Ok(JsonValue::Str(String::from(raw))));
    }

    #[test]
    fn rejects_excessive_nesting_and_trailing_garbage() {
        assert!(parse_json("[[[[[[[[[[]]]]]]]]]]").is_err());
        assert!(parse_json("{\"a\":1} extra").is_err());
    }
}
