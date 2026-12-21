// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 纯 Rust 零新增依赖字体子集化与遥测模块（P2-1）。
//!
//! 1. Unicode 码点去重收集（[`collect_unique_codepoints`]）；
//! 2. SFNT `cmap`（Format 4 BMP + Format 12 非 BMP）→ 字形 ID（GID）映射；
//! 3. TrueType `maxp` / `loca`（short 与 long）/ 复合字形闭包 + 保留 GID 编号的稀疏 `glyf` 子集化；
//! 4. OpenType CFF（`OTTO`）显式遥测回退，输出真实唯一字符/字形覆盖与原始字节占用。

use std::collections::{BTreeSet, VecDeque};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

const SFNT_TAG_OTTO: u32 = u32::from_be_bytes(*b"OTTO");
const SFNT_TAG_TTCF: u32 = u32::from_be_bytes(*b"ttcf");

/// PDF 导出字体子集化与字形覆盖遥测报告。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PdfFontSubsetReport {
    pub outline_format: String,
    pub subset_applied: bool,
    pub original_bytes: u64,
    pub subset_bytes: u64,
    pub bytes_saved: u64,
    pub reduction_ratio: f64,
    pub unique_codepoints: usize,
    pub mapped_glyphs: usize,
    pub retained_glyphs: usize,
    pub total_glyphs: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

/// TrueType 字体子集化结果（含新 SFNT 字节流与精简统计）。
#[derive(Debug, Clone, PartialEq)]
pub struct TtfSubsetOutcome {
    pub subset_bytes: Vec<u8>,
    pub report: PdfFontSubsetReport,
}

#[derive(Clone, Copy)]
struct TableSpan {
    tag: [u8; 4],
    offset: usize,
    length: usize,
}

/// 从输入文本切片中提取去重并按升序排列的 Unicode 码点。
pub fn collect_unique_codepoints(texts: &[&str]) -> Vec<u32> {
    let mut set = BTreeSet::new();
    for text in texts {
        for ch in text.chars() {
            set.insert(ch as u32);
        }
    }
    set.into_iter().collect()
}

fn read_u16(data: &[u8], off: usize) -> Result<u16, String> {
    let b = data
        .get(off..off + 2)
        .ok_or_fmt(format_args!("SFNT read_u16 OOB at {off}"))?;
    Ok(u16::from_be_bytes([b[0], b[1]]))
}

#[cfg(test)]
fn read_i16(data: &[u8], off: usize) -> Result<i16, String> {
    let b = data
        .get(off..off + 2)
        .ok_or_fmt(format_args!("SFNT read_i16 OOB at {off}"))?;
    Ok(i16::from_be_bytes([b[0], b[1]]))
}

#[cfg(test)]
fn read_u32(data: &[u8], off: usize) -> Result<u32, String> {
    let b = data
        .get(off..off + 4)
        .ok_or_fmt(format_args!("SFNT read_u32 OOB at {off}"))?;
    Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_u16_in_bounds(data: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([data[off], data[off + 1]])
}

fn read_i16_in_bounds(data: &[u8], off: usize) -> i16 {
    i16::from_be_bytes([data[off], data[off + 1]])
}

fn read_u32_in_bounds(data: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
}

fn parse_sfnt_directory(font: &[u8]) -> Result<(u32, Vec<TableSpan>), String> {
    if font.len() < 12 {
        return Err("SFNT header truncated (< 12 bytes)".into());
    }
    let version = read_u32_in_bounds(font, 0);
    if version == SFNT_TAG_TTCF {
        return Err("TrueType Collection (ttcf) is not supported for direct subsetting".into());
    }
    let num_tables = read_u16_in_bounds(font, 4) as usize;
    if 12 + num_tables * 16 > font.len() {
        return Err("SFNT table directory exceeds font buffer".into());
    }
    let mut tables = Vec::with_capacity(num_tables);
    for i in 0..num_tables {
        let rec = 12 + i * 16;
        let tag = [font[rec], font[rec + 1], font[rec + 2], font[rec + 3]];
        let offset = read_u32_in_bounds(font, rec + 8) as usize;
        let length = read_u32_in_bounds(font, rec + 12) as usize;
        if offset
            .checked_add(length)
            .is_none_or(|end| end > font.len())
        {
            return Err(format!("SFNT table {:?} out of bounds", tag));
        }
        tables.push(TableSpan {
            tag,
            offset,
            length,
        });
    }
    Ok((version, tables))
}

fn find_table<'a>(font: &'a [u8], tables: &[TableSpan], tag: &[u8; 4]) -> Option<&'a [u8]> {
    tables
        .iter()
        .find(|t| &t.tag == tag)
        .map(|t| &font[t.offset..t.offset + t.length])
}

