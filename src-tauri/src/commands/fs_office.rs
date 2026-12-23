// SPDX-License-Identifier: GPL-3.0-only

//! Office / legacy-doc / EPUB 纯文本提取层——M14-1 自 `fs.rs` 增量剥离（S4 单轮收敛，file_sync_watch.rs 模式）。
//!
//! 收容：[`extract_office_text`]（OOXML 路由：xlsx/xls/ods→[`extract_spreadsheet`]、
//! docx→[`extract_docx_with_library`]、pptx→ZIP 解析、odt/odp→ODF 解析）、
//! 旧版 doc（[`extract_legacy_doc_text`]/[`read_legacy_doc_payload`]/
//! [`extract_legacy_doc_text_from_bytes`]/[`clean_legacy_doc_text`]/
//! [`legacy_doc_text_score`]）与 EPUB 全文（[`extract_epub_text`]，zip-bomb 防御
//! [`EXTRACT_MAX_ENTRIES`]/[`EXTRACT_MAX_TOTAL_SIZE`]）——全确定性、零 Tauri 入口。
//! ZIP/XML/HTML 底层助手仍在 `fs_archive`（双生零重复，只复用）；
//! `fs.rs` 经 `pub(crate) use` 回引，外部 import 面零变化。

use std::fs;
use std::io::{Read as IoRead, Seek as IoSeek};

use calamine::{open_workbook_auto, Data, Reader};

use super::fs_archive::{
    archive_limits, decode_html_entities, decode_xhtml_or_xml_bytes, epub_find_opf_path,
    epub_sorted_content_paths, epub_spine_order, extract_docx_markdown, extract_odf_text,
    extract_pptx_markdown, extract_xhtml_text, read_zip_bytes_with_budget, resolve_opf_relative,
};
use crate::err_ctx::{DynReadSeek, OptionCtxExt, ResultCtxExt};

/// Office / EPUB / legacy-doc 源文件体积硬上限（128 MiB），与 `archive-limits.json` 对齐。
#[cfg(test)]
pub(crate) const MAX_OFFICE_FILE_BYTES: u64 = 128 * 1024 * 1024;

/// EPUB / Office ZIP extraction safety limits (zip-bomb defense, unified with `archive-limits.json`).
///  - `EXTRACT_MAX_ENTRIES`: hard cap on the number of archive entries (4096).
///  - `EXTRACT_MAX_TOTAL_SIZE`: hard cap on the *sum of uncompressed* entry
///    sizes (256 MiB, aligned across `fs_office.rs`, `fs_archive.rs`, and `chapter-import.ts`).
#[cfg(test)]
pub(crate) const EXTRACT_MAX_ENTRIES: usize = 4096;
#[cfg(test)]
pub(crate) const EXTRACT_MAX_TOTAL_SIZE: u64 = 256 * 1024 * 1024;

fn check_office_file_size_limit(path: &str, label: &str) -> Result<u64, String> {
    let max_input = archive_limits().max_archive_input_bytes;
    let meta = fs::metadata(path).ctx_fmt(format_args!("Failed to inspect {label} '{path}'"))?;
    if meta.len() > max_input {
        return Err(format!(
            "{label} '{path}' rejected: file size {} bytes exceeds limit {max_input}",
            meta.len()
        ));
    }
    Ok(meta.len())
}

fn validate_zip_archive_limits(
    archive: &mut zip::ZipArchive<DynReadSeek<'_>>,
    path: &str,
    label: &str,
) -> Result<(), String> {
    validate_zip_archive_limits_with_cap(
        archive,
        path,
        label,
        archive_limits().max_archive_uncompressed_bytes,
    )
}

