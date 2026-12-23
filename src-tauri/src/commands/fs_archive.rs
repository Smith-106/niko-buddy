// SPDX-License-Identifier: GPL-3.0-only

//! Pure archive/text extraction helpers moved out of `fs.rs` (S5 split).
//!
//! This module contains only side-effect-free (or single-file-read) helpers
//! for ZIP/XML/HTML/EPUB text extraction plus their unit tests. Tauri
//! command entry points (`read_file`, `write_file`, …) and shared storage
//! helpers (`resolve_project_storage_path`, `lock_pdfium`, `pdfium`,
//! `set_resource_dir_hint`, …) stay in `fs.rs` and re-export these helpers
//! via `pub use` for path compatibility.

use std::fs;
use std::io::Read as IoRead;
use std::sync::OnceLock;

use serde::Deserialize;

const ARCHIVE_LIMITS_JSON: &str = include_str!("../../../src/lib/novel/archive-limits.json");

/// Cross-end archive / EPUB / Office extraction safety limits loaded from
/// `src/lib/novel/archive-limits.json` (single source of truth shared with TypeScript).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveLimits {
    pub(crate) max_base64_file_bytes: u64,
    pub(crate) max_archive_input_bytes: u64,
    pub(crate) max_archive_uncompressed_bytes: u64,
    pub(crate) max_archive_text_entry_bytes: u64,
    pub(crate) max_archive_entry_count: usize,
}

const FALLBACK_ARCHIVE_LIMITS: ArchiveLimits = ArchiveLimits {
    max_base64_file_bytes: 128 * 1024 * 1024,
    max_archive_input_bytes: 128 * 1024 * 1024,
    max_archive_uncompressed_bytes: 256 * 1024 * 1024,
    max_archive_text_entry_bytes: 32 * 1024 * 1024,
    max_archive_entry_count: 4096,
};

pub(crate) fn archive_limits() -> &'static ArchiveLimits {
    static LIMITS: OnceLock<ArchiveLimits> = OnceLock::new();
    LIMITS.get_or_init(|| {
        serde_json::from_str(ARCHIVE_LIMITS_JSON).unwrap_or(FALLBACK_ARCHIVE_LIMITS)
    })
}

/// 单个文本/XML ZIP 条目解压上限（32 MiB）与单次文档提取总字节预算（256 MiB）。
#[cfg(test)]
pub(crate) const MAX_ZIP_TEXT_ENTRY_BYTES: u64 =
    FALLBACK_ARCHIVE_LIMITS.max_archive_text_entry_bytes;
#[cfg(test)]
pub(crate) const MAX_ZIP_TOTAL_TEXT_BYTES: u64 =
    FALLBACK_ARCHIVE_LIMITS.max_archive_uncompressed_bytes;
#[cfg(test)]
pub(crate) const MAX_ARCHIVE_TEXT_ENTRIES: usize = FALLBACK_ARCHIVE_LIMITS.max_archive_entry_count;

/// 流式有界读取 ZIP 条目原始字节，同时执行单条目上限与共享总解压字节预算。
pub(crate) fn read_zip_bytes_with_budget(
    archive: &mut zip::ZipArchive<fs::File>,
    name: &str,
    per_entry_limit: u64,
    total_read: &mut u64,
    total_limit: u64,
) -> Result<Option<Vec<u8>>, String> {
    let file = match archive.by_name(name) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("Failed to open zip entry '{name}': {e}")),
    };
    let remaining = total_limit.saturating_sub(*total_read);
    let cap = per_entry_limit.min(remaining);
    let mut bytes = Vec::new();
    file.take(cap.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read zip entry '{name}': {e}"))?;
    if (bytes.len() as u64) > cap {
        return Err(format!(
            "ZIP entry '{name}' exceeds extraction budget (entry_limit={per_entry_limit}, total_limit={total_limit})"
        ));
    }
    *total_read = total_read.saturating_add(bytes.len() as u64);
    Ok(Some(bytes))
}

/// 流式有界读取 ZIP 文本条目（严格 UTF-8），同时执行单条目上限与共享总解压字节预算。
pub(crate) fn read_zip_file_with_budget(
    archive: &mut zip::ZipArchive<fs::File>,
    name: &str,
    per_entry_limit: u64,
    total_read: &mut u64,
    total_limit: u64,
) -> Result<Option<String>, String> {
    let Some(bytes) =
        read_zip_bytes_with_budget(archive, name, per_entry_limit, total_read, total_limit)?
    else {
        return Ok(None);
    };
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|e| format!("ZIP entry '{name}' is not valid UTF-8: {e}"))
}