fn cmap_priority(platform_id: u16, encoding_id: u16) -> u8 {
    match (platform_id, encoding_id) {
        (3, 10) => 0,
        (0, 4) | (0, 6) => 1,
        (3, 1) => 2,
        (0, 3) => 3,
        (0, _) => 4,
        _ => 5,
    }
}

fn lookup_cmap_format4(sub: &[u8], cp: u32) -> Result<u16, String> {
    if cp > 0xFFFF || sub.len() < 16 {
        return Ok(0);
    }
    let code = cp as u16;
    let seg_x2 = read_u16_in_bounds(sub, 6) as usize;
    if seg_x2 < 2 || !seg_x2.is_multiple_of(2) {
        return Err("Invalid cmap format 4 segCountX2".into());
    }
    let (end_off, start_off, delta_off, range_off) =
        (14usize, 16 + seg_x2, 16 + seg_x2 * 2, 16 + seg_x2 * 3);
    if range_off + seg_x2 > sub.len() {
        return Err("cmap format 4 segment arrays truncated".into());
    }
    let seg_count = seg_x2 / 2;
    let (mut lo, mut hi) = (0usize, seg_count);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if read_u16_in_bounds(sub, end_off + mid * 2) < code {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo >= seg_count {
        return Ok(0);
    }
    let start = read_u16_in_bounds(sub, start_off + lo * 2);
    if code < start {
        return Ok(0);
    }
    let delta = read_i16_in_bounds(sub, delta_off + lo * 2);
    let roff = read_u16_in_bounds(sub, range_off + lo * 2);
    if roff == 0 {
        return Ok(code.wrapping_add(delta as u16));
    }
    let glyph_off = (range_off + lo * 2)
        .checked_add(roff as usize)
        .and_then(|v| v.checked_add((code - start) as usize * 2))
        .ok_or("cmap format 4 glyphIdArray overflow")?;
    let raw_gid = read_u16(sub, glyph_off)?;
    Ok(if raw_gid == 0 {
        0
    } else {
        raw_gid.wrapping_add(delta as u16)
    })
}

fn lookup_cmap_format12(sub: &[u8], cp: u32) -> Result<u16, String> {
    if sub.len() < 16 {
        return Err("cmap format 12 header truncated".into());
    }
    let num_groups = read_u32_in_bounds(sub, 12) as usize;
    if 16usize
        .checked_add(num_groups.saturating_mul(12))
        .is_none_or(|e| e > sub.len())
    {
        return Err("cmap format 12 groups truncated".into());
    }
    let (mut lo, mut hi) = (0usize, num_groups);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let rec = 16 + mid * 12;
        let (start_cp, end_cp) = (
            read_u32_in_bounds(sub, rec),
            read_u32_in_bounds(sub, rec + 4),
        );
        if cp < start_cp {
            hi = mid;
        } else if cp > end_cp {
            lo = mid + 1;
        } else {
            let gid = read_u32_in_bounds(sub, rec + 8)
                .checked_add(cp - start_cp)
                .ok_or("cmap f12 gid overflow")?;
            return Ok(u16::try_from(gid).unwrap_or(0));
        }
    }
    Ok(0)
}