fn validate_zip_archive_limits_with_cap(
    archive: &mut zip::ZipArchive<DynReadSeek<'_>>,
    path: &str,
    label: &str,
    max_total_size: u64,
) -> Result<(), String> {
    let max_entries = archive_limits().max_archive_entry_count;
    let entry_count = archive.len();
    if entry_count > max_entries {
        return Err(format!(
            "{label} '{path}' rejected: {entry_count} entries exceeds limit {max_entries}"
        ));
    }
    // 1) 快速预检：校验 header 声明的未压缩字节总和
    let mut total_uncompressed: u64 = 0;
    for i in 0..entry_count {
        let entry = archive
            .by_index_raw(i)
            .ctx_fmt(format_args!("Failed to inspect {label} entry #{i}"))?;
        total_uncompressed = total_uncompressed.saturating_add(entry.size());
    }
    if total_uncompressed > max_total_size {
        return Err(format!(
            "{label} '{path}' rejected: uncompressed size {total_uncompressed} bytes exceeds {max_total_size}"
        ));
    }
    // 2) 流式实测：逐条目实际解压到 std::io::sink()，O(1) 内存拦截伪造 header size=0 的 ZIP 炸弹
    let mut actual_total: u64 = 0;
    for i in 0..entry_count {
        let entry = archive
            .by_index(i)
            .ctx_fmt(format_args!("Failed to decompress {label} entry #{i}"))?;
        if entry.is_dir() {
            continue;
        }
        let remaining = max_total_size.saturating_sub(actual_total);
        let mut limited = entry.take(remaining.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut std::io::sink())
            .ctx_fmt(format_args!("Failed to stream {label} entry #{i}"))?;
        actual_total = actual_total.saturating_add(copied);
        if actual_total > max_total_size {
            return Err(format!(
                "{label} '{path}' rejected: actual uncompressed size exceeds limit {max_total_size}"
            ));
        }
    }
    Ok(())
}

fn is_safe_zip_entry_name(name: &str) -> bool {
    if name.is_empty() || name.contains('\0') {
        return false;
    }
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/') {
        return false;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !normalized.split('/').any(|seg| seg == "..")
}

/// 轻量 ZIP 头部预检：仅校验条目数、条目路径合法性与 header 声明总解压字节上限，
/// 不预先把内嵌多媒体全包解压到 `sink()`；用于自研 `ZipArchive` 提取路径（`.pptx`/`.odt`/`.odp`/`.epub`），
/// 实际解压体积由单遍 `read_zip_file_with_budget` 的共享 `total_unpacked` 硬上限兜底防护。
fn validate_zip_archive_headers_only(
    archive: &mut zip::ZipArchive<DynReadSeek<'_>>,
    path: &str,
    label: &str,
) -> Result<(), String> {
    let limits = archive_limits();
    let max_entries = limits.max_archive_entry_count;
    let max_total_size = limits.max_archive_uncompressed_bytes;
    let entry_count = archive.len();
    if entry_count > max_entries {
        return Err(format!(
            "{label} '{path}' rejected: {entry_count} entries exceeds limit {max_entries}"
        ));
    }
    let mut total_uncompressed: u64 = 0;
    for i in 0..entry_count {
        let entry = archive
            .by_index_raw(i)
            .ctx_fmt(format_args!("Failed to inspect {label} entry #{i}"))?;
        let name = entry.name().ctx_fmt(format_args!(
            "{label} '{path}' rejected: invalid entry #{i} name"
        ))?;
        if !is_safe_zip_entry_name(name.as_ref()) {
            return Err(format!(
                "{label} '{path}' rejected: unsafe entry path '{name}'"
            ));
        }
        total_uncompressed = total_uncompressed.saturating_add(entry.size());
    }
    if total_uncompressed > max_total_size {
        return Err(format!(
            "{label} '{path}' rejected: uncompressed size {total_uncompressed} bytes exceeds {max_total_size}"
        ));
    }
    Ok(())
}

fn validate_zip_file_at_path(path: &str, label: &str) -> Result<(), String> {
    let mut file = fs::File::open(path).ctx_fmt(format_args!("Failed to open {label} '{path}'"))?;
    let mut archive = zip::ZipArchive::new(DynReadSeek(&mut file))
        .ctx_fmt(format_args!("Failed to read {label} (ZIP) '{path}'"))?;
    validate_zip_archive_limits(&mut archive, path, label)
}

