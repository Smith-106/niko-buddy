use super::*;

#[test]
fn empty_and_whitespace_return_no_chunks() {
    assert!(chunk_text_fast("", TextChunkOptions::default()).is_empty());
    assert!(chunk_text_fast("   \n\t  ", TextChunkOptions::default()).is_empty());
}

#[test]
fn splits_cjk_sentences_and_paragraphs_cleanly() {
    let text = "第一段第一句。第一段第二句！\n第二段第一句？第二段第二句；末尾收束。";
    let chunks = chunk_text_fast(
        text,
        TextChunkOptions {
            target_chars: 14,
            max_chars: 20,
            overlap_chars: 0,
        },
    );
    assert!(chunks.len() >= 2, "expected multiple chunks: {chunks:?}");
    for chunk in &chunks {
        assert!(text.is_char_boundary(chunk.byte_start));
        assert!(text.is_char_boundary(chunk.byte_end));
        assert_eq!(&text[chunk.byte_start..chunk.byte_end], chunk.text);
    }
    assert!(
        chunks[0].text.ends_with('\n')
            || chunks[0].text.ends_with('！')
            || chunks[0].text.ends_with('。')
    );
}

#[test]
fn preserves_utf8_boundaries_for_4byte_emoji_and_tiny_limits() {
    let text = "🚀🔥林深推门走进雨夜🌙✨继续往前走。";
    for target in 1..=5 {
        let chunks = chunk_text_fast(
            text,
            TextChunkOptions {
                target_chars: target,
                max_chars: target,
                overlap_chars: target.saturating_sub(1),
            },
        );
        assert!(!chunks.is_empty());
        for c in chunks {
            assert!(text.is_char_boundary(c.byte_start));
            assert!(text.is_char_boundary(c.byte_end));
            assert_eq!(&text[c.byte_start..c.byte_end], c.text);
        }
    }
}

#[test]
fn overlap_preserves_trailing_context_and_makes_forward_progress() {
    let text = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥";
    let chunks = chunk_text_fast(
        text,
        TextChunkOptions {
            target_chars: 8,
            max_chars: 8,
            overlap_chars: 50, // intentionally larger than target_chars to verify safe clamp
        },
    );
    assert!(chunks.len() >= 3);
    for pair in chunks.windows(2) {
        assert!(pair[1].byte_start > pair[0].byte_start);
        assert!(pair[1].byte_start < pair[0].byte_end);
    }
}

#[test]
fn swar_ascii_scanner_finds_delimiters_across_8byte_lanes() {
    let sample = b"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ.\n";
    assert_eq!(find_ascii_break_swar(sample), Some(62));
    let none = b"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    assert_eq!(find_ascii_break_swar(none), None);
}

#[test]
fn w3c4_char_boundaries_swar_remainder_and_split_branches() {
    assert_eq!(floor_char_boundary("中", 1), 0);
    assert_eq!(floor_char_boundary("🚀", 2), 0);
    assert_eq!(ceil_char_boundary("中", 0), 0);
    assert_eq!(ceil_char_boundary("中", 1), 3);
    assert_eq!(ceil_char_boundary("中", 99), 3);
    assert_eq!(ceil_char_boundary("🚀", 2), 4);

    assert_eq!(find_ascii_break_swar(b"abcdefgh!"), Some(8));
    assert_eq!(find_ascii_break_swar(b"abc\n"), Some(3));
    assert!(match_cjk_sentence_end("aé".as_bytes(), 1).is_none());

    // Pure 16-byte ASCII window hits end-of-slice break after two SWAR skips.
    let ascii = "abcdefghijklmnopQRSTUVWXYZ";
    let split_ascii = pick_split_byte(ascii, 0, 12, 16);
    assert!(ascii.is_char_boundary(split_ascii));
    assert_eq!(split_ascii, 12);

    // ASCII newline inside [min_accept, rel_target] wins as paragraph break.
    let with_nl = "abcdefgh\nijklmnopqrst";
    assert_eq!(pick_split_byte(with_nl, 0, 12, 18), 9);

    // 2-byte UTF-8 sequence exercises 2-byte char skip branch.
    let two_byte = "cafééééééé";
    let split_two = pick_split_byte(two_byte, 0, 7, 11);
    assert!(two_byte.is_char_boundary(split_two));

    assert_eq!(advance_n_chars("abc", 0, 0), 0);
    assert_eq!(advance_n_chars("abc", 10, 5), 3);
    assert_eq!(retreat_overlap_start("abcdef", 0, 3, 3), 1);
    assert_eq!(retreat_overlap_start("中文测试", 0, 6, 2), 3);

    // Whitespace-only leading chunk is skipped cleanly.
    let chunks = chunk_text_fast(
        "          正文很长很长很长",
        TextChunkOptions {
            target_chars: 4,
            max_chars: 6,
            overlap_chars: 0,
        },
    );
    assert!(!chunks.is_empty());
    assert!(!chunks[0].text.trim().is_empty());
}

