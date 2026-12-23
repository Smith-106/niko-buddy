// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

//! 纯 Rust Clean-Room PDF `ToUnicode` CMap 解析器、内容流解码器与断码页修复/标记助手（W1-7）。
//!
//! 职责：
//!   1. 解析 PDF `ToUnicode` CMap（`begincmap` / `beginbfchar` / `beginbfrange`，
//!      支持 1/2/4 字节码位 → UTF-16BE Unicode，含代理对与上限保护）；
//!   2. 构建字体名 → CMap 注册表，解码内容流中的 `Tf` 字体切换、`(...)`、`<HEX>` 与 `TJ` 数组；
//!   3. 统一评估 PDFium / 文本断码率，并在断码超阈值时优先用纯 Rust CMap 修复或输出结构化 OCR 标记。

use std::collections::HashMap;

/// 单个 `beginbfrange` 允许展开的最大码位跨度（防止恶意/畸形 PDF 导致内存放大）。
const MAX_BFRANGE_SPAN: u32 = 4096;

/// 触发断码判定的最小样本字符数与断码占比阈值。
pub(crate) const BROKEN_GLYPH_MIN_CHARS: usize = 8;
pub(crate) const BROKEN_GLYPH_RATIO_THRESHOLD: f64 = 0.20;

/// 单个 PDF 字体的 `ToUnicode` 映射表。
#[derive(Debug, Clone, Default)]
pub(crate) struct PdfCMap {
    /// 键为 `(字节宽度 1|2|4, 大端无符号码位)`，值为解码后的 UTF-8 字符串。
    mappings: HashMap<(u8, u32), String>,
    /// 已出现的码位字节宽度，按降序排列（最长优先匹配）。
    byte_widths: Vec<u8>,
}

impl PdfCMap {
    pub(crate) fn is_empty(&self) -> bool {
        self.mappings.is_empty()
    }

    fn insert(&mut self, byte_width: u8, code: u32, unicode: String) {
        if unicode.is_empty() || byte_width == 0 || byte_width > 4 {
            return;
        }
        self.mappings.insert((byte_width, code), unicode);
        if !self.byte_widths.contains(&byte_width) {
            self.byte_widths.push(byte_width);
            self.byte_widths.sort_by(|a, b| b.cmp(a));
        }
    }

    /// 按最长码位优先规则将原始字节序列解码为 UTF-8 文本，返回 `(解码结果, 命中字符数)`。
    pub(crate) fn decode_bytes(&self, bytes: &[u8]) -> (String, usize) {
        if self.mappings.is_empty() || bytes.is_empty() {
            return (String::new(), 0);
        }
        let mut out = String::new();
        let mut hits = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            let mut matched = false;
            for &width in &self.byte_widths {
                let w = width as usize;
                if i + w > bytes.len() {
                    continue;
                }
                let code = bytes_to_u32_be(&bytes[i..i + w]);
                if let Some(mapped) = self.mappings.get(&(width, code)) {
                    out.push_str(mapped);
                    hits += 1;
                    i += w;
                    matched = true;
                    break;
                }
            }
            if !matched {
                // 未命中映射时保留可打印 ASCII，其余单字节步进跳过
                let b = bytes[i];
                if (0x20..=0x7E).contains(&b) {
                    out.push(b as char);
                }
                i += 1;
            }
        }
        (out, hits)
    }
}

/// PDF 字体资源名到 `PdfCMap` 的注册表。
#[derive(Debug, Clone, Default)]
pub(crate) struct PdfFontCMapRegistry {
    by_font_name: HashMap<String, PdfCMap>,
    default_cmap: Option<PdfCMap>,
}