/// 经 `cmap` Format 12 / Format 4 将 Unicode 码点映射为有效非零 GID 集合。
pub fn resolve_cmap_glyphs(
    cmap: &[u8],
    num_glyphs: u16,
    codepoints: &[u32],
) -> Result<BTreeSet<u16>, String> {
    if cmap.len() < 4 {
        return Err("cmap table truncated".into());
    }
    let num_subtables = read_u16_in_bounds(cmap, 2) as usize;
    if 4 + num_subtables * 8 > cmap.len() {
        return Err("cmap encoding directory truncated".into());
    }
    let (mut f12_subs, mut f4_subs) = (Vec::new(), Vec::new());
    for i in 0..num_subtables {
        let rec = 4 + i * 8;
        let (pid, eid, sub_off) = (
            read_u16_in_bounds(cmap, rec),
            read_u16_in_bounds(cmap, rec + 2),
            read_u32_in_bounds(cmap, rec + 4) as usize,
        );
        if sub_off + 2 > cmap.len() {
            continue;
        }
        let prio = cmap_priority(pid, eid);
        match read_u16_in_bounds(cmap, sub_off) {
            12 => f12_subs.push((prio, sub_off)),
            4 => f4_subs.push((prio, sub_off)),
            _ => {}
        }
    }
    f12_subs.sort_by_key(|a| a.0);
    f4_subs.sort_by_key(|a| a.0);

    let mut mapped = BTreeSet::new();
    for &cp in codepoints {
        let mut gid = 0u16;
        for &(_, off) in &f12_subs {
            gid = lookup_cmap_format12(&cmap[off..], cp)?;
            if gid != 0 {
                break;
            }
        }
        if gid == 0 && cp <= 0xFFFF {
            for &(_, off) in &f4_subs {
                gid = lookup_cmap_format4(&cmap[off..], cp)?;
                if gid != 0 {
                    break;
                }
            }
        }
        if gid != 0 && gid < num_glyphs {
            mapped.insert(gid);
        }
    }
    Ok(mapped)
}

fn parse_loca_offsets(
    loca: &[u8],
    num_glyphs: usize,
    short_fmt: bool,
    glyf_len: usize,
) -> Result<Vec<usize>, String> {
    let need = (num_glyphs + 1) * if short_fmt { 2 } else { 4 };
    if loca.len() < need {
        return Err(format!("loca table too short ({} < {need})", loca.len()));
    }
    let mut offsets = Vec::with_capacity(num_glyphs + 1);
    for i in 0..=num_glyphs {
        let off = if short_fmt {
            (read_u16_in_bounds(loca, i * 2) as usize) * 2
        } else {
            read_u32_in_bounds(loca, i * 4) as usize
        };
        if offsets.last().is_some_and(|&prev| off < prev) || off > glyf_len {
            return Err("loca offsets invalid or exceed glyf length".into());
        }
        offsets.push(off);
    }
    Ok(offsets)
}

fn expand_composite_glyphs(
    glyf: &[u8],
    offsets: &[usize],
    retained: &mut BTreeSet<u16>,
    num_glyphs: u16,
) -> Result<(), String> {
    let mut queue: VecDeque<u16> = retained.iter().copied().collect();
    while let Some(gid) = queue.pop_front() {
        let idx = gid as usize;
        if idx + 1 >= offsets.len() {
            continue;
        }
        let (start, end) = (offsets[idx], offsets[idx + 1]);
        if end.saturating_sub(start) < 10 || read_i16_in_bounds(glyf, start) >= 0 {
            continue;
        }
        let mut pos = start + 10;
        while pos + 4 <= end {
            let (flags, comp_gid) = (
                read_u16_in_bounds(glyf, pos),
                read_u16_in_bounds(glyf, pos + 2),
            );
            pos += 4 + if (flags & 0x0001) != 0 { 4 } else { 2 };
            pos += if (flags & 0x0008) != 0 {
                2
            } else if (flags & 0x0040) != 0 {
                4
            } else if (flags & 0x0080) != 0 {
                8
            } else {
                0
            };
            if pos > end {
                return Err(format!("composite glyph {gid} truncated"));
            }
            if comp_gid < num_glyphs && retained.insert(comp_gid) {
                queue.push_back(comp_gid);
            }
            if (flags & 0x0020) == 0 {
                break;
            }
        }
    }
    Ok(())
}