/// Extract text from Office Open XML formats, converting to Markdown.
pub(crate) fn extract_office_text(path: &str, ext: &str) -> Result<String, String> {
    check_office_file_size_limit(path, "Office document")?;

    // Spreadsheets: use calamine (supports xlsx, xls, ods)
    if matches!(ext, "xlsx" | "xls" | "ods") {
        if matches!(ext, "xlsx" | "ods") {
            validate_zip_file_at_path(path, "Spreadsheet")?;
        }
        return extract_spreadsheet(path);
    }

    // DOCX: pure-Rust ZIP + OOXML Markdown extraction
    if ext == "docx" {
        validate_zip_file_at_path(path, "DOCX")?;
        return extract_docx_with_library(path);
    }

    // PPTX and ODF: use ZIP-based parsing
    let mut file = fs::File::open(path).ctx_quoted("Failed to open", path)?;
    {
        let mut check_archive = zip::ZipArchive::new(DynReadSeek(&mut file))
            .ctx_quoted("Failed to read ZIP archive", path)?;
        validate_zip_archive_headers_only(&mut check_archive, path, "Office archive")?;
    }
    file.seek(std::io::SeekFrom::Start(0))
        .ctx_quoted("Failed to rewind ZIP archive", path)?;
    let mut archive = zip::ZipArchive::new(file).ctx_quoted("Failed to read ZIP archive", path)?;

    match ext {
        "pptx" => extract_pptx_markdown(&mut archive),
        "odt" | "odp" => extract_odf_text(&mut archive),
        _ => Ok("[Unsupported format]".to_string()),
    }
}

pub(crate) fn extract_legacy_doc_text(path: &str) -> Result<String, String> {
    check_office_file_size_limit(path, "Legacy .doc")?;
    let bytes = read_legacy_doc_payload(path)?;
    extract_legacy_doc_text_from_bytes(&bytes).ctx_quoted("旧版 .doc 文本提取失败", path)
}

pub(crate) fn read_legacy_doc_payload(path: &str) -> Result<Vec<u8>, String> {
    check_office_file_size_limit(path, "Legacy .doc")?;
    read_legacy_doc_payload_with_limit(path, archive_limits().max_archive_input_bytes)
}

fn read_legacy_doc_payload_with_limit(path: &str, max_input: u64) -> Result<Vec<u8>, String> {
    let mut payload = Vec::new();

    if let Ok(mut compound) = cfb::open(path) {
        for stream_name in ["WordDocument", "0Table", "1Table"] {
            if let Ok(stream) = compound.open_stream(stream_name) {
                let remaining = max_input.saturating_sub(payload.len() as u64);
                let mut bytes = Vec::new();
                stream
                    .take(remaining.saturating_add(1))
                    .read_to_end(&mut bytes)
                    .ctx_quoted("Failed to read .doc stream", stream_name)?;
                if (bytes.len() as u64) > remaining {
                    return Err(format!(
                        "Legacy .doc '{}' rejected: stream payload exceeds limit {max_input}",
                        path
                    ));
                }
                payload.extend_from_slice(&bytes);
                payload.push(b'\n');
            }
        }
        if !payload.is_empty() {
            return Ok(payload);
        }
    }

    fs::read(path).ctx_quoted("Failed to read legacy .doc", path)
}

pub(crate) fn extract_legacy_doc_text_from_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("文件内容为空".to_string());
    }

    let utf16_le_units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect();
    let utf16_be_units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_be_bytes)
        .collect();
    let (gbk_text, _, _) = encoding_rs::GBK.decode(bytes);
    let utf8_text = String::from_utf8_lossy(bytes);

    let candidates = [
        String::from_utf16_lossy(&utf16_le_units),
        String::from_utf16_lossy(&utf16_be_units),
        gbk_text.into_owned(),
        utf8_text.into_owned(),
    ];

    let mut best = String::new();
    let mut best_score = 0usize;

    for candidate in candidates {
        let cleaned = clean_legacy_doc_text(&candidate);
        let score = legacy_doc_text_score(&cleaned);
        if score > best_score {
            best_score = score;
            best = cleaned;
        }
    }

    if best_score == 0 || best.trim().is_empty() {
        return Err("无法从旧版 .doc 中提取可读文本".to_string());
    }

    Ok(best)
}