impl PdfFontCMapRegistry {
    /// 从已解析的 PDF 对象表构建字体 → `ToUnicode` CMap 注册表。
    pub(crate) fn from_pdf_objects(
        objects: &[(u32, Vec<u8>)],
        extract_stream: fn(&[u8]) -> Option<Vec<u8>>,
    ) -> Self {
        let mut cmaps_by_obj: HashMap<u32, PdfCMap> = HashMap::new();
        let mut font_obj_to_cmap_obj: HashMap<u32, u32> = HashMap::new();

        for (obj_id, body) in objects {
            if let Some(stream) = extract_stream(body) {
                if let Some(cmap) = parse_tounicode_cmap(&stream) {
                    if !cmap.is_empty() {
                        cmaps_by_obj.insert(*obj_id, cmap);
                    }
                }
            }
            if let Some(tounicode_id) = parse_indirect_ref_after_key(body, b"/ToUnicode") {
                font_obj_to_cmap_obj.insert(*obj_id, tounicode_id);
            }
        }

        let mut by_font_name: HashMap<String, PdfCMap> = HashMap::new();
        if !cmaps_by_obj.is_empty() {
            for (_obj_id, body) in objects {
                for (font_name, target_obj_id) in parse_font_name_refs(body) {
                    if let Some(&cmap_id) = font_obj_to_cmap_obj.get(&target_obj_id) {
                        if let Some(cmap) = cmaps_by_obj.get(&cmap_id) {
                            by_font_name.insert(font_name, cmap.clone());
                        }
                    } else if let Some(cmap) = cmaps_by_obj.get(&target_obj_id) {
                        by_font_name.insert(font_name, cmap.clone());
                    }
                }
            }
        }

        let default_cmap = if cmaps_by_obj.len() == 1 {
            cmaps_by_obj.values().next().cloned()
        } else {
            None
        };

        Self {
            by_font_name,
            default_cmap,
        }
    }

    pub(crate) fn get(&self, font_name: Option<&str>) -> Option<&PdfCMap> {
        if let Some(name) = font_name {
            if let Some(cmap) = self.by_font_name.get(name) {
                return Some(cmap);
            }
        }
        self.default_cmap.as_ref()
    }
}

fn bytes_to_u32_be(slice: &[u8]) -> u32 {
    let mut acc = 0u32;
    for &b in slice {
        acc = (acc << 8) | u32::from(b);
    }
    acc
}

