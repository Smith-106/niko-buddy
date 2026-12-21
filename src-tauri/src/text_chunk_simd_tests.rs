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