pub(crate) fn clean_legacy_doc_text(input: &str) -> String {
    let mut normalized = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch == '\r' {
            normalized.push('\n');
        } else if ch == '\n' || ch == '\t' {
            normalized.push(ch);
        } else if ch.is_control() || ch == '\0' {
            normalized.push(' ');
        } else {
            normalized.push(ch);
        }
    }

    let lines: Vec<String> = normalized
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();

    lines.join("\n")
}

pub(crate) fn legacy_doc_text_score(input: &str) -> usize {
    let total = input.chars().count();
    if total == 0 {
        return 0;
    }

    let readable = input
        .chars()
        .filter(|ch| {
            matches!(ch, '\n' | '\t')
                || ch.is_ascii_alphanumeric()
                || ('\u{4e00}'..='\u{9fff}').contains(ch)
                || "，。！？；：、“”‘’（）《》【】—…,.!?;:-_()[] ".contains(*ch)
        })
        .count();
    let replacement_penalty = input.chars().filter(|ch| *ch == '\u{fffd}').count() * 100;
    let keyword_bonus = ["第", "章", "主角", "正文", "目录", "卷"]
        .iter()
        .filter(|keyword| input.contains(**keyword))
        .count()
        * 50;
    let ratio_score = (readable * 1000) / total;
    ratio_score
        .saturating_add(readable * 4)
        .saturating_add(keyword_bonus)
        .saturating_sub(replacement_penalty)
}

/// Extract DOCX to Markdown via pure-Rust ZIP + streaming OOXML parsing.
pub(crate) fn extract_docx_with_library(path: &str) -> Result<String, String> {
    let file = fs::File::open(path).ctx_quoted("Failed to read DOCX", path)?;
    let mut archive = zip::ZipArchive::new(file).ctx_quoted("Failed to parse DOCX", path)?;
    extract_docx_markdown(&mut archive)
}

fn worksheet_range_to_rows(range: &calamine::Range<Data>) -> Vec<Vec<String>> {
    if range.is_empty() {
        return Vec::new();
    }
    range
        .rows()
        .map(|row| {
            row.iter()
                .map(|cell| match cell {
                    Data::Empty => String::new(),
                    Data::String(s) => s.clone(),
                    Data::Float(f) => {
                        if *f == (*f as i64) as f64 {
                            format!("{}", *f as i64)
                        } else {
                            format!("{:.2}", f)
                        }
                    }
                    Data::Int(i) => i.to_string(),
                    Data::Bool(b) => b.to_string(),
                    Data::DateTime(dt) => format!("{}", dt),
                    Data::DateTimeIso(s) => s.clone(),
                    Data::DurationIso(s) => s.clone(),
                    Data::Error(e) => format!("ERR:{:?}", e),
                })
                .collect()
        })
        .collect()
}

/// Pure spreadsheet renderer that surfaces worksheet parse errors instead of silently skipping them:
/// - Logs `log::warn!` and records every failing sheet;
/// - Returns `Err(...)` if all sheets fail (or zero data was extracted while at least one sheet failed);
/// - Appends an explicit warning footer when some sheets succeeded and others failed.
type SheetReader<'a> = &'a mut dyn FnMut(&str) -> Result<Vec<Vec<String>>, String>;