fn decode_utf32_bytes(payload: &[u8], little_endian: bool) -> String {
    let mut out = String::with_capacity(payload.len() / 4);
    let (chunks, remainder) = payload.as_chunks::<4>();
    for &arr in chunks {
        let code = if little_endian {
            u32::from_le_bytes(arr)
        } else {
            u32::from_be_bytes(arr)
        };
        out.push(char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER));
    }
    if !remainder.is_empty() {
        out.push(char::REPLACEMENT_CHARACTER);
    }
    out
}

/// 解码纯文本字节：按 UTF-32 BOM → UTF-8 BOM → UTF-16 LE/BE BOM → 严格 UTF-8 → GB18030 顺序探测。
pub(crate) fn decode_plain_text_bytes(bytes: Vec<u8>) -> String {
    if bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
        return decode_utf32_bytes(&bytes[4..], true);
    }
    if bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
        return decode_utf32_bytes(&bytes[4..], false);
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return match String::from_utf8(bytes) {
            Ok(mut text) => {
                text.drain(..3);
                text
            }
            Err(err) => {
                let raw = err.into_bytes();
                let (decoded, _) = encoding_rs::GB18030.decode_without_bom_handling(&raw[3..]);
                decoded.into_owned()
            }
        };
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (decoded, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(&bytes[2..]);
        return decoded.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (decoded, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(&bytes[2..]);
        return decoded.into_owned();
    }
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => {
            let raw = err.into_bytes();
            let (decoded, _, _) = encoding_rs::GB18030.decode(&raw);
            decoded.into_owned()
        }
    }
}

fn sniff_declared_charset(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(1024)];
    let ascii = String::from_utf8_lossy(head);
    let lower = ascii.to_ascii_lowercase();
    for marker in ["encoding=", "charset="] {
        let Some(pos) = lower.find(marker) else {
            continue;
        };
        let rest = lower[pos + marker.len()..].trim_start();
        let rest = rest.trim_start_matches(['"', '\'']);
        let end = rest
            .find(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .unwrap_or(rest.len());
        let label = &rest[..end];
        if !label.is_empty() {
            return Some(label.to_string());
        }
    }
    None
}

/// 解码 EPUB XML/XHTML 字节：BOM 优先 → XML/HTML 声明字符集 → 严格 UTF-8 → GB18030 回退。
pub(crate) fn decode_xhtml_or_xml_bytes(bytes: Vec<u8>) -> String {
    if bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00])
        || bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF])
        || bytes.starts_with(&[0xEF, 0xBB, 0xBF])
        || bytes.starts_with(&[0xFF, 0xFE])
        || bytes.starts_with(&[0xFE, 0xFF])
    {
        return decode_plain_text_bytes(bytes);
    }
    if let Some(label) = sniff_declared_charset(&bytes) {
        if let Some(enc) = encoding_rs::Encoding::for_label(label.as_bytes()) {
            if enc != encoding_rs::UTF_8 {
                let (decoded, _, _) = enc.decode(&bytes);
                return decoded.into_owned();
            }
        }
    }
    decode_plain_text_bytes(bytes)
}

#[cfg(test)]
pub(crate) fn read_zip_file(archive: &mut zip::ZipArchive<fs::File>, name: &str) -> Option<String> {
    let limits = archive_limits();
    let mut total = 0u64;
    read_zip_file_with_budget(
        archive,
        name,
        limits.max_archive_text_entry_bytes,
        &mut total,
        limits.max_archive_text_entry_bytes,
    )
    .ok()
    .flatten()
}

pub(crate) fn decode_xml_entities(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#10;", "\n")
        .replace("&#13;", "")
}

struct DocxMarkdownState {
    result: String,
    paragraph_text: String,
    is_heading: bool,
    heading_level: u8,
    is_bold: bool,
    is_italic: bool,
    in_table: bool,
    table_rows: Vec<Vec<String>>,
    table_row: Vec<String>,
    table_cell_text: String,
    in_cell: bool,
    in_list_item: bool,
}

impl DocxMarkdownState {
    fn new() -> Self {
        Self {
            result: String::new(),
            paragraph_text: String::new(),
            is_heading: false,
            heading_level: 1,
            is_bold: false,
            is_italic: false,
            in_table: false,
            table_rows: Vec::new(),
            table_row: Vec::new(),
            table_cell_text: String::new(),
            in_cell: false,
            in_list_item: false,
        }
    }

