// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use serde::Deserialize;

struct NonStringKeyMapDeserializer;

impl<'de> serde::de::Deserializer<'de> for NonStringKeyMapDeserializer {
    type Error = serde::de::value::Error;

    fn deserialize_any<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.deserialize_map(visitor)
    }

    fn deserialize_map<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        struct BadKeyMapAccess;

        impl<'de> serde::de::MapAccess<'de> for BadKeyMapAccess {
            type Error = serde::de::value::Error;

            fn next_key_seed<K>(&mut self, seed: K) -> Result<Option<K::Value>, Self::Error>
            where
                K: serde::de::DeserializeSeed<'de>,
            {
                seed.deserialize(serde::de::value::U64Deserializer::new(123))
                    .map(Some)
            }

            fn next_value_seed<V>(&mut self, seed: V) -> Result<V::Value, Self::Error>
            where
                V: serde::de::DeserializeSeed<'de>,
            {
                seed.deserialize(serde::de::value::UnitDeserializer::new())
            }
        }

        visitor.visit_map(BadKeyMapAccess)
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf option unit unit_struct newtype_struct seq tuple
        tuple_struct struct enum identifier ignored_any
    }
}

#[test]
fn w3c5_store_field_visitor_expecting_triggered_by_non_string_key() {
    let err = match ProxyStoreEnvelope::deserialize(NonStringKeyMapDeserializer) {
        Ok(_) => panic!("non-string map key must fail deserialization"),
        Err(e) => e.to_string(),
    };
    assert!(err.contains("a JSON object key"), "got: {err}");
}

#[test]
fn w3c5_truncated_ignored_field_and_missing_scheme_rejected() {
    let dir = std::env::temp_dir().join(format!(
        "nb-proxy-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let store_path = dir.join("store.json");
    std::fs::write(&store_path, r#"{"otherKey": [1, 2,"#).expect("write truncated store");
    let err = read_proxy_config_from_store(&store_path)
        .expect_err("truncated ignored field must return Err");
    assert!(err.contains("failed to parse proxy store"), "got: {err}");
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(
        validate_proxy_url("proxy.corp:8080"),
        Err("unsupported scheme")
    );
}

#[test]
fn w3c7_read_proxy_store_on_directory_exercises_io_error_branch() {
    struct TempDirGuard(std::path::PathBuf);
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = std::env::temp_dir().join(format!(
        "nb-proxy-w3c7-dir-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let guard = TempDirGuard(dir);

    // On Unix, File::open on a directory succeeds and serde_json::from_reader hits EISDIR (err.is_io()).
    // On Windows, File::open fails with PermissionDenied. Both return "failed to read proxy store".
    let err = read_proxy_config_from_store(&guard.0)
        .expect_err("reading a directory as proxy store must fail");
    assert!(
        err.contains("failed to read proxy store"),
        "unexpected error: {err}"
    );
}