fn render_spreadsheet_sheets(
    path: &str,
    sheet_names: &[String],
    read_sheet: SheetReader<'_>,
) -> Result<String, String> {
    let mut result = String::new();
    let mut failed_sheets: Vec<String> = Vec::new();

    for sheet_name in sheet_names {
        let rows = match read_sheet(sheet_name) {
            Ok(rows) => rows,
            Err(err) => {
                log::warn!(
                    "[fs_office] failed to parse worksheet '{}' in '{}': {}",
                    sheet_name,
                    path,
                    err
                );
                failed_sheets.push(format!("{sheet_name}: {err}"));
                continue;
            }
        };

        let max_cols = rows.iter().map(Vec::len).max().unwrap_or(0);
        if rows.is_empty() || max_cols == 0 {
            continue;
        }

        if sheet_names.len() > 1 {
            result.push_str(&format!("## {}\n\n", sheet_name));
        }

        for (i, row) in rows.iter().enumerate() {
            let mut padded = row.clone();
            padded.resize(max_cols, String::new());
            // Escape pipe characters in cell values
            let mut escaped = Vec::with_capacity(padded.len());
            for cell in &padded {
                escaped.push(cell.replace('|', "\\|"));
            }
            result.push_str("| ");
            result.push_str(&escaped.join(" | "));
            result.push_str(" |\n");

            if i == 0 {
                result.push('|');
                for _ in 0..max_cols {
                    result.push_str(" --- |");
                }
                result.push('\n');
            }
        }
        result.push('\n');
    }

    if result.trim().is_empty() {
        if !failed_sheets.is_empty() {
            return Err(format!(
                "Failed to extract data from spreadsheet '{}': {} worksheet(s) failed to parse ({})",
                path,
                failed_sheets.len(),
                failed_sheets.join("; ")
            ));
        }
        return Ok("[Could not extract data from spreadsheet]".to_string());
    }

    if !failed_sheets.is_empty() {
        result.push_str(&format!(
            "[Warning: skipped {} corrupted/unreadable worksheet(s): {}]\n",
            failed_sheets.len(),
            failed_sheets.join("; ")
        ));
    }
    Ok(result)
}

/// Extract spreadsheet to Markdown using calamine (supports xlsx, xls, ods).
pub(crate) fn extract_spreadsheet(path: &str) -> Result<String, String> {
    let mut workbook = open_workbook_auto(path).ctx_quoted("Failed to open spreadsheet", path)?;
    let sheet_names = workbook.sheet_names().to_vec();
    render_spreadsheet_sheets(path, &sheet_names, &mut |sheet_name| {
        workbook
            .worksheet_range(sheet_name)
            .map(|range| worksheet_range_to_rows(&range))
            .ctx_str()
    })
}

// HTML extraction helpers (`extract_html_file` / `strip_html_script_style`)
// now live in `fs_archive.rs` (re-exported above for path compatibility).

// ── EPUB extraction ──────────────────────────────────────────────────────
//
// EPUB files are ZIP archives. We locate the content OPF via
// `META-INF/container.xml`, read the `<spine>` (ordered list of content
// documents) through the `<manifest>` id→href map, then strip tags from
// each XHTML document in spine order, preserving paragraph breaks and
// decoding basic HTML/XML entities. If the package structure is absent or
// malformed we fall back to reading every `.xhtml`/`.html` entry sorted by
// name. Zip-bomb safety is enforced up front (entry count + sum of
// uncompressed sizes) before any decompression is allowed.

