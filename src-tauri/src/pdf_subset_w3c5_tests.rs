// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

fn make_head(loc_fmt: i16) -> Vec<u8> {
    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    head[12..16].copy_from_slice(&0x5F0F_3CF5u32.to_be_bytes());
    head[50..52].copy_from_slice(&loc_fmt.to_be_bytes());
    head
}

fn make_maxp(num_glyphs: u16) -> Vec<u8> {
    let mut maxp = vec![0u8; 6];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&num_glyphs.to_be_bytes());
    maxp
}

fn make_cmap_single_subtable(platform_id: u16, encoding_id: u16, subtable: &[u8]) -> Vec<u8> {
    let mut cmap = Vec::with_capacity(12 + subtable.len());
    cmap.extend_from_slice(&0u16.to_be_bytes());
    cmap.extend_from_slice(&1u16.to_be_bytes());
    cmap.extend_from_slice(&platform_id.to_be_bytes());
    cmap.extend_from_slice(&encoding_id.to_be_bytes());
    cmap.extend_from_slice(&12u32.to_be_bytes());
    cmap.extend_from_slice(subtable);
    cmap
}

fn make_valid_cmap_bmp_a(gid: u16) -> Vec<u8> {
    // Format 4 subtable with 2 segments: U+0041 ('A') -> gid, sentinel 0xFFFF.
    let seg_count = 2usize;
    let seg_x2 = (seg_count * 2) as u16;
    let mut sub = Vec::new();
    for w in [4u16, 0, 0, seg_x2, 0, 0, 0] {
        sub.extend_from_slice(&w.to_be_bytes());
    }
    sub.extend_from_slice(&0x0041u16.to_be_bytes());
    sub.extend_from_slice(&0xFFFFu16.to_be_bytes());
    sub.extend_from_slice(&0u16.to_be_bytes());
    sub.extend_from_slice(&0x0041u16.to_be_bytes());
    sub.extend_from_slice(&0xFFFFu16.to_be_bytes());
    let delta = (gid as i32 - 0x0041i32) as i16;
    sub.extend_from_slice(&delta.to_be_bytes());
    sub.extend_from_slice(&1i16.to_be_bytes());
    sub.resize(sub.len() + seg_count * 2, 0);
    let len = sub.len() as u16;
    sub[2..4].copy_from_slice(&len.to_be_bytes());
    make_cmap_single_subtable(3, 1, &sub)
}

#[test]
fn w3c5_read_u32_returns_big_endian_value() {
    assert_eq!(read_u32(&[0x12, 0x34, 0x56, 0x78], 0), Ok(0x1234_5678));
    assert_eq!(
        read_u32(&[0x00, 0xDE, 0xAD, 0xBE, 0xEF], 1),
        Ok(0xDEAD_BEEF)
    );
}

#[test]
fn w3c5_resolve_cmap_glyphs_propagates_format12_and_format4_errors() {
    // Format 12 header shorter than 16 bytes triggers lookup_cmap_format12 Err (L268).
    let truncated_f12 = make_cmap_single_subtable(3, 10, &[0x00, 0x0C, 0x00, 0x00, 0x00, 0x08]);
    let err12 = resolve_cmap_glyphs(&truncated_f12, 10, &[0x0041])
        .expect_err("truncated format 12 must propagate error");
    assert!(err12.contains("format 12"), "{err12}");

    // Format 4 with odd segCountX2 triggers lookup_cmap_format4 Err (L275).
    let mut bad_f4 = vec![0u8; 16];
    bad_f4[0..2].copy_from_slice(&4u16.to_be_bytes());
    bad_f4[6..8].copy_from_slice(&1u16.to_be_bytes());
    let cmap_bad_f4 = make_cmap_single_subtable(3, 1, &bad_f4);
    let err4 = resolve_cmap_glyphs(&cmap_bad_f4, 10, &[0x0041])
        .expect_err("invalid format 4 must propagate error");
    assert!(err4.contains("format 4"), "{err4}");
}