    fn flush_paragraph(&mut self) {
        let text = self.paragraph_text.trim().to_string();
        if !text.is_empty() {
            if self.in_table && self.in_cell {
                if !self.table_cell_text.is_empty() {
                    self.table_cell_text.push_str("<br>");
                }
                self.table_cell_text.push_str(&text);
            } else if self.is_heading {
                let prefix = "#".repeat(self.heading_level as usize);
                self.result.push_str(&format!("{} {}\n\n", prefix, text));
            } else if self.in_list_item {
                self.result.push_str(&format!("- {}\n", text));
            } else {
                self.result.push_str(&text);
                self.result.push_str("\n\n");
            }
        }
        self.paragraph_text.clear();
    }

    fn flush_table(&mut self) {
        if self.table_rows.is_empty() {
            return;
        }
        let max_cols = self.table_rows.iter().map(Vec::len).max().unwrap_or(0);
        if max_cols == 0 {
            self.table_rows.clear();
            return;
        }
        for (i, row) in self.table_rows.iter().enumerate() {
            let mut padded = row.clone();
            padded.resize(max_cols, String::new());
            self.result.push_str("| ");
            self.result.push_str(&padded.join(" | "));
            self.result.push_str(" |\n");
            if i == 0 {
                self.result.push('|');
                for _ in 0..max_cols {
                    self.result.push_str(" --- |");
                }
                self.result.push('\n');
            }
        }
        self.result.push('\n');
        self.table_rows.clear();
    }
}

fn handle_docx_tag(
    state: &mut DocxMarkdownState,
    tag_name: &str,
    tag_content: &str,
    is_closing: bool,
    chars: &[char],
    i: &mut usize,
) {
    let len = chars.len();
    match tag_name {
        "w:p" if !is_closing => {
            state.paragraph_text.clear();
            state.is_heading = false;
            state.heading_level = 1;
            state.in_list_item = false;
        }
        "w:p" if is_closing => state.flush_paragraph(),
        "w:numPr" if !is_closing => {
            state.in_list_item = true;
        }
        "w:pStyle" if !is_closing => {
            if tag_content.contains("Heading") || tag_content.contains("heading") {
                state.is_heading = true;
                if let Some(pos) = tag_content.find("Heading") {
                    if let Some(ch) = tag_content[pos + 7..].chars().next() {
                        if ch.is_ascii_digit() {
                            state.heading_level = ch.to_digit(10).unwrap_or(1) as u8;
                        }
                    }
                }
            }
            if tag_content.contains("ListParagraph") || tag_content.contains("listParagraph") {
                state.in_list_item = true;
            }
        }
        "w:b"
            if !is_closing
                && !tag_content.contains("w:val=\"0\"")
                && !tag_content.contains("w:val=\"false\"") =>
        {
            state.is_bold = true;
        }
        "w:i"
            if !is_closing
                && !tag_content.contains("w:val=\"0\"")
                && !tag_content.contains("w:val=\"false\"") =>
        {
            state.is_italic = true;
        }
        "w:r" if is_closing => {
            state.is_bold = false;
            state.is_italic = false;
        }
        "w:t" if !is_closing => {
            let mut text = String::new();
            while *i < len && chars[*i] != '<' {
                text.push(chars[*i]);
                *i += 1;
            }
            let decoded = decode_xml_entities(&text);
            if state.is_bold && state.is_italic {
                state.paragraph_text.push_str(&format!("***{}***", decoded));
            } else if state.is_bold {
                state.paragraph_text.push_str(&format!("**{}**", decoded));
            } else if state.is_italic {
                state.paragraph_text.push_str(&format!("*{}*", decoded));
            } else {
                state.paragraph_text.push_str(&decoded);
            }
        }
        "w:br" if !is_closing => {
            if state.in_table && state.in_cell {
                if !state.paragraph_text.is_empty() {
                    state.paragraph_text.push_str("<br>");
                }
            } else if !state.paragraph_text.is_empty() {
                state.paragraph_text.push('\n');
            }
        }
        "w:tbl" if !is_closing => {
            state.in_table = true;
            state.table_rows.clear();
        }
        "w:tbl" if is_closing => {
            state.in_table = false;
            state.flush_table();
        }
        "w:tr" if !is_closing => state.table_row.clear(),
        "w:tr" if is_closing => {
            if !state.table_row.is_empty() {
                let row = std::mem::take(&mut state.table_row);
                state.table_rows.push(row);
            }
        }
        "w:tc" if !is_closing => {
            state.in_cell = true;
            state.table_cell_text.clear();
        }
        "w:tc" if is_closing => {
            state
                .table_row
                .push(state.table_cell_text.trim().replace('|', "\\|"));
            state.in_cell = false;
            state.table_cell_text.clear();
        }
        _ => {}
    }
}