fn compute_sfnt_checksum(data: &[u8]) -> u32 {
    let mut sum = 0u32;
    let (chunks, remainder) = data.as_chunks::<4>();
    for c in chunks {
        sum = sum.wrapping_add(u32::from_be_bytes(*c));
    }
    if !remainder.is_empty() {
        let mut tail = [0u8; 4];
        tail[..remainder.len()].copy_from_slice(remainder);
        sum = sum.wrapping_add(u32::from_be_bytes(tail));
    }
    sum
}

fn assemble_sfnt(sfnt_version: u32, mut tables: Vec<([u8; 4], Vec<u8>)>) -> Vec<u8> {
    tables.sort_by_key(|t| t.0);
    if let Some((_, head)) = tables.iter_mut().find(|(tag, _)| tag == b"head") {
        if head.len() >= 12 {
            head[8..12].copy_from_slice(&[0, 0, 0, 0]);
        }
    }
    let num_tables = tables.len() as u16;
    let (entry_selector, search_range, range_shift) = if num_tables > 0 {
        let es = num_tables.ilog2() as u16;
        let sr = (1u16 << es) * 16;
        (es, sr, num_tables * 16 - sr)
    } else {
        (0, 0, 0)
    };

    let mut out = Vec::new();
    out.extend_from_slice(&sfnt_version.to_be_bytes());
    for val in [num_tables, search_range, entry_selector, range_shift] {
        out.extend_from_slice(&val.to_be_bytes());
    }
    let dir_base = out.len();
    out.resize(dir_base + tables.len() * 16, 0);

    let mut head_file_off = None;
    for (idx, (tag, data)) in tables.into_iter().enumerate() {
        let table_off = out.len();
        if &tag == b"head" {
            head_file_off = Some(table_off);
        }
        let (checksum, len) = (compute_sfnt_checksum(&data), data.len() as u32);
        out.extend_from_slice(&data);
        while out.len() % 4 != 0 {
            out.push(0);
        }
        let rec = dir_base + idx * 16;
        out[rec..rec + 4].copy_from_slice(&tag);
        out[rec + 4..rec + 8].copy_from_slice(&checksum.to_be_bytes());
        out[rec + 8..rec + 12].copy_from_slice(&(table_off as u32).to_be_bytes());
        out[rec + 12..rec + 16].copy_from_slice(&len.to_be_bytes());
    }
    if let Some(hoff) = head_file_off.filter(|&o| o + 12 <= out.len()) {
        let adj = 0xB1B0_AFBAu32.wrapping_sub(compute_sfnt_checksum(&out));
        out[hoff + 8..hoff + 12].copy_from_slice(&adj.to_be_bytes());
    }
    out
}

