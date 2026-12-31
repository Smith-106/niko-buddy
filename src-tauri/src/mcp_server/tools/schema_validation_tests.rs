// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;
use serde_json::json;

#[test]
fn schema_enforces_numeric_string_array_and_recursive_item_bounds() {
    let schema = json!({
        "type": "object",
        "properties": {
            "chapter": { "type": "integer", "minimum": 1, "maximum": 100 },
            "score": { "type": "number", "minimum": 0.0, "maximum": 10.0 },
            "title": { "type": "string", "minLength": 2, "maxLength": 4 },
            "tags": {
                "type": "array",
                "minItems": 1,
                "maxItems": 3,
                "items": { "type": "string", "minLength": 1, "maxLength": 5, "enum": ["a", "bb", "中文"] }
            },
            "entries": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["name", "weight"],
                    "properties": {
                        "name": { "type": "string", "minLength": 1, "maxLength": 10 },
                        "weight": { "type": "integer", "minimum": 1, "maximum": 50 }
                    },
                    "additionalProperties": false
                }
            }
        },
        "additionalProperties": false
    });

    // 合法全量通过（包含中文 2 字符长度计算）
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({
            "chapter": 1,
            "score": 9.5,
            "title": "修仙传",
            "tags": ["a", "中文"],
            "entries": [{ "name": "林澈", "weight": 10 }]
        })
    )
    .is_ok());

    // minimum / maximum
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "chapter": 0 })).is_err()
    );
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "chapter": 101 }))
            .is_err()
    );
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "score": -0.1 })).is_err()
    );
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "score": 10.1 })).is_err()
    );

    // minLength / maxLength（Unicode 字符计数）
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "title": "甲" })).is_err()
    );
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "title": "一二三四五" })
    )
    .is_err());

    // minItems / maxItems
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "tags": [] })).is_err()
    );
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "tags": ["a", "a", "a", "a"] })
    )
    .is_err());

    // items 元素类型 / 枚举 / 嵌套对象约束
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "tags": [123] })).is_err()
    );
    assert!(
        validate_arguments_against_schema("demo.tool", &schema, &json!({ "tags": ["bad"] }))
            .is_err()
    );
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "entries": [{ "name": "ok" }] })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "entries": [{ "name": "", "weight": 5 }] })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "entries": [{ "name": "ok", "weight": 99 }] })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "demo.tool",
        &schema,
        &json!({ "entries": [{ "name": "ok", "weight": 5, "extra": 1 }] })
    )
    .is_err());
}