/// Extract DOCX to Markdown preserving headings, paragraphs, lists, tables, bold/italic.
pub(crate) fn extract_docx_markdown(
    archive: &mut zip::ZipArchive<fs::File>,
) -> Result<String, String> {
    let limits = archive_limits();
    if archive.len() > limits.max_archive_entry_count {
        return Err(format!(
            "DOCX archive has {} entries, exceeding limit {}",
            archive.len(),
            limits.max_archive_entry_count
        ));
    }
    let mut total_read = 0u64;
    let xml = read_zip_file_with_budget(
        archive,
        "word/document.xml",
        limits.max_archive_text_entry_bytes,
        &mut total_read,
        limits.max_archive_uncompressed_bytes,
    )?
    .ok_or_else(|| "No document.xml found".to_string())?;

    let mut i = 0;
    let chars: Vec<char> = xml.chars().collect();
    let len = chars.len();
    let mut state = DocxMarkdownState::new();

    while i < len {
        if chars[i] == '<' {
            i += 1;
            let is_closing = i < len && chars[i] == '/';
            if is_closing {
                i += 1;
            }
            let mut tag_name = String::new();
            while i < len && chars[i] != '>' && chars[i] != ' ' && chars[i] != '/' {
                tag_name.push(chars[i]);
                i += 1;
            }
            let mut tag_content = String::new();
            while i < len && chars[i] != '>' {
                tag_content.push(chars[i]);
                i += 1;
            }
            if i < len {
                i += 1;
            }
            handle_docx_tag(
                &mut state,
                &tag_name,
                &tag_content,
                is_closing,
                &chars,
                &mut i,
            );
        } else {
            i += 1;
        }
    }

    if state.result.trim().is_empty() {
        Ok("[Could not extract structured text from DOCX]".to_string())
    } else {
        Ok(state.result)
    }
}

/// Extract PPTX to Markdown with slide numbers and structure.
pub(crate) fn extract_pptx_markdown(
    archive: &mut zip::ZipArchive<fs::File>,
) -> Result<String, String> {
    let limits = archive_limits();
    if archive.len() > limits.max_archive_entry_count {
        return Err(format!(
            "PPTX archive has {} entries, exceeding limit {}",
            archive.len(),
            limits.max_archive_entry_count
        ));
    }
    let mut slide_names: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            archive
                .by_index_raw(i)
                .ok()
                .and_then(|f| f.name().ok().map(|n| n.into_owned()))
        })
        .filter(|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"))
        .collect();

    // Sort by slide number
    slide_names.sort_by(|a, b| {
        let num_a = a
            .trim_start_matches("ppt/slides/slide")
            .trim_end_matches(".xml")
            .parse::<u32>()
            .unwrap_or(0);
        let num_b = b
            .trim_start_matches("ppt/slides/slide")
            .trim_end_matches(".xml")
            .parse::<u32>()
            .unwrap_or(0);
        num_a.cmp(&num_b)
    });

    let mut result = String::new();
    let mut total_read = 0u64;

    for (idx, slide_name) in slide_names.iter().enumerate() {
        let xml = match read_zip_file_with_budget(
            archive,
            slide_name,
            limits.max_archive_text_entry_bytes,
            &mut total_read,
            limits.max_archive_uncompressed_bytes,
        )? {
            Some(x) => x,
            None => continue,
        };

        result.push_str(&format!("## Slide {}\n\n", idx + 1));

        // Extract text from <a:t>...</a:t> tags, group by <a:p>...</a:p> paragraphs
        // Use string split approach to avoid byte/char index mismatch with CJK characters
        let mut paragraphs: Vec<String> = Vec::new();

        for para_part in xml.split("<a:p") {
            let mut para_text = String::new();
            for t_part in para_part.split("<a:t") {
                if let Some(close_pos) = t_part.find("</a:t>") {
                    if let Some(gt_pos) = t_part.find('>') {
                        if gt_pos < close_pos {
                            let text = &t_part[gt_pos + 1..close_pos];
                            para_text.push_str(&decode_xml_entities(text));
                        }
                    }
                }
            }
            let trimmed = para_text.trim().to_string();
            if !trimmed.is_empty() {
                paragraphs.push(trimmed);
            }
        }

        // First paragraph is usually the slide title
        if let Some(title) = paragraphs.first() {
            result.push_str(&format!("**{}**\n\n", title));
            for para in paragraphs.iter().skip(1) {
                result.push_str(&format!("- {}\n", para));
            }
        }
        result.push('\n');
    }

    if result.trim().is_empty() {
        Ok("[Could not extract text from PPTX]".to_string())
    } else {
        Ok(result)
    }
}