#[test]
fn w3c7_pick_split_byte_cjk_fallback_and_early_newline() {
    // L217: rel_target=0 -> chosen_rel=1 -> floor_char_boundary("中文字", 1) == 0 <= start_byte
    // forces ceil_char_boundary("中文字", 1) == 3.
    assert_eq!(pick_split_byte("中文字", 0, 0, 3), 3);

    // L174: leading newline at index 0 has end=1 < min_accept, so best_para stays None.
    let early_nl = "\nabcdefghijklmnop";
    let split = pick_split_byte(early_nl, 0, 12, 16);
    assert!(early_nl.is_char_boundary(split));
    assert!(split > 1);
}

#[test]
fn issue177_1_batch_sync_chunks_multiple_cjk_docs_and_clamps_options() {
    let items = vec![
        TextChunkBatchItem {
            id: "ch1".into(),
            text: "第一段第一句。第一段第二句！\n第二段第一句？第二段第二句；末尾收束。".into(),
        },
        TextChunkBatchItem {
            id: "blank".into(),
            text: "   \n\t ".into(),
        },
        TextChunkBatchItem {
            id: "emoji".into(),
            text: "🚀🔥林深推门走进雨夜🌙✨继续往前走。".into(),
        },
    ];
    let entries = chunk_texts_simd_batch_sync(
        items,
        Some(TextChunkBatchOptions {
            target_chars: Some(12),
            max_chars: Some(8),      // intentionally smaller than target -> clamped up to target
            overlap_chars: Some(99), // intentionally larger than target -> clamped to target - 1
        }),
    );
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].id, "ch1");
    assert!(entries[0].chunks.len() >= 2);
    for chunk in &entries[0].chunks {
        assert_eq!(chunk.char_count, chunk.text.chars().count());
    }
    assert_eq!(entries[1].id, "blank");
    assert!(entries[1].chunks.is_empty());
    assert_eq!(entries[2].id, "emoji");
    assert!(!entries[2].chunks.is_empty());

    // Default options when None is provided.
    let default_entries = chunk_texts_simd_batch_sync(
        vec![TextChunkBatchItem {
            id: "single".into(),
            text: "短文本测试。".into(),
        }],
        None,
    );
    assert_eq!(default_entries.len(), 1);
    assert_eq!(default_entries[0].chunks.len(), 1);
    assert_eq!(default_entries[0].chunks[0].text, "短文本测试。");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn issue177_1_tauri_command_executes_when_unlocked_and_rejects_when_locked() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    crate::app_lock::__set_unlocked_for_test(true);

    let res = chunk_texts_simd_batch(
        vec![TextChunkBatchItem {
            id: "doc-1".into(),
            text: "林渊推开石门。门后是幽深的古道！\n石壁上刻满铭文？他缓缓举起火折子。".into(),
        }],
        Some(TextChunkBatchOptions {
            target_chars: Some(14),
            max_chars: Some(20),
            overlap_chars: Some(2),
        }),
    )
    .await
    .expect("chunk_texts_simd_batch should succeed when unlocked");
    assert_eq!(res.len(), 1);
    assert_eq!(res[0].id, "doc-1");
    assert!(res[0].chunks.len() >= 2);

    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let err = chunk_texts_simd_batch(vec![], None)
        .await
        .expect_err("chunk_texts_simd_batch must fail-closed when locked");
    assert!(err.contains("[app_lock]"));
}

#[test]
fn issue177_1_tauri_command_dispatches_via_mock_ipc() {
    use crate::tauri_test_harness::{build_mock_app, global_test_serial, invoke_ipc_json};

    let _serial = global_test_serial();
    let (_app, win) = build_mock_app(|b| b.invoke_handler(tauri::generate_handler![chunk_texts_simd_batch]));

    let resp = invoke_ipc_json(
        &win,
        "chunk_texts_simd_batch",
        serde_json::json!({
            "items": [
                { "id": "p1", "text": "青铜钥匙在雨夜泛着微光。林渊握紧剑柄！\n巷口脚步声越来越近。" }
            ],
            "options": { "targetChars": 14, "maxChars": 20, "overlapChars": 0 }
        }),
    )
    .expect("ipc chunk_texts_simd_batch");
    let arr = resp.as_array().expect("response array");
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], "p1");
    let chunks = arr[0]["chunks"].as_array().expect("chunks array");
    assert!(chunks.len() >= 2);
    assert_eq!(chunks[0]["index"], 0);
    assert!(chunks[0]["charCount"].as_u64().unwrap_or(0) > 0);

    assert!(invoke_ipc_json(&win, "chunk_texts_simd_batch", serde_json::json!({})).is_err());
    assert!(
        invoke_ipc_json(
            &win,
            "chunk_texts_simd_batch",
            serde_json::json!({ "items": [], "options": "bad" })
        )
        .is_err()
    );
}
