//! 纯 Rust 高吞吐 UTF-8 CJK 句子/段落边界分块器（零外部依赖，仅用 stdlib）。
//!
//! 特性：
//! - 8 字节 SWAR（SIMD Within A Register）批量扫描 ASCII 换行/句末分隔符
//! - 原生 UTF-8 字节扫描识别 CJK 句读（`。！？；`）并结合 `is_char_boundary` 严防多字节截断
//! - 支持分块重叠（`overlap_chars`）与严格前向推进保障，永不死循环或 panic

/// 分块参数配置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextChunkOptions {
    pub target_chars: usize,
    pub max_chars: usize,
    pub overlap_chars: usize,
}

impl Default for TextChunkOptions {
    fn default() -> Self {
        Self {
            target_chars: 1000,
            max_chars: 1500,
            overlap_chars: 200,
        }
    }
}

/// 单个输出分块及其原始 UTF-8 字节偏移。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FastTextChunk {
    pub index: usize,
    pub text: String,
    pub byte_start: usize,
    pub byte_end: usize,
    pub char_count: usize,
}

/// 将任意字节索引向下对齐到合法 UTF-8 字符边界。
#[inline]
pub fn floor_char_boundary(text: &str, idx: usize) -> usize {
    let mut pos = idx.min(text.len());
    while pos > 0 && !text.is_char_boundary(pos) {
        pos -= 1;
    }
    pos
}

/// 将任意字节索引向上对齐到合法 UTF-8 字符边界。
#[inline]
pub fn ceil_char_boundary(text: &str, idx: usize) -> usize {
    let mut pos = idx.min(text.len());
    while pos < text.len() && !text.is_char_boundary(pos) {
        pos += 1;
    }
    pos
}

/// SWAR 8 字节并行判零检测：判断 u64 中任意字节是否为 `0x00`。
#[inline]
fn has_zero_byte(v: u64) -> bool {
    const LO_BITS: u64 = 0x0101_0101_0101_0101;
    const HI_BITS: u64 = 0x8080_8080_8080_8080;
    v.wrapping_sub(LO_BITS) & !v & HI_BITS != 0
}

const NL_MASK: u64 = 0x0A0A_0A0A_0A0A_0A0A;
const DOT_MASK: u64 = 0x2E2E_2E2E_2E2E_2E2E;
const BANG_MASK: u64 = 0x2121_2121_2121_2121;
const QUES_MASK: u64 = 0x3F3F_3F3F_3F3F_3F3F;
const SEMI_MASK: u64 = 0x3B3B_3B3B_3B3B_3B3B;
const SPACE_MASK: u64 = 0x2020_2020_2020_2020;
const TAB_MASK: u64 = 0x0909_0909_0909_0909;
const NON_ASCII_MSB_MASK: u64 = 0x8080_8080_8080_8080;

#[inline]
fn word_has_ascii_break(word: u64) -> bool {
    has_zero_byte(word ^ NL_MASK)
        || has_zero_byte(word ^ DOT_MASK)
        || has_zero_byte(word ^ BANG_MASK)
        || has_zero_byte(word ^ QUES_MASK)
        || has_zero_byte(word ^ SEMI_MASK)
}

#[inline]
fn word_can_skip_ascii_swar(word: u64) -> bool {
    (word & NON_ASCII_MSB_MASK) == 0
        && !word_has_ascii_break(word)
        && !has_zero_byte(word ^ SPACE_MASK)
        && !has_zero_byte(word ^ TAB_MASK)
}

/// 利用 8 字节 SWAR 批量扫描 ASCII `\n` 或常见句末 ASCII 标点，返回首个命中位置。
pub fn find_ascii_break_swar(bytes: &[u8]) -> Option<usize> {
    let mut offset = 0usize;
    let (chunks, remainder) = bytes.as_chunks::<8>();

    for chunk in chunks {
        let word = u64::from_le_bytes(*chunk);
        if word_has_ascii_break(word) {
            for (j, &b) in chunk.iter().enumerate() {
                if matches!(b, b'\n' | b'.' | b'!' | b'?' | b';') {
                    return Some(offset + j);
                }
            }
        }
        offset += 8;
    }

    for (j, &b) in remainder.iter().enumerate() {
        if matches!(b, b'\n' | b'.' | b'!' | b'?' | b';') {
            return Some(offset + j);
        }
    }
    None
}

/// 判断字节偏移处的 CJK 三字节句末标点（`。！？；`）并返回其结束字节位置（含标点自身）。
#[inline]
fn match_cjk_sentence_end(bytes: &[u8], pos: usize) -> Option<usize> {
    if pos + 2 >= bytes.len() {
        return None;
    }
    let tri = [bytes[pos], bytes[pos + 1], bytes[pos + 2]];
    let is_cjk_end = matches!(
        tri,
        [0xE3, 0x80, 0x82] // '。' U+3002
            | [0xEF, 0xBC, 0x81] // '！' U+FF01
            | [0xEF, 0xBC, 0x9F] // '？' U+FF1F
            | [0xEF, 0xBC, 0x9B] // '；' U+FF1B
    );
    if is_cjk_end {
        Some(pos + 3)
    } else {
        None
    }
}