/// Extract OpenDocument format text (basic).
pub(crate) fn extract_odf_text(archive: &mut zip::ZipArchive<fs::File>) -> Result<String, String> {
    let limits = archive_limits();
    if archive.len() > limits.max_archive_entry_count {
        return Err(format!(
            "ODF archive has {} entries, exceeding limit {}",
            archive.len(),
            limits.max_archive_entry_count
        ));
    }
    let mut total_read = 0u64;
    let xml = read_zip_file_with_budget(
        archive,
        "content.xml",
        limits.max_archive_text_entry_bytes,
        &mut total_read,
        limits.max_archive_uncompressed_bytes,
    )?
    .ok_or_else(|| "No content.xml found".to_string())?;

    let mut result = String::new();
    let mut in_tag = false;

    for ch in xml.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                result.push(' ');
            }
            _ if !in_tag => result.push(ch),
            _ => {}
        }
    }

    let cleaned = decode_xml_entities(&result);
    let lines: Vec<&str> = cleaned
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();

    if lines.is_empty() {
        Ok("[Could not extract text from this file]".to_string())
    } else {
        Ok(lines.join("\n\n"))
    }
}

// ── HTML extraction ─────────────────────────────────────────────────────
//
// `.html` / `.htm` files get a dedicated extraction path: read the file,
// drop every complete `<script>…</script>` / `<style>…</style>` block so
// embedded code and CSS never leak into the plain text, then reuse the
// XHTML stripper (`extract_xhtml_text`) to remove markup while preserving
// block-level line breaks, and finally decode HTML/XML entities. The OPF/
// package concept does not apply to standalone HTML documents.

/// Extract the plain-text body of a standalone HTML/HTML file. Script and
/// style blocks are removed first; remaining tags are stripped with
/// block-level break preservation (reusing the XHTML path), then common
/// HTML/XML entities are decoded.
pub(crate) fn extract_html_file(path: &str) -> Result<String, String> {
    let content =
        fs::read_to_string(path).map_err(|e| format!("Failed to read HTML file '{path}': {e}"))?;
    let stripped = strip_html_script_style(&content);
    Ok(decode_html_entities(&extract_xhtml_text(&stripped)))
}

/// Remove every complete `<script …>…</script>` and `<style …>…</style>`
/// block (opening and closing tags matched case-insensitively; the closing
/// tag may carry trailing whitespace before `>`) from an HTML document, so
/// the tag content never surfaces in the extracted text. Malformed input
/// degrades gracefully to the nearest well-formed boundary.
pub(crate) fn strip_html_script_style(html: &str) -> String {
    fn strip_tag_blocks(html: &str, tag: &str) -> String {
        let mut out = String::with_capacity(html.len());
        // 使用 to_ascii_lowercase() 保证字节长度与 UTF-8 切片偏移与原串严格 1:1 对齐，
        // 避免如 'İ' (U+0130, 2B -> "i\u{0307}", 3B) 等字符触发字节越界/非边界 panic。
        let lower = html.to_ascii_lowercase();
        let open = format!("<{tag}");
        let close = format!("</{tag}");
        let mut pos = 0usize;
        loop {
            let Some(rel) = lower[pos..].find(&open) else {
                out.push_str(&html[pos..]);
                break;
            };
            let open_start = pos + rel;
            out.push_str(&html[pos..open_start]);
            let Some(gt_rel) = lower[open_start..].find('>') else {
                out.push_str(&html[open_start..]);
                break;
            };
            let gt = open_start + gt_rel;
            // Drop everything after the opening tag up to and including the
            // closing tag. If there is no closing tag, bail out keeping the rest.
            let content = gt + 1;
            let Some(c_rel) = lower[content..].find(&close) else {
                out.push_str(&html[open_start..]);
                break;
            };
            let close_start = content + c_rel;
            let Some(g) = lower[close_start..].find('>') else {
                break;
            };
            pos = close_start + g + 1;
        }
        out
    }
    strip_tag_blocks(&strip_tag_blocks(html, "script"), "style")
}