fn decode_hex_bytes(hex: &str) -> Option<Vec<u8>> {
    let mut clean: String = hex.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if clean.is_empty() {
        return None;
    }
    // PDF 1.7 §7.3.4.3：十六进制字符串为奇数长度时末尾隐式补 0
    if !clean.len().is_multiple_of(2) {
        clean.push('0');
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    let raw = clean.as_bytes();
    for &[hi_b, lo_b] in raw.as_chunks::<2>().0 {
        let hi = hex_nibble(hi_b)?;
        let lo = hex_nibble(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_utf16be_hex(hex: &str) -> Option<String> {
    let bytes = decode_hex_bytes(hex)?;
    if bytes.is_empty() {
        return None;
    }
    if bytes.len() == 1 {
        return Some((bytes[0] as char).to_string());
    }
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| u16::from_be_bytes(c))
        .collect();
    let decoded: String = char::decode_utf16(units).filter_map(Result::ok).collect();
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn increment_utf16be_bytes(bytes: &[u8], delta: u32) -> Option<String> {
    if bytes.len() < 2 || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| u16::from_be_bytes(c))
        .collect();
    // 对最后一个 UTF-16 码元递增（PDF bfrange 标准语义；代理对增量亦覆盖常见汉字区）
    if units.len() == 2
        && (0xD800..=0xDBFF).contains(&units[0])
        && (0xDC00..=0xDFFF).contains(&units[1])
    {
        let base_cp =
            0x10000 + ((u32::from(units[0]) - 0xD800) << 10) + (u32::from(units[1]) - 0xDC00);
        let target_cp = base_cp.checked_add(delta)?;
        return char::from_u32(target_cp).map(|c| c.to_string());
    }
    let last = units.last_mut()?;
    let next_unit = u32::from(*last).checked_add(delta)?;
    if next_unit > u32::from(u16::MAX) {
        return None;
    }
    *last = next_unit as u16;
    let decoded: String = char::decode_utf16(units).filter_map(Result::ok).collect();
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn parse_code_hex(hex: &str) -> Option<(u8, u32)> {
    let bytes = decode_hex_bytes(hex)?;
    if bytes.is_empty() || bytes.len() > 4 {
        return None;
    }
    Some((bytes.len() as u8, bytes_to_u32_be(&bytes)))
}

#[derive(Debug, PartialEq, Eq)]
enum CMapToken {
    Hex(String),
    ArrayStart,
    ArrayEnd,
    Word(String),
}

fn tokenize_cmap(text: &str) -> Vec<CMapToken> {
    let mut tokens = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'%' {
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if b == b'<' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'<' {
                i += 2;
                continue;
            }
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != b'>' {
                i += 1;
            }
            tokens.push(CMapToken::Hex(text[start..i].to_string()));
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if b == b'[' {
            tokens.push(CMapToken::ArrayStart);
            i += 1;
            continue;
        }
        if b == b']' {
            tokens.push(CMapToken::ArrayEnd);
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'<' | b'>' | b'[' | b']' | b'%')
        {
            i += 1;
        }
        if i > start {
            tokens.push(CMapToken::Word(text[start..i].to_string()));
        } else {
            i += 1;
        }
    }
    tokens
}

/// 解析 PDF `ToUnicode` CMap 流（支持 `beginbfchar` 与 `beginbfrange`，1/2/4 字节码位）。
pub(crate) fn parse_tounicode_cmap(raw: &[u8]) -> Option<PdfCMap> {
    let text = String::from_utf8_lossy(raw);
    if !text.contains("begincmap")
        && !text.contains("beginbfchar")
        && !text.contains("beginbfrange")
    {
        return None;
    }

    let tokens = tokenize_cmap(&text);
    let mut cmap = PdfCMap::default();
    let mut i = 0usize;

    while i < tokens.len() {
        match &tokens[i] {
            CMapToken::Word(w) if w == "beginbfchar" => {
                i += 1;
                while i < tokens.len() {
                    if matches!(&tokens[i], CMapToken::Word(end) if end == "endbfchar") {
                        i += 1;
                        break;
                    }
                    if i + 1 < tokens.len() {
                        if let (CMapToken::Hex(src), CMapToken::Hex(dst)) =
                            (&tokens[i], &tokens[i + 1])
                        {
                            if let (Some((w_bytes, code)), Some(uni)) =
                                (parse_code_hex(src), decode_utf16be_hex(dst))
                            {
                                cmap.insert(w_bytes, code, uni);
                            }
                            i += 2;
                            continue;
                        }
                    }
                    i += 1;
                }
            }
            CMapToken::Word(w) if w == "beginbfrange" => {
                i += 1;
                while i < tokens.len() {
                    if matches!(&tokens[i], CMapToken::Word(end) if end == "endbfrange") {
                        i += 1;
                        break;
                    }
                    if i + 2 < tokens.len() {
                        if let (CMapToken::Hex(start_hex), CMapToken::Hex(end_hex)) =
                            (&tokens[i], &tokens[i + 1])
                        {
                            if let (Some((sw, start_code)), Some((ew, end_code))) =
                                (parse_code_hex(start_hex), parse_code_hex(end_hex))
                            {
                                if sw == ew && end_code >= start_code {
                                    let span = (end_code - start_code).min(MAX_BFRANGE_SPAN);
                                    match &tokens[i + 2] {
                                        CMapToken::Hex(dst_hex) => {
                                            if let Some(dst_bytes) = decode_hex_bytes(dst_hex) {
                                                for offset in 0..=span {
                                                    if let Some(uni) =
                                                        increment_utf16be_bytes(&dst_bytes, offset)
                                                    {
                                                        cmap.insert(sw, start_code + offset, uni);
                                                    }
                                                }
                                            }
                                            i += 3;
                                            continue;
                                        }
                                        CMapToken::ArrayStart => {
                                            let mut cursor = i + 3;
                                            let mut offset = 0u32;
                                            while cursor < tokens.len() {
                                                match &tokens[cursor] {
                                                    CMapToken::ArrayEnd => {
                                                        cursor += 1;
                                                        break;
                                                    }
                                                    CMapToken::Hex(dst_hex) => {
                                                        if offset <= span {
                                                            if let Some(uni) =
                                                                decode_utf16be_hex(dst_hex)
                                                            {
                                                                cmap.insert(
                                                                    sw,
                                                                    start_code + offset,
                                                                    uni,
                                                                );
                                                            }
                                                        }
                                                        offset = offset.saturating_add(1);
                                                        cursor += 1;
                                                    }
                                                    _ => {
                                                        cursor += 1;
                                                    }
                                                }
                                            }
                                            i = cursor;
                                            continue;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }
                    i += 1;
                }
            }
            _ => {
                i += 1;
            }
        }
    }

    if cmap.is_empty() {
        None
    } else {
        Some(cmap)
    }
}

fn find_subslice_local(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_indirect_ref_after_key(body: &[u8], key: &[u8]) -> Option<u32> {
    let idx = find_subslice_local(body, key)?;
    let rest = String::from_utf8_lossy(&body[idx + key.len()..]);
    let mut parts = rest.split_whitespace();
    let obj_id = parts.next()?.parse::<u32>().ok()?;
    let _gen = parts.next()?.parse::<u32>().ok()?;
    if parts.next()? == "R" {
        Some(obj_id)
    } else {
        None
    }
}

fn parse_font_name_refs(body: &[u8]) -> Vec<(String, u32)> {
    let text = String::from_utf8_lossy(body);
    let mut out = Vec::new();
    let tokens: Vec<&str> = text
        .split(|c: char| c.is_ascii_whitespace() || matches!(c, '<' | '>' | '[' | ']' | '(' | ')'))
        .filter(|s| !s.is_empty())
        .collect();
    let mut i = 0usize;
    while i + 3 < tokens.len() {
        if let Some(name) = tokens[i].strip_prefix('/') {
            if !name.is_empty() && tokens[i + 3] == "R" {
                if let (Ok(obj_id), Ok(_gen)) =
                    (tokens[i + 1].parse::<u32>(), tokens[i + 2].parse::<u32>())
                {
                    // 仅记录像 F1 / TT0 / C2_0 等常见字体资源名（排除 /ToUnicode /Parent /Contents 等保留键）
                    if !matches!(
                        name,
                        "ToUnicode"
                            | "Parent"
                            | "Contents"
                            | "Resources"
                            | "Pages"
                            | "FontDescriptor"
                            | "FontFile"
                            | "FontFile2"
                            | "FontFile3"
                            | "Length"
                            | "Root"
                            | "Info"
                    ) {
                        out.push((name.to_string(), obj_id));
                    }
                    i += 4;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn decode_hex_string_with_cmap(hex: &str, cmap: Option<&PdfCMap>) -> String {
    let Some(bytes) = decode_hex_bytes(hex) else {
        return String::new();
    };
    if let Some(map) = cmap {
        let (decoded, hits) = map.decode_bytes(&bytes);
        if hits > 0 {
            return decoded;
        }
    }
    // 无 CMap 时：优先检测 UTF-16BE BOM (FE FF)
    if bytes.len() >= 4 && bytes[0] == 0xFE && bytes[1] == 0xFF && bytes.len().is_multiple_of(2) {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_be_bytes(c))
            .collect();
        return char::decode_utf16(units).filter_map(Result::ok).collect();
    }
    bytes
        .iter()
        .filter_map(|&b| {
            if (0x20..=0x7E).contains(&b) {
                Some(b as char)
            } else {
                None
            }
        })
        .collect()
}

fn decode_literal_bytes(bytes: &[u8], cmap: Option<&PdfCMap>) -> String {
    if let Some(map) = cmap {
        let (decoded, hits) = map.decode_bytes(bytes);
        if hits > 0 {
            return decoded;
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn push_segment_text(out: &mut String, segment: &str) {
    if segment.is_empty() {
        return;
    }
    out.push_str(segment);
}

fn parse_pdf_literal_string(bytes: &[u8], start: usize) -> (Vec<u8>, usize) {
    let mut i = start + 1;
    let mut depth = 1usize;
    let mut buf = Vec::new();
    while i < bytes.len() && depth > 0 {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 1;
            match bytes[i] {
                b'n' => buf.push(b'\n'),
                b'r' => buf.push(b'\r'),
                b't' => buf.push(b'\t'),
                b'b' => buf.push(0x08),
                b'f' => buf.push(0x0C),
                b'0'..=b'7' => {
                    let mut val = (bytes[i] - b'0') as u16;
                    let mut digits = 1;
                    while digits < 3 && i + 1 < bytes.len() && (b'0'..=b'7').contains(&bytes[i + 1])
                    {
                        i += 1;
                        val = val * 8 + (bytes[i] - b'0') as u16;
                        digits += 1;
                    }
                    buf.push((val & 0xFF) as u8);
                }
                other => buf.push(other),
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            depth += 1;
            buf.push(b'(');
        } else if b == b')' {
            depth -= 1;
            if depth > 0 {
                buf.push(b')');
            }
        } else {
            buf.push(b);
        }
        i += 1;
    }
    (buf, i)
}

/// 带 `ToUnicode` CMap 感知的内容流文本提取器：支持 `Tf` 字体切换、`(...)`、`<HEX>` 与 `TJ` 数组。
pub(crate) fn extract_pdf_content_stream_text_with_cmaps(
    stream: &[u8],
    registry: &PdfFontCMapRegistry,
) -> String {
    // 跳过 CMap 自身定义流，防止将 CMap 源码误当正文页
    if find_subslice_local(stream, b"begincmap").is_some()
        || find_subslice_local(stream, b"beginbfchar").is_some()
        || find_subslice_local(stream, b"beginbfrange").is_some()
    {
        return String::new();
    }
    let has_text_ops = find_subslice_local(stream, b"BT").is_some()
        || find_subslice_local(stream, b"Tj").is_some()
        || find_subslice_local(stream, b"TJ").is_some();
    if !has_text_ops {
        return String::new();
    }

    let mut out = String::new();
    let mut current_font: Option<String> = None;
    let mut last_name: Option<String> = None;
    let mut in_tj_array = false;
    let mut i = 0usize;

    while i < stream.len() {
        let b = stream[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'%' {
            while i < stream.len() && stream[i] != b'\n' && stream[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if b == b'(' {
            let (raw_bytes, next_i) = parse_pdf_literal_string(stream, i);
            let seg = decode_literal_bytes(&raw_bytes, registry.get(current_font.as_deref()));
            push_segment_text(&mut out, &seg);
            i = next_i;
            continue;
        }
        if b == b'<' {
            if i + 1 < stream.len() && stream[i + 1] == b'<' {
                i += 2;
                continue;
            }
            let start = i + 1;
            i = start;
            while i < stream.len() && stream[i] != b'>' {
                i += 1;
            }
            let hex = String::from_utf8_lossy(&stream[start..i]);
            let seg = decode_hex_string_with_cmap(&hex, registry.get(current_font.as_deref()));
            push_segment_text(&mut out, &seg);
            if i < stream.len() {
                i += 1;
            }
            continue;
        }
        if b == b'[' {
            in_tj_array = true;
            i += 1;
            continue;
        }
        if b == b']' {
            in_tj_array = false;
            i += 1;
            continue;
        }
        if b == b'/' {
            let start = i + 1;
            i = start;
            while i < stream.len()
                && !stream[i].is_ascii_whitespace()
                && !matches!(
                    stream[i],
                    b'/' | b'<' | b'>' | b'[' | b']' | b'(' | b')' | b'%'
                )
            {
                i += 1;
            }
            last_name = Some(String::from_utf8_lossy(&stream[start..i]).into_owned());
            continue;
        }

        let start = i;
        while i < stream.len()
            && !stream[i].is_ascii_whitespace()
            && !matches!(
                stream[i],
                b'/' | b'<' | b'>' | b'[' | b']' | b'(' | b')' | b'%'
            )
        {
            i += 1;
        }
        let word = String::from_utf8_lossy(&stream[start..i]);
        if in_tj_array {
            if let Ok(kern) = word.parse::<f64>() {
                if kern < -180.0 && !out.is_empty() && !out.ends_with(' ') && !out.ends_with('\n') {
                    out.push(' ');
                }
            }
            continue;
        }
        match word.as_ref() {
            "Tf" => {
                if let Some(font_name) = last_name.clone() {
                    current_font = Some(font_name);
                }
            }
            "T*" | "Td" | "TD" | "'" | "\"" | "ET" if !out.is_empty() && !out.ends_with('\n') => {
                out.push('\n');
            }
            "Tj" | "TJ" if !out.is_empty() && !out.ends_with('\n') && !out.ends_with(' ') => {
                out.push(' ');
            }
            _ => {}
        }
    }

    out.lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 单页断码评估结果。
#[derive(Debug, Clone, Copy)]
pub(crate) struct PageGlyphAssessment {
    pub(crate) broken_chars: usize,
    pub(crate) total_chars: usize,
    pub(crate) broken_ratio: f64,
    pub(crate) is_broken: bool,
}

fn count_text_broken_chars(text: &str) -> (usize, usize) {
    let mut broken = 0usize;
    let mut total = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() {
            continue;
        }
        total += 1;
        let cp = ch as u32;
        if ch == '\u{FFFD}' || cp == 0 || (0xE000..=0xF8FF).contains(&cp) {
            broken += 1;
        }
    }
    (broken, total)
}

/// 综合 PDFium `FPDFText_HasUnicodeMapError` 计数与文本断码字符，评估单页是否属于断码页。
pub(crate) fn assess_page_broken_glyphs(
    raw_map_errors: Option<(usize, usize)>,
    extracted_text: &str,
) -> PageGlyphAssessment {
    let (text_broken, text_total) = count_text_broken_chars(extracted_text);
    let text_ratio = if text_total > 0 {
        text_broken as f64 / text_total as f64
    } else {
        0.0
    };

    let (broken_chars, total_chars, broken_ratio) = match raw_map_errors {
        Some((raw_broken, raw_total)) if raw_total > 0 => {
            let raw_ratio = raw_broken as f64 / raw_total as f64;
            if raw_ratio >= text_ratio {
                (raw_broken, raw_total, raw_ratio)
            } else {
                (text_broken, text_total, text_ratio)
            }
        }
        _ => (text_broken, text_total, text_ratio),
    };

    let is_broken = (total_chars >= BROKEN_GLYPH_MIN_CHARS
        && broken_ratio >= BROKEN_GLYPH_RATIO_THRESHOLD)
        || (broken_chars >= 4 && broken_ratio >= 0.50);

    PageGlyphAssessment {
        broken_chars,
        total_chars,
        broken_ratio,
        is_broken,
    }
}

/// 当页被判为断码页时：优先尝试采用纯 Rust CMap 修复文本；无法修复则输出结构化 OCR 推荐标记。
pub(crate) fn repair_or_annotate_broken_pdf_page(
    page_num: usize,
    pdfium_text: &str,
    assessment: &PageGlyphAssessment,
    pure_rust_page_text: Option<&str>,
) -> String {
    if !assessment.is_broken {
        return pdfium_text.to_string();
    }
    if let Some(repaired) = pure_rust_page_text {
        let trimmed = repaired.trim();
        if !trimmed.is_empty() {
            let (rep_broken, rep_total) = count_text_broken_chars(trimmed);
            let rep_ratio = if rep_total > 0 {
                rep_broken as f64 / rep_total as f64
            } else {
                1.0
            };
            if rep_total >= 4 && rep_ratio < 0.10 {
                return trimmed.to_string();
            }
        }
    }
    let marker = format!(
        "<!-- pdf:ocr-recommended page={page_num} broken_ratio={:.2} broken_chars={} total_chars={} reason=unicode_map_error -->",
        assessment.broken_ratio, assessment.broken_chars, assessment.total_chars
    );
    if pdfium_text.trim().is_empty() {
        marker
    } else {
        format!("{marker}\n{pdfium_text}")
    }
}

/// W1-7 严格页数对齐守卫：仅当纯 Rust 提取页数与 PDFium 总页数 1:1 对齐时才允许按页下标
/// 采信修复文本；若存在封面/纯图空白页跳过或多流拆分导致页数失配，Fail-Closed 返回 `None`
/// 交由上层输出 `<!-- pdf:ocr-recommended ... -->`，杜绝跨页静默错替。
pub(crate) fn select_aligned_pure_rust_page_text(
    pages: &[crate::commands::fs_pdf::PurePdfPage],
    expected_page_count: usize,
    page_idx: usize,
) -> Option<&str> {
    if pages.len() != expected_page_count {
        return None;
    }
    pages.get(page_idx).map(|p| p.text.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bfchar_and_bfrange_1_2_4_bytes_with_surrogates() {
        let cmap_stream = br#"
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
1 begincodespacerange
<00> <FF>
<0000> <FFFF>
endcodespacerange
3 beginbfchar
<41> <4E2D>
<0001> <6587>
<00000002> <D83DDE00>
endbfchar
2 beginbfrange
<0010> <0012> <4E00>
<0020> <0021> [<6797> <6E0A>]
endbfrange
endcmap
"#;
        let cmap = parse_tounicode_cmap(cmap_stream).expect("cmap parsed");
        assert_eq!(cmap.decode_bytes(&[0x41]).0, "中");
        assert_eq!(cmap.decode_bytes(&[0x00, 0x01]).0, "文");
        assert_eq!(cmap.decode_bytes(&[0x00, 0x00, 0x00, 0x02]).0, "\u{1F600}");
        assert_eq!(
            cmap.decode_bytes(&[0x00, 0x10, 0x00, 0x11, 0x00, 0x12]).0,
            "\u{4E00}\u{4E01}\u{4E02}"
        );
        assert_eq!(cmap.decode_bytes(&[0x00, 0x20, 0x00, 0x21]).0, "林渊");
    }

    #[test]
    fn decodes_tf_font_switch_hex_and_tj_array() {
        let cmap1 = parse_tounicode_cmap(
            b"begincmap\n2 beginbfchar\n<0001> <6797>\n<0002> <6E0A>\nendbfchar\nendcmap",
        )
        .unwrap();
        let cmap2 = parse_tounicode_cmap(
            b"begincmap\n2 beginbfchar\n<0001> <9752>\n<0002> <94DC>\nendbfchar\nendcmap",
        )
        .unwrap();
        let mut by_font_name = HashMap::new();
        by_font_name.insert("F1".to_string(), cmap1);
        by_font_name.insert("F2".to_string(), cmap2);
        let registry = PdfFontCMapRegistry {
            by_font_name,
            default_cmap: None,
        };

        let content = b"BT /F1 12 Tf [<0001> -200 <0002>] TJ /F2 12 Tf <00010002> Tj ET";
        let text = extract_pdf_content_stream_text_with_cmaps(content, &registry);
        assert!(text.contains("林 渊"), "got: {text}");
        assert!(text.contains("青铜"), "got: {text}");
    }

    #[test]
    fn skips_cmap_definition_stream_as_content() {
        let registry = PdfFontCMapRegistry::default();
        let cmap = b"begincmap\n1 beginbfchar\n<0001> <4E2D>\nendbfchar\nendcmap";
        assert_eq!(
            extract_pdf_content_stream_text_with_cmaps(cmap, &registry),
            ""
        );
    }

    #[test]
    fn assesses_broken_glyphs_and_repairs_or_marks_ocr() {
        let broken = assess_page_broken_glyphs(Some((10, 20)), "normal text");
        assert!(broken.is_broken);
        assert!((broken.broken_ratio - 0.5).abs() < 1e-6);

        let repaired = repair_or_annotate_broken_pdf_page(
            2,
            "\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}",
            &broken,
            Some("林渊推开了古殿石门"),
        );
        assert_eq!(repaired, "林渊推开了古殿石门");

        let marked = repair_or_annotate_broken_pdf_page(
            3,
            "\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}",
            &broken,
            None,
        );
        assert!(marked.starts_with("<!-- pdf:ocr-recommended page=3 broken_ratio=0.50"));
        assert!(marked.contains("reason=unicode_map_error"));
    }

    #[test]
    fn assesses_clean_page_without_annotation() {
        let clean = assess_page_broken_glyphs(Some((0, 100)), "一切正常中文内容");
        assert!(!clean.is_broken);
        assert_eq!(
            repair_or_annotate_broken_pdf_page(1, "一切正常中文内容", &clean, Some("不应替换")),
            "一切正常中文内容"
        );
    }

    #[test]
    fn page_count_mismatch_guard_fails_closed_and_odd_hex_pads_zero() {
        let pages = vec![crate::commands::fs_pdf::PurePdfPage {
            text: "第二页正文内容".to_string(),
            images: Vec::new(),
        }];
        // PDFium 共 2 页而纯 Rust 仅提 1 页（例如跳过纯图封面）→ 严禁错页替换
        assert_eq!(select_aligned_pure_rust_page_text(&pages, 2, 0), None);
        // 1:1 对齐时正常返回
        assert_eq!(
            select_aligned_pure_rust_page_text(&pages, 1, 0),
            Some("第二页正文内容")
        );
        // PDF 奇数长度 <HEX> 末尾隐式补 0：`<4E2>` -> `<4E20>`
        assert_eq!(decode_hex_bytes("4E2"), Some(vec![0x4E, 0x20]));
    }
}