/// 按输入文本执行 TrueType（`glyf`/`loca`）GID 保号稀疏子集化并返回新字体字节与节省统计。
pub fn subset_ttf_font_bytes(font: &[u8], texts: &[&str]) -> Result<TtfSubsetOutcome, String> {
    let (version, spans) = parse_sfnt_directory(font)?;
    if version == SFNT_TAG_OTTO {
        return Err("CFF/OTF (OTTO) font does not contain TrueType glyf/loca tables".into());
    }
    let head = find_table(font, &spans, b"head").ok_or("Missing head table")?;
    let maxp = find_table(font, &spans, b"maxp").ok_or("Missing maxp table")?;
    let cmap = find_table(font, &spans, b"cmap").ok_or("Missing cmap table")?;
    let loca = find_table(font, &spans, b"loca").ok_or("Missing loca table")?;
    let glyf = find_table(font, &spans, b"glyf").ok_or("Missing glyf table")?;
    if head.len() < 54 || maxp.len() < 6 {
        return Err("head or maxp table truncated".into());
    }
    let num_glyphs = read_u16_in_bounds(maxp, 4);
    let loc_fmt = read_i16_in_bounds(head, 50);
    if loc_fmt != 0 && loc_fmt != 1 {
        return Err(format!("Unsupported head.indexToLocFormat={loc_fmt}"));
    }
    let orig_offsets = parse_loca_offsets(loca, num_glyphs as usize, loc_fmt == 0, glyf.len())?;
    let codepoints = collect_unique_codepoints(texts);
    let mapped = resolve_cmap_glyphs(cmap, num_glyphs, &codepoints)?;
    let mut retained = mapped.clone();
    if num_glyphs > 0 {
        retained.insert(0);
    }
    expand_composite_glyphs(glyf, &orig_offsets, &mut retained, num_glyphs)?;

    let (mut new_glyf, mut new_offsets) = (Vec::new(), Vec::with_capacity(num_glyphs as usize + 1));
    for gid in 0..num_glyphs as usize {
        new_offsets.push(new_glyf.len());
        let (start, end) = (orig_offsets[gid], orig_offsets[gid + 1]);
        if retained.contains(&(gid as u16)) && start < end {
            new_glyf.extend_from_slice(&glyf[start..end]);
            while new_glyf.len() % 4 != 0 {
                new_glyf.push(0);
            }
        }
    }
    new_offsets.push(new_glyf.len());

    let use_short_loca = loc_fmt == 0 && (new_glyf.len() / 2) <= u16::MAX as usize;
    let mut new_loca = Vec::with_capacity(new_offsets.len() * if use_short_loca { 2 } else { 4 });
    for off in new_offsets {
        if use_short_loca {
            new_loca.extend_from_slice(&((off / 2) as u16).to_be_bytes());
        } else {
            new_loca.extend_from_slice(&(off as u32).to_be_bytes());
        }
    }

    let rebuilt = spans
        .iter()
        .map(|s| {
            let payload = if &s.tag == b"glyf" {
                new_glyf.clone()
            } else if &s.tag == b"loca" {
                new_loca.clone()
            } else if &s.tag == b"head" {
                let mut h = font[s.offset..s.offset + s.length].to_vec();
                h[50..52]
                    .copy_from_slice(&(if use_short_loca { 0i16 } else { 1i16 }).to_be_bytes());
                h
            } else {
                font[s.offset..s.offset + s.length].to_vec()
            };
            (s.tag, payload)
        })
        .collect();

    let subset_bytes = assemble_sfnt(version, rebuilt);
    let (orig_len, sub_len) = (font.len() as u64, subset_bytes.len() as u64);
    let saved = orig_len.saturating_sub(sub_len);
    Ok(TtfSubsetOutcome {
        subset_bytes,
        report: PdfFontSubsetReport {
            outline_format: "truetype_glyf".to_string(),
            subset_applied: true,
            original_bytes: orig_len,
            subset_bytes: sub_len,
            bytes_saved: saved,
            reduction_ratio: if orig_len > 0 {
                saved as f64 / orig_len as f64
            } else {
                0.0
            },
            unique_codepoints: codepoints.len(),
            mapped_glyphs: mapped.len(),
            retained_glyphs: retained.len(),
            total_glyphs: num_glyphs as usize,
            fallback_reason: None,
        },
    })
}