/// Parse `META-INF/container.xml` for the OPF path (attribute `full-path` on
/// the first `<rootfile>` element). Returns the raw, OPF-relative path.
pub(crate) fn epub_find_opf_path(container_xml: &str) -> Option<String> {
    let mut found: Option<String> = None;
    each_xml_tag(container_xml, "rootfile", |tag| {
        if found.is_none() {
            if let Some(p) = xml_attr_value(tag, "full-path") {
                found = Some(p);
            }
        }
    });
    found
}

/// Map the OPF `<spine>` `<itemref idref>` sequence to content-document
/// paths (via the `<manifest>` id→href map), preserving reading order.
/// Returns `(idref, href)` pairs, empty if the OPF has no usable spine.
pub(crate) fn epub_spine_order(opf_xml: &str) -> Vec<(String, String)> {
    let mut manifest: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    each_xml_tag(opf_xml, "item", |tag| {
        if let (Some(id), Some(href)) = (xml_attr_value(tag, "id"), xml_attr_value(tag, "href")) {
            manifest.insert(id, href);
        }
    });

    let mut order: Vec<(String, String)> = Vec::new();
    each_xml_tag(opf_xml, "itemref", |tag| {
        if let Some(idref) = xml_attr_value(tag, "idref") {
            if let Some(href) = manifest.get(&idref) {
                order.push((idref, href.clone()));
            }
        }
    });
    order
}

/// Fallback for OPF-less/spine-less EPUBs: every `.xhtml`/`.html` entry
/// (outside META-INF), sorted by name for a deterministic reading order.
pub(crate) fn epub_sorted_content_paths(archive: &mut zip::ZipArchive<fs::File>) -> Vec<String> {
    let mut names: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            archive
                .by_index(i)
                .ok()
                .and_then(|f| f.name().ok().map(|n| n.into_owned()))
        })
        .filter(|n| {
            let lower = n.to_lowercase();
            !n.starts_with("META-INF/") && (lower.ends_with(".xhtml") || lower.ends_with(".html"))
        })
        .collect();
    names.sort();
    names
}

/// Resolve an OPF-relative `href` (which may contain `./` or `../`) against
/// the OPF's directory to an absolute in-archive path.
pub(crate) fn resolve_opf_relative(opf_path: &str, href: &str) -> String {
    let mut base: Vec<&str> = opf_path.split('/').collect();
    base.pop(); // drop the OPF filename, keep its directory
    let mut joined = base.join("/");
    if !base.is_empty() {
        joined.push('/');
    }
    joined.push_str(href);
    normalize_archive_path(&joined)
}

/// Resolve `.`, `..` and empty segments out of an in-archive path. Safe to
/// call on Windows/POSIX because archive names always use `/`.
pub(crate) fn normalize_archive_path(path: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    out.join("/")
}

/// Extract plain text from an XHTML body: strip all tags while converting
/// block-level breaks into newlines, then decode HTML/XML entities. Raw
/// markup (scripts/styles) is dropped along with the tags.
pub(crate) fn extract_xhtml_text(xhtml: &str) -> String {
    let bytes = xhtml.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut text_buf: Vec<u8> = Vec::new();
    let mut pending_newline = false;

    let mut i = 0;
    while i < len {
        if bytes[i] == b'<' {
            // Flush accumulated text before the tag.
            if !text_buf.is_empty() {
                if pending_newline {
                    while out.ends_with('\n') {
                        out.pop();
                    }
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    pending_newline = false;
                }
                out.push_str(&String::from_utf8_lossy(&text_buf));
                text_buf.clear();
            }

            // Parse tag name + skip attributes to the closing '>'.
            let is_closing = i + 1 < len && bytes[i + 1] == b'/';
            let mut j = i + 1;
            if is_closing {
                j += 1;
            }
            let mut name = String::new();
            while j < len && bytes[j].is_ascii_alphanumeric() {
                name.push(bytes[j] as char);
                j += 1;
            }
            let mut k = j;
            while k < len && bytes[k] != b'>' {
                k += 1;
            }
            if is_block_tag_break(is_closing, &name.to_lowercase()) {
                pending_newline = true;
            }
            i = if k < len { k + 1 } else { len };
        } else {
            text_buf.push(bytes[i]);
            i += 1;
        }
    }

    // Flush any trailing text / blank line.
    if pending_newline {
        while out.ends_with('\n') {
            out.pop();
        }
        if !out.is_empty() {
            out.push('\n');
        }
    }
    if !text_buf.is_empty() {
        out.push_str(&String::from_utf8_lossy(&text_buf));
    }
    out
}