#[test]
fn canonical_param_aliases_map_chapter_and_pov_bidirectionally_without_clobbering() {
    // 1) targetChapter schema accepts chapterNumber
    let target_ch_schema = json!({
        "type": "object",
        "properties": { "targetChapter": { "type": "integer" }, "povCharacter": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(
            &target_ch_schema,
            &json!({ "chapterNumber": 12, "pov": "苏砚秋" })
        ),
        json!({ "targetChapter": 12, "povCharacter": "苏砚秋" })
    );

    // 2) atChapter + pov schema accepts chapterNumber + povCharacter
    let canon_schema = json!({
        "type": "object",
        "properties": { "atChapter": { "type": "integer" }, "pov": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(
            &canon_schema,
            &json!({ "chapterNumber": 7, "povCharacter": "林澈" })
        ),
        json!({ "atChapter": 7, "pov": "林澈" })
    );

    // 3) currentChapter / asOfChapter schemas accept chapterNumber
    let cur_schema =
        json!({ "type": "object", "properties": { "currentChapter": { "type": "integer" } } });
    assert_eq!(
        normalize_canonical_param_aliases(&cur_schema, &json!({ "chapterNumber": 20 })),
        json!({ "currentChapter": 20 })
    );
    let as_of_schema =
        json!({ "type": "object", "properties": { "asOfChapter": { "type": "integer" } } });
    assert_eq!(
        normalize_canonical_param_aliases(&as_of_schema, &json!({ "chapterNumber": 15 })),
        json!({ "asOfChapter": 15 })
    );

    // 4) chapterNumber schema accepts all 5 legacy aliases
    let canonical_schema = json!({
        "type": "object",
        "properties": { "chapterNumber": { "type": "integer" } }
    });
    for alias in [
        "targetChapter",
        "atChapter",
        "currentChapter",
        "asOfChapter",
        "chapter",
    ] {
        assert_eq!(
            normalize_canonical_param_aliases(&canonical_schema, &json!({ alias: 9 })),
            json!({ "chapterNumber": 9 }),
            "alias `{alias}` must normalize to chapterNumber"
        );
    }

    // 5) string-typed `chapter` schema coerces integer chapterNumber -> string
    let str_chapter_schema = json!({
        "type": "object",
        "properties": { "chapter": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&str_chapter_schema, &json!({ "chapterNumber": 63 })),
        json!({ "chapter": "63" })
    );

    // 6) Non-destructive: when target key is already present, do NOT drop or overwrite alias
    let dup = normalize_canonical_param_aliases(
        &target_ch_schema,
        &json!({ "targetChapter": 3, "chapterNumber": 5 }),
    );
    assert_eq!(dup, json!({ "targetChapter": 3, "chapterNumber": 5 }));

    // 7) No matching property in schema: untouched
    let empty_schema = json!({ "type": "object", "properties": {} });
    assert_eq!(
        normalize_canonical_param_aliases(&empty_schema, &json!({ "chapterNumber": 1 })),
        json!({ "chapterNumber": 1 })
    );

    // 8) Issue #114: volumeNumber <-> volume and reason <-> note/notes
    let vol_schema = json!({
        "type": "object",
        "properties": { "volume": { "type": "integer" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&vol_schema, &json!({ "volumeNumber": 3 })),
        json!({ "volume": 3 })
    );
    let vol_num_schema = json!({
        "type": "object",
        "properties": { "volumeNumber": { "type": "integer" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&vol_num_schema, &json!({ "volume": 2 })),
        json!({ "volumeNumber": 2 })
    );
    let reason_schema = json!({
        "type": "object",
        "properties": { "reason": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&reason_schema, &json!({ "note": "人工补录" })),
        json!({ "reason": "人工补录" })
    );
    let note_schema = json!({
        "type": "object",
        "properties": { "note": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&note_schema, &json!({ "reason": "人工修订" })),
        json!({ "note": "人工修订" })
    );
}

#[test]
fn issue_210_1_strict_numeric_string_to_int_character_unique_key_text_content_and_pattern_anyof() {
    // 1) 严格数字字符串 string -> integer（如 chapter: "39" -> chapterNumber: 39）
    let ch_int_schema = json!({
        "type": "object",
        "properties": { "chapterNumber": { "type": "integer", "minimum": 1 } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&ch_int_schema, &json!({ "chapter": "39" })),
        json!({ "chapterNumber": 39 })
    );
    // 非严格数字字符串不强转，保留原字符串交由后续类型校验报错
    for bad_str in ["39a", " 39 ", "3.14", "", "+39", "1e2"] {
        assert_eq!(
            normalize_canonical_param_aliases(&ch_int_schema, &json!({ "chapter": bad_str })),
            json!({ "chapterNumber": bad_str }),
            "non-strict numeric string `{bad_str}` must not coerce to int"
        );
    }

    // 2) 唯一键角色名别名归一（name / characterName / character / pov）
    let char_name_schema = json!({
        "type": "object",
        "properties": { "characterName": { "type": "string" } }
    });
    for alias in ["name", "character", "pov"] {
        assert_eq!(
            normalize_canonical_param_aliases(&char_name_schema, &json!({ alias: "林澈" })),
            json!({ "characterName": "林澈" })
        );
    }
    let name_only_schema = json!({
        "type": "object",
        "properties": { "name": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&name_only_schema, &json!({ "characterName": "苏砚秋" })),
        json!({ "name": "苏砚秋" })
    );
    // 目标 schema 同时声明多个角色名键时不瞎猜
    let ambiguous_schema = json!({
        "type": "object",
        "properties": {
            "name": { "type": "string" },
            "pov": { "type": "string" }
        }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&ambiguous_schema, &json!({ "characterName": "林澈" })),
        json!({ "characterName": "林澈" })
    );

    // 3) text <-> content 唯一键别名归一
    let text_schema = json!({
        "type": "object",
        "properties": { "text": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&text_schema, &json!({ "content": "正文内容" })),
        json!({ "text": "正文内容" })
    );
    let content_schema = json!({
        "type": "object",
        "properties": { "content": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&content_schema, &json!({ "text": "正文内容" })),
        json!({ "content": "正文内容" })
    );

    // 4) JSON Schema `pattern` 校验（覆盖全仓 draftId / expectedSha256 / resource / projection 模式）
    let pattern_schema = json!({
        "type": "object",
        "properties": {
            "draftId": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,128}$" },
            "expectedSha256": { "type": "string", "pattern": "^[0-9a-fA-F]{64}$" },
            "resource": { "type": "string", "pattern": "^[a-zA-Z0-9_:-]{2,64}$" },
            "projection": { "type": "string", "pattern": "^[a-z0-9_]+$" }
        },
        "additionalProperties": false
    });
    assert!(validate_arguments_against_schema(
        "demo.pattern",
        &pattern_schema,
        &json!({
            "draftId": "draft_01-ok",
            "expectedSha256": "a".repeat(64),
            "resource": "chapter:39",
            "projection": "emotional_arc"
        })
    )
    .is_ok());
    assert!(validate_arguments_against_schema(
        "demo.pattern",
        &pattern_schema,
        &json!({ "draftId": "../escape" })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "demo.pattern",
        &pattern_schema,
        &json!({ "expectedSha256": "z".repeat(64) })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "demo.pattern",
        &pattern_schema,
        &json!({ "projection": "BadCase" })
    )
    .is_err());

    // 5) JSON Schema `anyOf` 校验（覆盖 planning.upsert 同名异构 characters: string[] vs object[]）
    let any_of_schema = json!({
        "type": "object",
        "properties": {
            "characters": {
                "type": "array",
                "anyOf": [
                    { "type": "array", "items": { "type": "string", "minLength": 1 } },
                    {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["name"],
                            "properties": { "name": { "type": "string", "minLength": 1 } },
                            "additionalProperties": false
                        }
                    }
                ]
            }
        },
        "additionalProperties": false
    });
    assert!(validate_arguments_against_schema(
        "planning.upsert",
        &any_of_schema,
        &json!({ "characters": ["林澈", "苏砚秋"] })
    )
    .is_ok());
    assert!(validate_arguments_against_schema(
        "planning.upsert",
        &any_of_schema,
        &json!({ "characters": [{ "name": "林澈" }] })
    )
    .is_ok());
    assert!(validate_arguments_against_schema(
        "planning.upsert",
        &any_of_schema,
        &json!({ "characters": [123] })
    )
    .is_err());
    assert!(validate_arguments_against_schema(
        "planning.upsert",
        &any_of_schema,
        &json!({ "characters": [{ "unknown": 1 }] })
    )
    .is_err());
}

#[test]
fn alias_helpers_cover_detection_type_expectation_and_strict_integer_parsing() {
    // may_contain_canonical_alias_key: non-objects & non-alias keys
    for non_obj in [
        json!(null),
        json!(true),
        json!(42),
        json!("chapter"),
        json!([]),
    ] {
        assert!(!may_contain_canonical_alias_key(&non_obj));
    }
    assert!(!may_contain_canonical_alias_key(&json!({})));
    assert!(!may_contain_canonical_alias_key(&json!({ "unrelated": 1 })));
    for alias_key in [
        "chapterNumber",
        "povCharacter",
        "characterName",
        "content",
        "volumeNumber",
        "notes",
    ] {
        assert!(
            may_contain_canonical_alias_key(&json!({ alias_key: "x" })),
            "expected alias detection for `{alias_key}`"
        );
    }

    // prop_expects_string_only
    assert!(prop_expects_string_only(&json!({ "type": "string" })));
    assert!(prop_expects_string_only(
        &json!({ "type": ["string", "null"] })
    ));
    assert!(!prop_expects_string_only(&json!({ "type": "integer" })));
    assert!(!prop_expects_string_only(&json!({ "type": ["null"] })));
    assert!(!prop_expects_string_only(
        &json!({ "type": ["string", "integer"] })
    ));
    assert!(!prop_expects_string_only(&json!({})));
    assert!(!prop_expects_string_only(&json!({ "type": 123 })));

    // prop_expects_integer_only
    assert!(prop_expects_integer_only(&json!({ "type": "integer" })));
    assert!(prop_expects_integer_only(
        &json!({ "type": ["integer", "null"] })
    ));
    assert!(!prop_expects_integer_only(&json!({ "type": "string" })));
    assert!(!prop_expects_integer_only(&json!({ "type": ["null"] })));
    assert!(!prop_expects_integer_only(
        &json!({ "type": ["integer", "string"] })
    ));
    assert!(!prop_expects_integer_only(&json!({})));
    assert!(!prop_expects_integer_only(&json!({ "type": false })));

    // parse_strict_integer_string: signed, unsigned, empty, invalid, overflow
    assert_eq!(parse_strict_integer_string(""), None);
    assert_eq!(parse_strict_integer_string("-"), None);
    assert_eq!(parse_strict_integer_string("-12a"), None);
    assert_eq!(
        parse_strict_integer_string("-42").and_then(|n| n.as_i64()),
        Some(-42)
    );
    assert_eq!(
        parse_strict_integer_string("-99999999999999999999999999"),
        None
    );
    assert_eq!(
        parse_strict_integer_string("0").and_then(|n| n.as_u64()),
        Some(0)
    );
    assert_eq!(
        parse_strict_integer_string("18446744073709551615").and_then(|n| n.as_u64()),
        Some(u64::MAX)
    );
    assert_eq!(
        parse_strict_integer_string("99999999999999999999999999"),
        None
    );
    assert_eq!(parse_strict_integer_string("+7"), None);
    assert_eq!(parse_strict_integer_string("3.14"), None);
}

#[test]
fn normalize_canonical_param_aliases_edge_cases_and_coercions() {
    // 1) schema without properties or non-object args or no alias keys -> unchanged
    assert_eq!(
        normalize_canonical_param_aliases(&json!({ "type": "object" }), &json!({ "chapter": 1 })),
        json!({ "chapter": 1 })
    );
    let ch_schema = json!({
        "type": "object",
        "properties": { "chapterNumber": { "type": "integer" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&ch_schema, &json!(["not-an-object"])),
        json!(["not-an-object"])
    );
    assert_eq!(
        normalize_canonical_param_aliases(&ch_schema, &json!({ "other": "v" })),
        json!({ "other": "v" })
    );

    // 2) Multiple unknown aliases in same group -> do not guess
    let multi_unknown = json!({ "targetChapter": 1, "atChapter": 2 });
    assert_eq!(
        normalize_canonical_param_aliases(&ch_schema, &multi_unknown),
        multi_unknown
    );

    // 3) Negative i64 -> string coercion & nullable union target coercion
    let nullable_str_ch = json!({
        "type": "object",
        "properties": { "chapter": { "type": ["string", "null"] } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&nullable_str_ch, &json!({ "chapterNumber": -5 })),
        json!({ "chapter": "-5" })
    );
    // Non-integer value (float / bool) is moved to target key without forced stringification
    assert_eq!(
        normalize_canonical_param_aliases(&nullable_str_ch, &json!({ "chapterNumber": 2.5 })),
        json!({ "chapter": 2.5 })
    );

    // 4) Nullable integer target coerces negative & positive strict numeric strings
    let nullable_int_ch = json!({
        "type": "object",
        "properties": { "chapterNumber": { "type": ["integer", "null"] } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&nullable_int_ch, &json!({ "chapter": "-7" })),
        json!({ "chapterNumber": -7 })
    );

    // 5) volume <-> volumeNumber numeric string coercion & reason <-> notes
    let vol_int_schema = json!({
        "type": "object",
        "properties": { "volumeNumber": { "type": "integer" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&vol_int_schema, &json!({ "volume": "4" })),
        json!({ "volumeNumber": 4 })
    );
    let vol_str_schema = json!({
        "type": "object",
        "properties": { "volume": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&vol_str_schema, &json!({ "volumeNumber": 4 })),
        json!({ "volume": "4" })
    );
    let reason_schema = json!({
        "type": "object",
        "properties": { "reason": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&reason_schema, &json!({ "notes": "说明" })),
        json!({ "reason": "说明" })
    );
    let notes_schema = json!({
        "type": "object",
        "properties": { "notes": { "type": "string" } }
    });
    assert_eq!(
        normalize_canonical_param_aliases(&notes_schema, &json!({ "reason": "说明" })),
        json!({ "notes": "说明" })
    );
}

#[test]
fn type_names_expected_params_formatting_and_schema_type_matching() {
    // json_value_type_name across all JSON variants
    assert_eq!(json_value_type_name(&json!(null)), "null");
    assert_eq!(json_value_type_name(&json!(true)), "boolean");
    assert_eq!(json_value_type_name(&json!(-1)), "integer");
    assert_eq!(json_value_type_name(&json!(42u64)), "integer");
    assert_eq!(json_value_type_name(&json!(1.5)), "number");
    assert_eq!(json_value_type_name(&json!("abc")), "string");
    assert_eq!(json_value_type_name(&json!([])), "array");
    assert_eq!(json_value_type_name(&json!({})), "object");

    // format_expected_schema_params: missing, empty, mixed sorted types & required/optional
    assert_eq!(format_expected_schema_params(&json!({})), "（无声明参数）");
    assert_eq!(
        format_expected_schema_params(&json!({ "properties": {} })),
        "（无声明参数）"
    );
    let formatted = format_expected_schema_params(&json!({
        "required": ["b"],
        "properties": {
            "c": {},
            "a": { "type": ["string", "null"] },
            "b": { "type": "integer" }
        }
    }));
    assert_eq!(
        formatted,
        "a: string|null (optional), b: integer (required), c: any (optional)"
    );

    // matches_json_schema_type: all 7 standard types + unknown fallback
    assert!(matches_json_schema_type("null", &json!(null)));
    assert!(!matches_json_schema_type("null", &json!(0)));
    assert!(matches_json_schema_type("string", &json!("hi")));
    assert!(matches_json_schema_type("integer", &json!(7)));
    assert!(!matches_json_schema_type("integer", &json!(7.5)));
    assert!(matches_json_schema_type("number", &json!(7.5)));
    assert!(matches_json_schema_type("number", &json!(7)));
    assert!(matches_json_schema_type("boolean", &json!(false)));
    assert!(matches_json_schema_type("array", &json!([1])));
    assert!(matches_json_schema_type("object", &json!({})));
    assert!(matches_json_schema_type("custom_unknown", &json!(123)));

    // validate_prop_type_schema: None / String / empty Array / union Array / invalid type field
    assert_eq!(validate_prop_type_schema(&json!({}), &json!(1)), None);
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": "string" }), &json!(1)),
        Some("string".to_string())
    );
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": [] }), &json!(1)),
        None
    );
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": ["string", "null"] }), &json!(null)),
        None
    );
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": ["string", "null"] }), &json!("ok")),
        None
    );
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": ["string", "null"] }), &json!(9)),
        Some("string|null".to_string())
    );
    assert_eq!(
        validate_prop_type_schema(&json!({ "type": 999 }), &json!("ok")),
        None
    );
}

#[test]
fn numeric_bounds_cover_i64_u64_float_and_non_number_paths() {
    // Non-number value returns Ok immediately
    assert!(check_numeric_bounds(
        "t",
        "x",
        &json!({ "minimum": 1, "maximum": 5 }),
        &json!("not-a-num"),
        "hint"
    )
    .is_ok());

    // Signed i64 bounds (including negative numbers)
    let signed_schema = json!({ "minimum": -10, "maximum": -2 });
    assert!(check_numeric_bounds("t", "x", &signed_schema, &json!(-5), "hint").is_ok());
    assert_eq!(
        check_numeric_bounds("t", "x", &signed_schema, &json!(-11), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        check_numeric_bounds("t", "x", &signed_schema, &json!(-1), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    // Unsigned u64 bounds above i64::MAX (exercises u64 comparison branches)
    let big_min: u64 = (i64::MAX as u64) + 10;
    let big_max: u64 = (i64::MAX as u64) + 20;
    let u64_schema = json!({ "minimum": big_min, "maximum": big_max });
    assert!(check_numeric_bounds("t", "u", &u64_schema, &json!(big_min), "hint").is_ok());
    assert!(check_numeric_bounds("t", "u", &u64_schema, &json!(big_max), "hint").is_ok());
    assert_eq!(
        check_numeric_bounds("t", "u", &u64_schema, &json!(big_min - 1), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        check_numeric_bounds("t", "u", &u64_schema, &json!(big_max + 1), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    // Mixed float/int fallback path
    let float_schema = json!({ "minimum": 1.5, "maximum": 3.5 });
    assert!(check_numeric_bounds("t", "f", &float_schema, &json!(2), "hint").is_ok());
    assert_eq!(
        check_numeric_bounds("t", "f", &float_schema, &json!(1), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        check_numeric_bounds("t", "f", &float_schema, &json!(4), "hint")
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[test]
fn pattern_matcher_covers_classes_escapes_ranges_quantifiers_groups_and_backtracking() {
    // Escapes outside character class: \d \D \w \W \s \S \n \r \t and literal escapes
    assert!(matches_schema_pattern(
        r"^\d\D\w\W\s\S\n\r\t\.\-$",
        "5a_! X\n\r\t.-"
    ));
    assert!(!matches_schema_pattern(r"^\d$", "x"));
    assert!(!matches_schema_pattern(r"^\D$", "5"));
    assert!(!matches_schema_pattern(r"^\w$", "!"));
    assert!(!matches_schema_pattern(r"^\W$", "a"));
    assert!(!matches_schema_pattern(r"^\s$", "a"));
    assert!(!matches_schema_pattern(r"^\S$", " "));

    // Character classes: negated, leading ']', trailing '-', escapes inside class, range & class-escape after '-'
    assert!(matches_schema_pattern(r"^[^0-9]+$", "abcXYZ"));
    assert!(!matches_schema_pattern(r"^[^0-9]+$", "ab3"));
    assert!(matches_schema_pattern(r"^[]a]+$", "]a]"));
    assert!(matches_schema_pattern(r"^[a-]+$", "a-a"));
    assert!(matches_schema_pattern(r"^[\d\D]$", "x"));
    assert!(matches_schema_pattern(r"^[\w\W]$", "!"));
    assert!(matches_schema_pattern(r"^[\s\S]$", " "));
    assert!(matches_schema_pattern(r"^[\n\r\t\\]+$", "\n\r\t\\"));
    assert!(matches_schema_pattern(r"^[a-\z]+$", "amz"));
    assert!(matches_schema_pattern(r"^[a-\d]+$", "a-5"));

    // Dot matches non-newline, rejects newline
    assert!(matches_schema_pattern("^a.b$", "axb"));
    assert!(!matches_schema_pattern("^a.b$", "a\nb"));

    // Quantifiers: ?, *, +, {n}, {n,}, {n,m} & greedy backtracking
    assert!(matches_schema_pattern("^ab?c$", "ac"));
    assert!(matches_schema_pattern("^ab?c$", "abc"));
    assert!(!matches_schema_pattern("^ab?c$", "abbc"));
    assert!(matches_schema_pattern("^a*b$", "b"));
    assert!(matches_schema_pattern("^a+ab$", "aaab"));
    assert!(matches_schema_pattern("^x{3}$", "xxx"));
    assert!(!matches_schema_pattern("^x{3}$", "xx"));
    assert!(matches_schema_pattern("^x{2,}$", "xxxx"));
    assert!(!matches_schema_pattern("^x{2,}$", "x"));
    assert!(matches_schema_pattern("^x{2,4}$", "xxx"));
    assert!(!matches_schema_pattern("^x{2,4}$", "xxxxx"));

    // Groups (...), non-capturing (?:...), alternation, backtracking, and zero-width group with min
    assert!(matches_schema_pattern("^(foo|bar|baz)$", "bar"));
    assert!(!matches_schema_pattern("^(foo|bar|baz)$", "qux"));
    assert!(matches_schema_pattern("^(?:ab|a)+b$", "aab"));
    assert!(matches_schema_pattern("^(?:xy){2,3}$", "xyxy"));
    assert!(!matches_schema_pattern("^(?:xy){2,3}$", "xy"));
    assert!(matches_schema_pattern("^(?:a*){2}b$", "b"));
    assert!(matches_schema_pattern("^(?:|a){2}b$", "ab"));

    // Mid-string anchors fail; unanchored substring matching searches all start positions
    assert!(!matches_schema_pattern("a^b", "ab"));
    assert!(!matches_schema_pattern("a$b", "ab"));
    assert!(matches_schema_pattern(r"foo\d+", "xxfoo42yy"));
    assert!(!matches_schema_pattern(r"foo\d+", "xxfooyy"));

    // Direct match_single_atom coverage across all PatternAtom variants
    let chars = ['a', 'b'];
    assert_eq!(
        match_single_atom(&PatternAtom::StartAnchor, &chars, 0),
        Some(0)
    );
    assert_eq!(
        match_single_atom(&PatternAtom::StartAnchor, &chars, 1),
        None
    );
    assert_eq!(
        match_single_atom(&PatternAtom::EndAnchor, &chars, 2),
        Some(2)
    );
    assert_eq!(match_single_atom(&PatternAtom::EndAnchor, &chars, 1), None);
    assert_eq!(match_single_atom(&PatternAtom::Any, &chars, 0), Some(1));
    assert_eq!(
        match_single_atom(&PatternAtom::Literal('a'), &chars, 0),
        Some(1)
    );
    assert_eq!(
        match_single_atom(
            &PatternAtom::Class {
                negated: false,
                items: vec![PatternClassItem::Range('a', 'z')]
            },
            &chars,
            0
        ),
        Some(1)
    );
    assert_eq!(
        match_single_atom(&PatternAtom::Group(vec![]), &chars, 0),
        None
    );
}

#[test]
fn pattern_matcher_fail_safe_on_invalid_syntax_and_redos_step_cap() {
    // Malformed patterns fail-safe to true without panicking
    for invalid_pattern in ["(abc", "abc)", "abc\\", "[abc", "[z-a]", "[\\"] {
        assert!(
            matches_schema_pattern(invalid_pattern, "anything"),
            "invalid pattern `{invalid_pattern}` should fail-safe to true"
        );
    }

    // Malformed `{...}` quantifiers degrade to literal matching cleanly
    assert!(matches_schema_pattern("^a{abc}$", "a{abc}"));
    assert!(matches_schema_pattern("^a{3$", "a{3"));
    assert!(matches_schema_pattern("^a{3,1}$", "a{3,1}"));
    assert!(matches_schema_pattern("^a{3,x}$", "a{3,x}"));

    // ReDoS step cap (MAX_PATTERN_MATCH_STEPS): anchored and unanchored fail-safe to true
    let evil_input = format!("{}c", "a".repeat(22));
    assert!(matches_schema_pattern("^(a|a)+b$", &evil_input));
    assert!(matches_schema_pattern("(a|a)+b", &evil_input));
}

#[test]
fn validation_covers_non_object_args_prefix_oneof_anyof_null_skip_additional_props_and_depth_cap() {
    let simple_schema = json!({
        "type": "object",
        "required": ["b", "a"],
        "properties": {
            "a": { "type": "string" },
            "b": { "type": "integer" },
            "opt": { "type": "string" }
        },
        "additionalProperties": false
    });

    // 1) Non-object arguments fail with custom prefix
    for non_obj in [
        json!(null),
        json!(true),
        json!(1),
        json!(1.5),
        json!("s"),
        json!([]),
    ] {
        let err = validate_arguments_against_schema_with_prefix(
            "tools/call(demo)",
            &simple_schema,
            &non_obj,
        )
        .expect_err("non-object args must fail");
        assert_eq!(err.code, INVALID_PARAMS);
        assert!(err.message.contains("tools/call(demo)"), "{}", err.message);
    }

    // 2) Missing required fields are sorted in error output
    let missing_err =
        validate_arguments_against_schema("demo", &simple_schema, &json!({})).unwrap_err();
    assert_eq!(missing_err.code, INVALID_PARAMS);
    assert!(
        missing_err.message.contains("a, b"),
        "{}",
        missing_err.message
    );

    // 3) Optional null is skipped; required null fails type validation
    assert!(validate_arguments_against_schema(
        "demo",
        &simple_schema,
        &json!({ "a": "ok", "b": 1, "opt": null })
    )
    .is_ok());
    let req_null_err =
        validate_arguments_against_schema("demo", &simple_schema, &json!({ "a": null, "b": 1 }))
            .unwrap_err();
    assert_eq!(req_null_err.code, INVALID_PARAMS);
    assert!(req_null_err.message.contains("期望类型 string"));

    // 4) additionalProperties: false without properties rejects any key; omitted allows extras
    let no_props_strict = json!({ "type": "object", "additionalProperties": false });
    let unk_err =
        validate_arguments_against_schema("demo", &no_props_strict, &json!({ "z": 1, "a": 2 }))
            .unwrap_err();
    assert_eq!(unk_err.code, INVALID_PARAMS);
    assert!(unk_err.message.contains("a, z"), "{}", unk_err.message);

    let open_schema = json!({
        "type": "object",
        "properties": { "a": { "type": "string" } }
    });
    assert!(validate_arguments_against_schema(
        "demo",
        &open_schema,
        &json!({ "a": "ok", "extra": 123 })
    )
    .is_ok());

    // 5) oneOf (without top-level type), empty oneOf/anyOf, and oneOf ignored when type is set
    let union_schema = json!({
        "type": "object",
        "properties": {
            "item": {
                "oneOf": [
                    { "type": "string", "minLength": 2 },
                    {
                        "type": "object",
                        "required": ["id"],
                        "properties": { "id": { "type": "integer" } },
                        "additionalProperties": false
                    }
                ]
            },
            "typedWithOneOf": {
                "type": "string",
                "oneOf": [{ "type": "integer" }]
            },
            "emptyCombinators": {
                "oneOf": [],
                "anyOf": []
            },
            "onlyRequiredObj": {
                "type": "object",
                "required": ["mustExist"]
            }
        },
        "additionalProperties": false
    });
    assert!(validate_arguments_against_schema(
        "demo",
        &union_schema,
        &json!({
            "item": "hi",
            "typedWithOneOf": "still-ok",
            "emptyCombinators": 42,
            "onlyRequiredObj": { "mustExist": true }
        })
    )
    .is_ok());
    assert!(validate_arguments_against_schema(
        "demo",
        &union_schema,
        &json!({ "item": { "id": 7 } })
    )
    .is_ok());
    let one_of_err =
        validate_arguments_against_schema("demo", &union_schema, &json!({ "item": 999 }))
            .unwrap_err();
    assert_eq!(one_of_err.code, INVALID_PARAMS);
    assert!(one_of_err.message.contains("oneOf"));

    let nested_req_err =
        validate_arguments_against_schema("demo", &union_schema, &json!({ "onlyRequiredObj": {} }))
            .unwrap_err();
    assert_eq!(nested_req_err.code, INVALID_PARAMS);
    assert!(nested_req_err.message.contains("onlyRequiredObj.mustExist"));

    // 6) Recursion depth cap (> MAX_SCHEMA_RECURSION_DEPTH) terminates cleanly without error
    let mut deep_schema = json!({ "type": "string" });
    let mut deep_val = json!(12345); // intentionally wrong type beyond depth 8
    for _ in 0..10 {
        deep_schema = json!({
            "type": "object",
            "properties": { "n": deep_schema }
        });
        deep_val = json!({ "n": deep_val });
    }
    assert!(validate_arguments_against_schema("demo.deep", &deep_schema, &deep_val).is_ok());
}