/// 统一字体分析与子集化入口（带可选子集字节返回）：TrueType 且体积真正缩小时返回 `Some(subset_bytes)`，
/// CFF/OTF（`OTTO`）或无体积缩减时返回 `None` 与真实覆盖遥测。
pub fn inspect_or_subset_font_bytes_with_bytes(
    font: &[u8],
    texts: &[&str],
) -> Result<(PdfFontSubsetReport, Option<Vec<u8>>), String> {
    let (version, spans) = parse_sfnt_directory(font)?;
    let is_cff = version == SFNT_TAG_OTTO
        || find_table(font, &spans, b"CFF ").is_some()
        || find_table(font, &spans, b"CFF2").is_some()
        || find_table(font, &spans, b"glyf").is_none();
    if !is_cff {
        let mut outcome = subset_ttf_font_bytes(font, texts)?;
        if outcome.report.subset_applied && outcome.report.bytes_saved > 0 {
            return Ok((outcome.report, Some(outcome.subset_bytes)));
        }
        outcome.report.subset_applied = false;
        outcome.report.subset_bytes = outcome.report.original_bytes;
        outcome.report.bytes_saved = 0;
        outcome.report.reduction_ratio = 0.0;
        outcome.report.retained_glyphs = outcome.report.total_glyphs;
        outcome.report.fallback_reason =
            Some("TrueType subset was not smaller than original font; original retained".into());
        return Ok((outcome.report, None));
    }
    let maxp = find_table(font, &spans, b"maxp").ok_or("Missing maxp table")?;
    let cmap = find_table(font, &spans, b"cmap").ok_or("Missing cmap table")?;
    if maxp.len() < 6 {
        return Err("maxp table truncated".into());
    }
    let num_glyphs = read_u16_in_bounds(maxp, 4);
    let codepoints = collect_unique_codepoints(texts);
    let mapped = resolve_cmap_glyphs(cmap, num_glyphs, &codepoints)?;
    let orig_len = font.len() as u64;
    Ok((
        PdfFontSubsetReport {
            outline_format: "cff_otf".to_string(),
            subset_applied: false,
            original_bytes: orig_len,
            subset_bytes: orig_len,
            bytes_saved: 0,
            reduction_ratio: 0.0,
            unique_codepoints: codepoints.len(),
            mapped_glyphs: mapped.len(),
            retained_glyphs: num_glyphs as usize,
            total_glyphs: num_glyphs as usize,
            fallback_reason: Some(
                "CFF/OTF outlines retained unmodified; cmap/glyph coverage telemetry collected"
                    .into(),
            ),
        },
        None,
    ))
}

/// 统一字体分析与子集化入口：TrueType 执行真实 `glyf`/`loca` 子集化；CFF/OTF（`OTTO`）显式回退并统计真实覆盖。
pub fn inspect_or_subset_font_bytes(
    font: &[u8],
    texts: &[&str],
) -> Result<PdfFontSubsetReport, String> {
    inspect_or_subset_font_bytes_with_bytes(font, texts).map(|(report, _)| report)
}

/// 从磁盘字体文件采集子集化或 CFF/OTF 覆盖遥测，并在真正缩减体积时返回 TrueType 子集字节流。
pub fn inspect_or_subset_font_file_with_bytes(
    font_path: &Path,
    texts: &[&str],
) -> Result<(PdfFontSubsetReport, Option<Vec<u8>>), String> {
    let bytes = std::fs::read(font_path)
        .ctx_fmt(format_args!("read font '{}' failed", font_path.display()))?;
    inspect_or_subset_font_bytes_with_bytes(&bytes, texts)
}

/// 从磁盘字体文件采集子集化或 CFF/OTF 覆盖遥测。
pub fn inspect_or_subset_font_file(
    font_path: &Path,
    texts: &[&str],
) -> Result<PdfFontSubsetReport, String> {
    inspect_or_subset_font_file_with_bytes(font_path, texts).map(|(report, _)| report)
}

#[cfg(test)]
#[path = "pdf_subset_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "pdf_subset_w3c5_tests.rs"]
mod w3c5_tests;