#[test]
fn w3c5_subset_ttf_font_bytes_propagates_parse_and_composite_errors() {
    // L423: parse_sfnt_directory error on truncated header.
    let err_dir =
        subset_ttf_font_bytes(&[0u8; 4], &["A"]).expect_err("truncated SFNT header must fail");
    assert!(err_dir.contains("truncated"), "{err_dir}");

    // L440: parse_loca_offsets error when loca is too short.
    let bad_loca_ttf = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"cmap", make_valid_cmap_bmp_a(1)),
            (*b"glyf", vec![0u8; 16]),
            (*b"head", make_head(0)),
            (*b"loca", vec![]),
            (*b"maxp", make_maxp(2)),
        ],
    );
    let err_loca = subset_ttf_font_bytes(&bad_loca_ttf, &["A"]).expect_err("short loca must fail");
    assert!(err_loca.contains("loca"), "{err_loca}");

    // L442: resolve_cmap_glyphs error when cmap is truncated.
    let bad_cmap_ttf = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"cmap", vec![0u8; 2]),
            (*b"glyf", vec![0u8; 16]),
            (*b"head", make_head(1)),
            (*b"loca", vec![0u8; 12]),
            (*b"maxp", make_maxp(2)),
        ],
    );
    let err_cmap =
        subset_ttf_font_bytes(&bad_cmap_ttf, &["A"]).expect_err("truncated cmap must fail");
    assert!(err_cmap.contains("cmap"), "{err_cmap}");

    // L447: expand_composite_glyphs error on truncated composite glyph mapped to 'A' (gid 1).
    let mut comp_glyph = Vec::new();
    for v in [-1i16, 0, 0, 100, 100] {
        comp_glyph.extend_from_slice(&v.to_be_bytes());
    }
    comp_glyph.extend_from_slice(&0x0001u16.to_be_bytes()); // ARG_1_AND_2_ARE_WORDS (needs 4 extra bytes)
    comp_glyph.extend_from_slice(&0u16.to_be_bytes()); // comp_gid = 0
    comp_glyph.push(0); // only 1 byte left instead of 4 -> pos = 18 > end = 15
    let glyph_end = comp_glyph.len() as u32;
    let mut loca = Vec::new();
    for off in [0u32, 0, glyph_end] {
        loca.extend_from_slice(&off.to_be_bytes());
    }
    let bad_comp_ttf = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"cmap", make_valid_cmap_bmp_a(1)),
            (*b"glyf", comp_glyph),
            (*b"head", make_head(1)),
            (*b"loca", loca),
            (*b"maxp", make_maxp(2)),
        ],
    );
    let err_comp = subset_ttf_font_bytes(&bad_comp_ttf, &["A"])
        .expect_err("truncated composite glyph must fail");
    assert!(err_comp.contains("composite glyph"), "{err_comp}");
}

#[test]
fn w3c5_inspect_or_subset_propagates_ttf_and_otf_errors() {
    // L528: TTF has glyf (no CFF) so routes to subset_ttf_font_bytes, which fails on missing loca.
    let ttf_no_loca = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"cmap", make_valid_cmap_bmp_a(1)),
            (*b"glyf", vec![0u8; 16]),
            (*b"head", make_head(1)),
            (*b"maxp", make_maxp(2)),
        ],
    );
    let err_ttf = inspect_or_subset_font_bytes_with_bytes(&ttf_no_loca, &["A"])
        .expect_err("TTF missing loca must fail");
    assert!(err_ttf.contains("Missing loca table"), "{err_ttf}");

    // L548: OTF (OTTO) routes to CFF branch and propagates resolve_cmap_glyphs error.
    let otf_bad_cmap = assemble_sfnt(
        SFNT_TAG_OTTO,
        vec![
            (*b"CFF ", vec![1, 0, 4, 1]),
            (*b"cmap", vec![0u8; 2]),
            (*b"head", make_head(1)),
            (*b"maxp", make_maxp(2)),
        ],
    );
    let err_otf = inspect_or_subset_font_bytes_with_bytes(&otf_bad_cmap, &["A"])
        .expect_err("OTF truncated cmap must fail");
    assert!(err_otf.contains("cmap"), "{err_otf}");
}