/// Extract the full plain-text body of an EPUB.
pub(crate) fn extract_epub_text(path: &str) -> Result<String, String> {
    check_office_file_size_limit(path, "EPUB")?;
    let mut file = fs::File::open(path).ctx_fmt(format_args!("Failed to open EPUB '{path}'"))?;
    {
        let mut check_archive = zip::ZipArchive::new(DynReadSeek(&mut file))
            .ctx_fmt(format_args!("Failed to read EPUB (ZIP) '{path}'"))?;
        // Zip-bomb header & path defense BEFORE touching any entry body;
        // actual decompressed byte limit is enforced in a single pass by `read_zip_file_with_budget`.
        validate_zip_archive_headers_only(&mut check_archive, path, "EPUB")?;
    }
    file.seek(std::io::SeekFrom::Start(0))
        .ctx_fmt(format_args!("Failed to rewind EPUB '{path}'"))?;
    let mut archive =
        zip::ZipArchive::new(file).ctx_fmt(format_args!("Failed to read EPUB (ZIP) '{path}'"))?;

    // 共享实际流式解压总字节预算，防止恶意 ZIP 伪造 header uncompressed size 绕过。
    let limits = archive_limits();
    let mut total_unpacked: u64 = 0;

    // Locate the OPF via META-INF/container.xml.
    let container_xml = read_zip_bytes_with_budget(
        &mut archive,
        "META-INF/container.xml",
        limits.max_archive_text_entry_bytes,
        &mut total_unpacked,
        limits.max_archive_uncompressed_bytes,
    )?
    .map(decode_xhtml_or_xml_bytes)
    .ok_or_fmt(format_args!(
        "EPUB '{path}': missing META-INF/container.xml"
    ))?;
    let opf_path = epub_find_opf_path(&container_xml).ok_or_fmt(format_args!(
        "EPUB '{path}': container.xml has no rootfile full-path"
    ))?;
    let opf_xml = read_zip_bytes_with_budget(
        &mut archive,
        &opf_path,
        limits.max_archive_text_entry_bytes,
        &mut total_unpacked,
        limits.max_archive_uncompressed_bytes,
    )?
    .map(decode_xhtml_or_xml_bytes)
    .ok_or_fmt(format_args!("EPUB '{path}': OPF '{opf_path}' not found"))?;

    // Spine-ordered content documents (resolved against the OPF directory).
    let spine = epub_spine_order(&opf_xml);
    let doc_paths: Vec<String> = if spine.is_empty() {
        epub_sorted_content_paths(&mut archive)
    } else {
        spine
            .iter()
            .map(|(_, href)| resolve_opf_relative(&opf_path, href))
            .collect()
    };

    let mut result = String::new();
    for doc in &doc_paths {
        if let Some(raw_bytes) = read_zip_bytes_with_budget(
            &mut archive,
            doc,
            limits.max_archive_text_entry_bytes,
            &mut total_unpacked,
            limits.max_archive_uncompressed_bytes,
        )? {
            let content = decode_xhtml_or_xml_bytes(raw_bytes);
            let text = decode_html_entities(&extract_xhtml_text(&content));
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                result.push_str(trimmed);
                result.push_str("\n\n");
            }
        }
    }

    if result.trim().is_empty() {
        Ok("[Could not extract text from EPUB]".to_string())
    } else {
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn validate_zip_archive_limits_rejects_excess_entries() {
        let dir = std::env::temp_dir().join(format!(
            "nb-fs-office-limit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let zp = dir.join("many.pptx");
        {
            let f = fs::File::create(&zp).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            for i in 0..=EXTRACT_MAX_ENTRIES {
                w.start_file(format!("e{i}.txt"), opts).unwrap();
                w.write_all(b"x").unwrap();
            }
            w.finish().unwrap();
        }
        let err = extract_office_text(zp.to_str().unwrap(), "pptx")
            .expect_err("超过 ZIP 条目上限的 Office 归档必须拒绝");
        assert!(err.contains("entries exceeds limit"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_zip_archive_limits_rejects_forged_header_zip_bomb() {
        // 构造真实 Deflated 压缩的 4096 字节条目，再篡改 Local Header (+22..26) 与
        // Central Directory Header (+24..28) 声明的 uncompressed_size 为 4 字节，
        // 确认 header 预检被绕过后仍由流式解压实测拦截。
        let mut raw_zip = Vec::new();
        {
            let cursor = std::io::Cursor::new(&mut raw_zip);
            let mut w = zip::ZipWriter::new(cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            w.start_file("payload.xml", opts).unwrap();
            w.write_all(&[b'A'; 4096]).unwrap();
            w.finish().unwrap();
        }

        // 在合理上限内，未篡改归档应放行
        {
            let mut cursor = std::io::Cursor::new(raw_zip.as_slice());
            let mut archive = zip::ZipArchive::new(DynReadSeek(&mut cursor)).unwrap();
            validate_zip_archive_limits_with_cap(&mut archive, "ok.docx", "DOCX", 4096).unwrap();
        }

        // 篡改 LFH (PK\x03\x04) 与 CDH (PK\x01\x02) 的 uncompressed_size 字段为 4
        let forged_size = 4u32.to_le_bytes();
        let lfh_pos = raw_zip
            .windows(4)
            .position(|w| w == [0x50, 0x4b, 0x03, 0x04])
            .expect("LFH magic");
        raw_zip[lfh_pos + 22..lfh_pos + 26].copy_from_slice(&forged_size);
        let cdh_pos = raw_zip
            .windows(4)
            .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
            .expect("CDH magic");
        raw_zip[cdh_pos + 24..cdh_pos + 28].copy_from_slice(&forged_size);

        let mut forged_cursor = std::io::Cursor::new(raw_zip);
        let mut forged_archive = zip::ZipArchive::new(DynReadSeek(&mut forged_cursor)).unwrap();
        assert_eq!(
            forged_archive.by_index_raw(0).unwrap().size(),
            4,
            "确认 header 声明大小已被伪造为 4 字节"
        );
        let err =
            validate_zip_archive_limits_with_cap(&mut forged_archive, "forged.docx", "DOCX", 512)
                .expect_err("伪造 header 声明大小但实际解压超限的 ZIP 必须被流式检测拒绝");
        assert!(
            err.contains("actual uncompressed size exceeds limit")
                || err.contains("larger than its declared uncompressed size"),
            "{err}"
        );
    }

    #[test]
    fn def_w2_067_extract_spreadsheet_errors_when_all_sheets_fail() {
        let sheets = vec!["Sheet1".to_string(), "Sheet2".to_string()];
        let err = render_spreadsheet_sheets("corrupt.xlsx", &sheets, &mut |name| {
            Err(format!("xml parse error in {name}"))
        })
        .expect_err("all corrupted sheets must return Err instead of Ok placeholder");
        assert!(err.contains("2 worksheet(s) failed to parse"), "{err}");
        assert!(err.contains("Sheet1"), "{err}");
        assert!(err.contains("Sheet2"), "{err}");
    }

    #[test]
    fn def_w2_067_extract_spreadsheet_warns_on_partial_sheet_failure() {
        let sheets = vec!["Good".to_string(), "Broken".to_string()];
        let out = render_spreadsheet_sheets("partial.xlsx", &sheets, &mut |name| {
            if name == "Good" {
                Ok(vec![
                    vec!["Name".to_string(), "Role".to_string()],
                    vec!["Lin".to_string(), "Lead".to_string()],
                ])
            } else {
                Err("malformed cell stream".to_string())
            }
        })
        .expect("partial failure preserves healthy sheet output with warning");
        assert!(out.contains("## Good"), "{out}");
        assert!(out.contains("| Lin | Lead |"), "{out}");
        assert!(
            out.contains("[Warning: skipped 1 corrupted/unreadable worksheet(s): Broken: malformed cell stream]"),
            "{out}"
        );
    }

    #[test]
    fn def_w2_074_fs_office_limits_align_with_shared_archive_limits_json() {
        let limits = archive_limits();
        assert_eq!(limits.max_archive_input_bytes, MAX_OFFICE_FILE_BYTES);
        assert_eq!(limits.max_archive_entry_count, EXTRACT_MAX_ENTRIES);
        assert_eq!(
            limits.max_archive_uncompressed_bytes,
            EXTRACT_MAX_TOTAL_SIZE
        );
        assert_eq!(EXTRACT_MAX_TOTAL_SIZE, 256 * 1024 * 1024);
    }
}

#[cfg(test)]
#[path = "fs_office_tests.rs"]
mod fs_office_coverage_tests;

#[cfg(test)]
#[path = "fs_office_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "fs_office_w3c5_tests.rs"]
mod w3c5_tests;
