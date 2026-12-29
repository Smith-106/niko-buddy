// SPDX-License-Identifier: MIT

//! MCP stdio JSON-RPC ID 提取与结构化等待器错误定义（从 `mcp_stdio.rs` 拆分）。

use serde::Deserialize;

/// #138.P2c: 结构化内部错误枚举，替代 `err.contains("进程已结束")` 中文子串控制流判断。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StdioWaiterError {
    ProcessExited(String),
    Io(String),
}

impl StdioWaiterError {
    pub(super) fn is_process_exited(&self) -> bool {
        matches!(self, Self::ProcessExited(_))
    }

    pub(super) fn as_str(&self) -> &str {
        match self {
            Self::ProcessExited(msg) | Self::Io(msg) => msg.as_str(),
        }
    }

    #[cfg(test)]
    pub(super) fn contains(&self, pat: &str) -> bool {
        self.as_str().contains(pat)
    }

    pub(super) fn into_message(self) -> String {
        match self {
            Self::ProcessExited(msg) | Self::Io(msg) => msg,
        }
    }
}

impl std::fmt::Display for StdioWaiterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl PartialEq<&str> for StdioWaiterError {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

pub(super) enum StdioIdKey {
    Id,
    Method,
    Result,
    Error,
    Other,
}

impl<'de> Deserialize<'de> for StdioIdKey {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = StdioIdKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC field key")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "id" => StdioIdKey::Id,
                    "method" => StdioIdKey::Method,
                    "result" => StdioIdKey::Result,
                    "error" => StdioIdKey::Error,
                    _ => StdioIdKey::Other,
                })
            }
        }
        deserializer.deserialize_identifier(V)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StdioJsonRpcId {
    String(String),
    Number(String),
}

impl StdioJsonRpcId {
    pub(super) fn typed_key(&self) -> String {
        match self {
            Self::String(s) => format!("s:{s}"),
            Self::Number(n) => format!("n:{n}"),
        }
    }

    pub(super) fn raw_str(&self) -> &str {
        match self {
            Self::String(s) => s.as_str(),
            Self::Number(n) => n.as_str(),
        }
    }

    pub(super) fn matches_request_id(&self, request_id: &str) -> bool {
        if request_id.is_empty() {
            return false;
        }
        if let Some(rest) = request_id.strip_prefix("s:") {
            matches!(self, Self::String(s) if s == rest || s == request_id)
        } else if let Some(rest) = request_id.strip_prefix("n:") {
            matches!(self, Self::Number(n) if n == rest)
                || matches!(self, Self::String(s) if s == request_id)
        } else {
            self.raw_str() == request_id
        }
    }
}

pub(super) struct StdioIdValue(pub(super) Option<StdioJsonRpcId>);

impl<'de> Deserialize<'de> for StdioIdValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = StdioIdValue;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC id")
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(StdioIdValue(if v.is_empty() {
                    None
                } else {
                    Some(StdioJsonRpcId::String(v.to_string()))
                }))
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(v.to_string()))))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(v.to_string()))))
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if !v.is_finite() {
                    return Ok(StdioIdValue(None));
                }
                let canonical = if v == 0.0 {
                    "0".to_string()
                } else if v.fract() == 0.0
                    && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&v)
                {
                    (v as i64).to_string()
                } else {
                    v.to_string()
                };
                Ok(StdioIdValue(Some(StdioJsonRpcId::Number(canonical))))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(StdioIdValue(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(StdioIdValue(None))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                    .is_some()
                {}
                Ok(StdioIdValue(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

pub(super) struct MinimalStdioId {
    pub(super) id: Option<StdioJsonRpcId>,
    pub(super) has_method: bool,
    pub(super) has_result: bool,
    pub(super) has_error: bool,
}

impl MinimalStdioId {
    pub(super) fn response_key(self) -> Option<String> {
        if !self.has_method && (self.has_result || self.has_error) {
            self.id.map(|id| id.typed_key())
        } else {
            None
        }
    }
}

impl<'de> Deserialize<'de> for MinimalStdioId {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = MinimalStdioId;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON-RPC object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut id = None;
                let mut has_method = false;
                let mut has_result = false;
                let mut has_error = false;
                while let Some(key) = map.next_key::<StdioIdKey>()? {
                    match key {
                        StdioIdKey::Id => {
                            id = map.next_value::<StdioIdValue>()?.0;
                        }
                        StdioIdKey::Method => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_method = true;
                        }
                        StdioIdKey::Result => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_result = true;
                        }
                        StdioIdKey::Error => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            has_error = true;
                        }
                        StdioIdKey::Other => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(MinimalStdioId {
                    id,
                    has_method,
                    has_result,
                    has_error,
                })
            }
        }
        deserializer.deserialize_map(V)
    }
}