/// Whether a tag implies a paragraph break in plain-text output. Open `<br>`
/// and the *close* tags of common block elements map to a newline so a
/// stripped document reads as discrete lines.
pub(crate) fn is_block_tag_break(open: bool, name: &str) -> bool {
    matches!(
        (open, name),
        (true, "br")
            | (false, "p")
            | (false, "div")
            | (false, "li")
            | (false, "ul")
            | (false, "ol")
            | (false, "h1")
            | (false, "h2")
            | (false, "h3")
            | (false, "h4")
            | (false, "h5")
            | (false, "h6")
            | (false, "tr")
            | (false, "table")
            | (false, "section")
            | (false, "blockquote")
    )
}

/// Iterate over every `<element_name …>` occurrence of the given tag in an
/// XML/HTML fragment, invoking `visit` with the tag content (everything
/// between `<` and `>`). Element names are matched case-insensitively;
/// attribute values are taken from the original (un-lowercased) bytes.
pub(crate) fn each_xml_tag(xml: &str, element_name: &str, mut visit: impl FnMut(&str)) {
    let mut pos = 0usize;
    while let Some(lt_rel) = xml[pos..].find('<') {
        let lt = pos + lt_rel;
        let rest = &xml[lt + 1..];

        // Element name = ASCII alphanumerics right after '<' (skip '/').
        let mut name_start = 0usize;
        if rest.as_bytes().first() == Some(&b'/') {
            name_start = 1;
        }
        let mut j = name_start;
        let bytes = rest.as_bytes();
        while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
            j += 1;
        }
        let name = rest[name_start..j].to_lowercase();

        // Consume the whole element (`>` included) so nested tags on the
        // same line don't confuse cursor advances.
        let gt_pos = rest.find('>').map(|g| g + 1).unwrap_or(rest.len());
        if name == element_name && j > name_start {
            // Inner content is everything between the name and '>'.
            let inner_end = rest.find('>').unwrap_or(rest.len());
            visit(&rest[..inner_end]);
        }
        pos = lt + 1 + gt_pos;
    }
}

/// Read the value of a well-formed `name="v"` / `name='v'` attribute out of
/// a tag fragment (just the tag's inner text, e.g. `item id="c1" href="…"`).
pub(crate) fn xml_attr_value(fragment: &str, name: &str) -> Option<String> {
    let idx = fragment.find(name)?;
    let rest = fragment[idx + name.len()..].trim_start();
    if !rest.starts_with('=') {
        return None;
    }
    let rest = rest[1..].trim_start();
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let body = &rest[quote.len_utf8()..];
    let end = body.find(quote)?;
    Some(body[..end].to_string())
}