/// 在 `[start_byte..window_end]` 内按优先级搜寻最佳切分点：
/// 段落换行（`\n\n` / `\n`） > CJK/ASCII 句读 > 空白 > 窗口末尾合法字符边界。
fn pick_split_byte(text: &str, start_byte: usize, target_end: usize, max_end: usize) -> usize {
    if max_end >= text.len() {
        return text.len();
    }
    let slice = &text[start_byte..max_end];
    let bytes = slice.as_bytes();
    let rel_target = target_end.saturating_sub(start_byte).min(bytes.len());
    let min_accept = rel_target / 3;

    let mut best_para: Option<usize> = None;
    let mut best_sent: Option<usize> = None;
    let mut best_space: Option<usize> = None;

    // 快速用 8 字节 SWAR 跳过纯 ASCII 且不含分隔符/空白的区段，命中断点或非 ASCII 时再精确解析
    let mut i = 0usize;
    while i < bytes.len() {
        while i + 8 <= bytes.len() {
            let Ok(chunk) = <[u8; 8]>::try_from(&bytes[i..i + 8]) else {
                break;
            };
            let word = u64::from_le_bytes(chunk);
            if word_can_skip_ascii_swar(word) {
                i += 8;
            } else {
                break;
            }
        }
        if i >= bytes.len() {
            break;
        }
        let b = bytes[i];
        if b < 0x80 {
            if b == b'\n' {
                let end = i + 1;
                if end >= min_accept {
                    best_para = Some(end);
                }
            } else if matches!(b, b'.' | b'!' | b'?' | b';')
                && (i + 1 >= bytes.len() || bytes[i + 1].is_ascii_whitespace())
            {
                let end = i + 1;
                if end >= min_accept {
                    best_sent = Some(end);
                }
            } else if matches!(b, b' ' | b'\t') && i >= min_accept {
                best_space = Some(i + 1);
            }
            if i >= rel_target && (best_para.is_some() || best_sent.is_some()) {
                break;
            }
            i += 1;
        } else if let Some(end) = match_cjk_sentence_end(bytes, i) {
            if end >= min_accept {
                best_sent = Some(end);
            }
            i = end;
            if i >= rel_target && best_sent.is_some() {
                break;
            }
        } else {
            let char_len = if b & 0xE0 == 0xC0 {
                2
            } else if b & 0xF0 == 0xE0 {
                3
            } else if b & 0xF8 == 0xF0 {
                4
            } else {
                1
            };
            i = (i + char_len).min(bytes.len());
        }
    }

    let chosen_rel = best_para
        .or(best_sent)
        .or(best_space)
        .unwrap_or(rel_target.max(1));
    let abs = floor_char_boundary(text, start_byte + chosen_rel);
    if abs <= start_byte {
        ceil_char_boundary(text, start_byte + 1)
    } else {
        abs
    }
}

/// 将 `start_byte` 向前推进最多 `char_limit` 个 Unicode 标量值，返回合法字节结束位。
fn advance_n_chars(text: &str, start_byte: usize, char_limit: usize) -> usize {
    if char_limit == 0 || start_byte >= text.len() {
        return start_byte.min(text.len());
    }
    match text[start_byte..].char_indices().nth(char_limit) {
        Some((rel, _)) => start_byte + rel,
        None => text.len(),
    }
}

/// 从 `end_byte` 向前退回最多 `overlap_chars` 个字符计算下一分块起点，并严格保证 `next > start_byte`。
fn retreat_overlap_start(
    text: &str,
    start_byte: usize,
    end_byte: usize,
    overlap_chars: usize,
) -> usize {
    if overlap_chars == 0 || end_byte >= text.len() {
        return end_byte;
    }
    let slice = &text[start_byte..end_byte];
    let mut back_start = end_byte;
    for (count, (rel, _)) in slice.char_indices().rev().enumerate() {
        if count + 1 >= overlap_chars {
            back_start = start_byte + rel;
            break;
        }
    }
    if back_start <= start_byte {
        ceil_char_boundary(text, start_byte + 1).min(end_byte)
    } else {
        back_start
    }
}

/// 高吞吐 UTF-8 CJK 句子与段落边界分块。
pub fn chunk_text_fast(text: &str, options: TextChunkOptions) -> Vec<FastTextChunk> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    let target_chars = options.target_chars.max(1);
    let max_chars = options.max_chars.max(target_chars);
    let overlap_chars = options.overlap_chars.min(target_chars.saturating_sub(1));

    let mut chunks = Vec::new();
    let mut start_byte = 0usize;
    let mut index = 0usize;

    while start_byte < text.len() {
        let target_end = advance_n_chars(text, start_byte, target_chars);
        let max_end = advance_n_chars(text, start_byte, max_chars);
        let end_byte = pick_split_byte(text, start_byte, target_end, max_end);
        let piece = &text[start_byte..end_byte];
        if !piece.trim().is_empty() {
            chunks.push(FastTextChunk {
                index,
                text: piece.to_string(),
                byte_start: start_byte,
                byte_end: end_byte,
                char_count: piece.chars().count(),
            });
            index += 1;
        }
        if end_byte >= text.len() {
            break;
        }
        start_byte = retreat_overlap_start(text, start_byte, end_byte, overlap_chars);
    }

    chunks
}

#[cfg(test)]
mod tests {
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
}
