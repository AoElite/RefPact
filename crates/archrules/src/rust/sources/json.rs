//! A small reader of JSON, for what rust-analyzer and Cargo write.

/// A value of JSON.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    List(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    pub(crate) fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(fields) => fields.iter().find(|(name, _)| name == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub(crate) fn take(self, key: &str) -> Option<Json> {
        match self {
            Json::Object(fields) => fields
                .into_iter()
                .find(|(name, _)| name == key)
                .map(|(_, v)| v),
            _ => None,
        }
    }

    pub(crate) fn text(&self) -> Option<&str> {
        match self {
            Json::Text(text) => Some(text),
            _ => None,
        }
    }

    pub(crate) fn list(&self) -> &[Json] {
        match self {
            Json::List(items) => items,
            _ => &[],
        }
    }

    pub(crate) fn number(&self) -> Option<f64> {
        match self {
            Json::Number(number) => Some(*number),
            _ => None,
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Json> {
        let mut rest = text.trim_start();
        let value = Json::value(&mut rest, 0)?;
        rest.trim().is_empty().then_some(value)
    }

    fn value(rest: &mut &str, depth: u32) -> Option<Json> {
        *rest = rest.trim_start();
        if depth > 64 {
            return None;
        }
        let first = rest.chars().next()?;
        match first {
            'n' => rest
                .strip_prefix("null")
                .map(|after| (*rest = after, Json::Null).1),
            't' => rest
                .strip_prefix("true")
                .map(|after| (*rest = after, Json::Bool(true)).1),
            'f' => rest
                .strip_prefix("false")
                .map(|after| (*rest = after, Json::Bool(false)).1),
            '"' => Json::string(rest).map(Json::Text),
            '[' => {
                *rest = &rest[1..];
                let mut items = Vec::new();
                loop {
                    *rest = rest.trim_start();
                    if let Some(after) = rest.strip_prefix(']') {
                        *rest = after;
                        return Some(Json::List(items));
                    }
                    if !items.is_empty() {
                        *rest = rest.strip_prefix(',')?;
                    }
                    items.push(Json::value(rest, depth + 1)?);
                }
            }
            '{' => {
                *rest = &rest[1..];
                let mut fields = Vec::new();
                loop {
                    *rest = rest.trim_start();
                    if let Some(after) = rest.strip_prefix('}') {
                        *rest = after;
                        return Some(Json::Object(fields));
                    }
                    if !fields.is_empty() {
                        *rest = rest.strip_prefix(',')?.trim_start();
                    }
                    let name = Json::string(rest)?;
                    *rest = rest.trim_start().strip_prefix(':')?;
                    fields.push((name, Json::value(rest, depth + 1)?));
                }
            }
            _ => {
                let end = rest
                    .find(|c: char| !(c.is_ascii_digit() || "+-.eE".contains(c)))
                    .unwrap_or(rest.len());
                let number = rest[..end].parse().ok()?;
                *rest = &rest[end..];
                Some(Json::Number(number))
            }
        }
    }

    fn string(rest: &mut &str) -> Option<String> {
        let body = rest.strip_prefix('"')?;
        let bytes = body.as_bytes();
        let mut at = 0;
        let mut start = 0;
        let mut text = String::new();
        while at < bytes.len() {
            match bytes[at] {
                b'"' => {
                    let result = if text.is_empty() {
                        body[..at].to_owned()
                    } else {
                        text.push_str(&body[start..at]);
                        text
                    };
                    *rest = &body[at + 1..];
                    return Some(result);
                }
                b'\\' => {
                    text.push_str(&body[start..at]);
                    let escape = *bytes.get(at + 1)?;
                    at += 2;
                    match escape {
                        b'n' => text.push('\n'),
                        b't' => text.push('\t'),
                        b'r' => text.push('\r'),
                        b'b' => text.push('\u{8}'),
                        b'f' => text.push('\u{c}'),
                        b'u' => {
                            let hex = |offset: usize| -> Option<u32> {
                                u32::from_str_radix(body.get(offset..offset + 4)?, 16).ok()
                            };
                            let first = hex(at)?;
                            at += 4;
                            // Two escapes can be the two halves of one character.
                            let code = if (0xd800..0xdc00).contains(&first) {
                                if bytes.get(at..at + 2) != Some(b"\\u") {
                                    return None;
                                }
                                at += 2;
                                let second = hex(at)?.checked_sub(0xdc00)?;
                                at += 4;
                                0x10000 + ((first - 0xd800) << 10) + second
                            } else {
                                first
                            };
                            text.push(char::from_u32(code)?);
                        }
                        _ => {
                            // `at - 1` is the first byte of the escaped character.
                            let ch = body[at - 1..].chars().next()?;
                            text.push(ch);
                            at = (at - 1) + ch.len_utf8();
                        }
                    }
                    start = at;
                }
                _ => at += 1,
            }
        }
        None
    }
}
