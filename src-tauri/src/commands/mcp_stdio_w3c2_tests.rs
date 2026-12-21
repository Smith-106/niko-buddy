// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c2_stdio_id_value_visitor_covers_all_json_variants() {
    let cases: &[(&str, Option<StdioJsonRpcId>)] = &[
        (r#""""#, None),
        (r#"" 1 ""#, Some(StdioJsonRpcId::String(" 1 ".to_string()))),
        (r#"-7"#, Some(StdioJsonRpcId::Number("-7".to_string()))),
        (r#"42"#, Some(StdioJsonRpcId::Number("42".to_string()))),
        (r#"0.0"#, Some(StdioJsonRpcId::Number("0".to_string()))),
        (r#"-0.0"#, Some(StdioJsonRpcId::Number("0".to_string()))),
        (r#"2.0"#, Some(StdioJsonRpcId::Number("2".to_string()))),
        (r#"1.5"#, Some(StdioJsonRpcId::Number("1.5".to_string()))),
        (
            r#"10000000000000000000.0"#,
            Some(StdioJsonRpcId::Number("10000000000000000000".to_string())),
        ),
        (r#"true"#, None),
        (r#"null"#, None),
        (r#"[1, 2, "a"]"#, None),
        (r#"{"k": "v"}"#, None),
    ];
    for (raw, expected) in cases {
        let parsed: StdioIdValue = serde_json::from_str(raw).expect(raw);
        assert_eq!(&parsed.0, expected, "input={raw}");
    }

    // Exercise visit_none & non-finite visit_f64 directly.
    let none_val = StdioIdValue::deserialize(serde::de::value::SeqDeserializer::<
        _,
        serde::de::value::Error,
    >::new(std::iter::empty::<u8>()))
    .unwrap();
    assert_eq!(none_val.0, None);

    struct F64Deser(f64);
    impl<'de> serde::Deserializer<'de> for F64Deser {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: serde::de::Visitor<'de>>(
            self,
            visitor: V,
        ) -> Result<V::Value, Self::Error> {
            visitor.visit_f64(self.0)
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    let nan_val = StdioIdValue::deserialize(F64Deser(f64::NAN)).unwrap();
    assert_eq!(nan_val.0, None);

    let opt_none: StdioIdValue =
        serde::Deserialize::deserialize(serde::de::value::UnitDeserializer::<
            serde::de::value::Error,
        >::new())
        .unwrap();
    assert_eq!(opt_none.0, None);

    let neg_i64: StdioIdValue = serde::Deserialize::deserialize(
        serde::de::value::I64Deserializer::<serde::de::value::Error>::new(-12),
    )
    .unwrap();
    assert_eq!(neg_i64.0, Some(StdioJsonRpcId::Number("-12".to_string())));

    struct NoneDeser;
    impl<'de> serde::Deserializer<'de> for NoneDeser {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: serde::de::Visitor<'de>>(
            self,
            visitor: V,
        ) -> Result<V::Value, Self::Error> {
            visitor.visit_none()
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert_eq!(StdioIdValue::deserialize(NoneDeser).unwrap().0, None);
}

#[test]
fn w3c2_minimal_stdio_id_and_jsonrpc_matching_matrix() {
    assert_eq!(extract_stdio_jsonrpc_id("not json"), None);
    assert_eq!(extract_stdio_jsonrpc_id(r#"{"result":1}"#), None);
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"id":"abc","result":1,"extra":true}"#),
        Some("s:abc".to_string())
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"id":7,"error":{"code":-1}}"#),
        Some("n:7".to_string())
    );
    assert_eq!(
        extract_stdio_jsonrpc_id(r#"{"id":7,"method":"ping","result":1}"#),
        None
    );
    assert_eq!(extract_stdio_outgoing_jsonrpc_id("[]"), None);
    assert_eq!(
        extract_stdio_outgoing_jsonrpc_id(r#"{"id":"n:5","method":"tools/list"}"#),
        Some(StdioJsonRpcId::String("n:5".to_string()))
    );

    let s_id = StdioJsonRpcId::String("42".to_string());
    let s_prefixed = StdioJsonRpcId::String("n:42".to_string());
    let s_sprefixed = StdioJsonRpcId::String("s:42".to_string());
    let n_id = StdioJsonRpcId::Number("42".to_string());

    assert!(!s_id.matches_request_id(""));
    assert!(s_id.matches_request_id("s:42"));
    assert!(s_sprefixed.matches_request_id("s:42"));
    assert!(!s_id.matches_request_id("n:42"));
    assert!(n_id.matches_request_id("n:42"));
    assert!(s_prefixed.matches_request_id("n:42"));
    assert!(n_id.matches_request_id("42"));
    assert!(s_id.matches_request_id("42"));
}

#[test]
fn w3c2_clamp_timeout_and_capacity_and_cancel_edge_cases() {
    assert_eq!(
        clamp_mcp_read_timeout_ms(None),
        DEFAULT_MCP_STDIO_TIMEOUT_MS
    );
    assert_eq!(clamp_mcp_read_timeout_ms(Some(0)), 1);
    assert_eq!(
        clamp_mcp_read_timeout_ms(Some(MAX_MCP_STDIO_TIMEOUT_MS + 99)),
        MAX_MCP_STDIO_TIMEOUT_MS
    );
    assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN - 1).is_ok());
    assert!(ensure_child_capacity(MAX_MCP_STDIO_CHILDREN).is_err());

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    rt.block_on(async {
        let state = McpStdioState::default();
        assert!(!cancel_mcp_stdio_request(&state, 999, "").await.unwrap());
        assert!(!cancel_mcp_stdio_request(&state, 999, "1").await.unwrap());
    });
}