/// Decode the common HTML/XML entities found in XHTML text (the five XML
/// built-ins plus a handful of useful numerics and `&nbsp;`).
pub(crate) fn decode_html_entities(text: &str) -> String {
    let mut s = decode_xml_entities(text);
    s = s.replace("&nbsp;", " ");
    s = s.replace("&#160;", " ");
    s = s.replace("&#39;", "'");
    s = s.replace("&#34;", "\"");
    s = s.replace("&#38;", "&");
    s = s.replace("&#60;", "<");
    s = s.replace("&#62;", ">");
    s = s.replace("&copy;", "©");
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "fs-archive-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_tmp_html(label: &str, content: &str) -> String {
        let dir = make_temp_dir(label);
        let p = dir.join("page.html");
        std::fs::write(&p, content).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn epub_opf_relative_resolution_with_parent_traversal() {
        assert_eq!(
            resolve_opf_relative("OEBPS/content.opf", "Text/ch1.xhtml"),
            "OEBPS/Text/ch1.xhtml"
        );
        assert_eq!(
            resolve_opf_relative("OPS/package.opf", "../OEBPS/ch.xhtml"),
            "OEBPS/ch.xhtml"
        );
    }

    #[test]
    fn html_extracts_body_strips_script_style_and_decodes_entities() {
        let html = r#"<html><head><title>T</title>
<style>body { color: red; }</style>
<script>var secret = "NSA";</script>
</head>
<body>
<h1>Chapter One</h1>
<p>Hello &amp; <b>world</b></p>
<p data-x='1'>Second &nbsp;para</p>
<script>alert('x')</script>
<p>Tail &lt;3 &copy;</p>
</body></html>"#;
        let path = write_tmp_html("script-style", html);
        let out = extract_html_file(&path).unwrap();
        let _ = fs::remove_file(&path);

        // Body text extracted, block-level breaks preserved.
        assert!(out.contains("Chapter One"), "{out}");
        assert!(out.contains("Second  para"), "{out}");
        // Entities decoded.
        assert!(out.contains("Hello & world"), "{out}");
        assert!(out.contains("Tail <3"), "{out}");
        assert!(out.contains("©"), "{out}");
        // Script/style content must NOT appear.
        assert!(!out.contains("secret"), "{out}");
        assert!(!out.contains("alert"), "{out}");
        assert!(!out.contains("color: red"), "{out}");
    }

    #[test]
    fn html_empty_and_garbage_do_not_panic() {
        // Empty file -> okay, empty output.
        let dir = make_temp_dir("html-empty");
        let p = dir.join("empty.html");
        std::fs::write(&p, "").unwrap();
        let p_str = p.to_string_lossy().into_owned();
        let out = extract_html_file(&p_str).unwrap();
        assert_eq!(out, "");
        // Truncated / unbalanced tags must not panic; degrade gracefully.
        let p2 = dir.join("bad.html");
        std::fs::write(&p2, "<p>unclosed <script>oops</script><style>css").unwrap();
        let p2_str = p2.to_string_lossy().into_owned();
        let out2 = extract_html_file(&p2_str).unwrap();
        assert!(out2.contains("unclosed"), "{out2}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_missing_file_is_an_error() {
        let dir = make_temp_dir("html-missing");
        let p = dir.join("missing.html").to_string_lossy().into_owned();
        let err = extract_html_file(&p).unwrap_err();
        let _ = fs::remove_dir_all(&dir);
        assert!(err.contains("Failed to read"), "{err}");
    }

    #[test]
    fn strip_html_script_style_handles_turkish_dotted_i_without_panic() {
        // 'İ' (U+0130) 在 to_lowercase() 下从 2 字节膨胀为 3 字节；to_ascii_lowercase() 保持偏移一致不 panic。
        let html = "\u{0130}stanbul<SCRIPT>var evil = 1;</SCRIPT><p>\u{0130}kinci</p><STYLE>p{}</STYLE><script>unclosed</script";
        let stripped = strip_html_script_style(html);
        assert!(stripped.contains("\u{0130}stanbul"), "{stripped}");
        assert!(stripped.contains("\u{0130}kinci"), "{stripped}");
        assert!(!stripped.contains("evil"), "{stripped}");
        assert!(!stripped.contains("p{}"), "{stripped}");
    }

    #[test]
    fn read_zip_file_with_budget_enforces_streaming_limit() {
        use std::io::Write;
        let dir = make_temp_dir("zip-budget");
        let zp = dir.join("sample.zip");
        {
            let f = fs::File::create(&zp).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("a.txt", opts).unwrap();
            w.write_all(&[b'x'; 64]).unwrap();
            w.finish().unwrap();
        }
        let mut archive = zip::ZipArchive::new(fs::File::open(&zp).unwrap()).unwrap();
        let mut total = 0u64;
        let err = read_zip_file_with_budget(&mut archive, "a.txt", 32, &mut total, 128)
            .expect_err("超过单条目预算必须拒绝");
        assert!(err.contains("exceeds extraction budget"), "{err}");
        let mut total_ok = 0u64;
        let ok = read_zip_file_with_budget(&mut archive, "a.txt", 64, &mut total_ok, 64)
            .expect("边界内应成功")
            .expect("条目存在");
        assert_eq!(ok.len(), 64);
        assert_eq!(total_ok, 64);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn def_w2_074_archive_limits_json_matches_rust_constants() {
        let parsed: ArchiveLimits =
            serde_json::from_str(ARCHIVE_LIMITS_JSON).expect("archive-limits.json must parse");
        assert_eq!(parsed, FALLBACK_ARCHIVE_LIMITS);
        assert_eq!(*archive_limits(), parsed);
        assert_eq!(parsed.max_base64_file_bytes, 128 * 1024 * 1024);
        assert_eq!(parsed.max_archive_input_bytes, 128 * 1024 * 1024);
        assert_eq!(
            parsed.max_archive_uncompressed_bytes,
            MAX_ZIP_TOTAL_TEXT_BYTES
        );
        assert_eq!(
            parsed.max_archive_text_entry_bytes,
            MAX_ZIP_TEXT_ENTRY_BYTES
        );
        assert_eq!(parsed.max_archive_entry_count, MAX_ARCHIVE_TEXT_ENTRIES);
    }
}

#[cfg(test)]
#[path = "fs_archive_tests.rs"]
mod fs_archive_coverage_tests;

#[cfg(test)]
#[path = "fs_archive_w3c7_tests.rs"]
mod w3c7_tests;
