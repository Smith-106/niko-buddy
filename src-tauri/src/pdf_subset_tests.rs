use super::*;

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-pdf-subset-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn build_synthetic_cmap(bmp_map: &[(u16, u16)], non_bmp_map: &[(u32, u16)]) -> Vec<u8> {
    let mut sorted_bmp = bmp_map.to_vec();
    sorted_bmp.sort_by_key(|x| x.0);
    let seg_count = sorted_bmp.len() + 1;
    let seg_x2 = (seg_count * 2) as u16;
    let mut sub_f4 = Vec::new();
    for w in [4u16, 0, 0, seg_x2, 0, 0, 0] {
        sub_f4.extend_from_slice(&w.to_be_bytes());
    }
    for &(cp, _) in &sorted_bmp {
        sub_f4.extend_from_slice(&cp.to_be_bytes());
    }
    sub_f4.extend_from_slice(&0xFFFFu16.to_be_bytes());
    sub_f4.extend_from_slice(&0u16.to_be_bytes());
    for &(cp, _) in &sorted_bmp {
        sub_f4.extend_from_slice(&cp.to_be_bytes());
    }
    sub_f4.extend_from_slice(&0xFFFFu16.to_be_bytes());
    for &(cp, gid) in &sorted_bmp {
        sub_f4.extend_from_slice(&((gid as i32 - cp as i32) as i16).to_be_bytes());
    }
    sub_f4.extend_from_slice(&1i16.to_be_bytes());
    sub_f4.resize(sub_f4.len() + seg_count * 2, 0);
    let f4_len = sub_f4.len() as u16;
    sub_f4[2..4].copy_from_slice(&f4_len.to_be_bytes());

    let mut sorted_non_bmp = non_bmp_map.to_vec();
    sorted_non_bmp.sort_by_key(|x| x.0);
    let mut sub_f12 = Vec::new();
    sub_f12.extend_from_slice(&12u16.to_be_bytes());
    sub_f12.extend_from_slice(&0u16.to_be_bytes());
    sub_f12.extend_from_slice(&((16 + sorted_non_bmp.len() * 12) as u32).to_be_bytes());
    sub_f12.extend_from_slice(&0u32.to_be_bytes());
    sub_f12.extend_from_slice(&(sorted_non_bmp.len() as u32).to_be_bytes());
    for &(cp, gid) in &sorted_non_bmp {
        sub_f12.extend_from_slice(&cp.to_be_bytes());
        sub_f12.extend_from_slice(&cp.to_be_bytes());
        sub_f12.extend_from_slice(&(gid as u32).to_be_bytes());
    }

    let has_f12 = !sorted_non_bmp.is_empty();
    let num_subs = if has_f12 { 2u16 } else { 1u16 };
    let mut cmap = Vec::new();
    cmap.extend_from_slice(&0u16.to_be_bytes());
    cmap.extend_from_slice(&num_subs.to_be_bytes());
    let f4_off = (4 + num_subs as usize * 8) as u32;
    cmap.extend_from_slice(&3u16.to_be_bytes());
    cmap.extend_from_slice(&1u16.to_be_bytes());
    cmap.extend_from_slice(&f4_off.to_be_bytes());
    if has_f12 {
        let f12_off = f4_off + sub_f4.len() as u32;
        cmap.extend_from_slice(&3u16.to_be_bytes());
        cmap.extend_from_slice(&10u16.to_be_bytes());
        cmap.extend_from_slice(&f12_off.to_be_bytes());
    }
    cmap.extend_from_slice(&sub_f4);
    if has_f12 {
        cmap.extend_from_slice(&sub_f12);
    }
    cmap
}

fn simple_glyph_bytes(payload_len: usize, fill: u8) -> Vec<u8> {
    let mut g = Vec::with_capacity(payload_len.max(12));
    for v in [1i16, 0, 0, 100, 100] {
        g.extend_from_slice(&v.to_be_bytes());
    }
    g.resize(payload_len.max(12), fill);
    while g.len() % 4 != 0 {
        g.push(0);
    }
    g
}

fn composite_glyph_bytes(comp_gid: u16) -> Vec<u8> {
    let mut g = Vec::new();
    for v in [-1i16, 0, 0, 100, 100] {
        g.extend_from_slice(&v.to_be_bytes());
    }
    g.extend_from_slice(&0x0002u16.to_be_bytes());
    g.extend_from_slice(&comp_gid.to_be_bytes());
    g.extend_from_slice(&0i16.to_be_bytes());
    g
}

fn build_synthetic_ttf(short_loca: bool) -> Vec<u8> {
    let mut glyphs = vec![
        simple_glyph_bytes(20, 0x10),
        simple_glyph_bytes(64, 0x20),
        simple_glyph_bytes(128, 0x30),
        simple_glyph_bytes(80, 0x40),
        composite_glyph_bytes(5),
        simple_glyph_bytes(120, 0x50),
    ];
    for i in 0..10u8 {
        glyphs.push(simple_glyph_bytes(1024, 0xA0 + i));
    }
    let num_glyphs = glyphs.len() as u16;
    let (mut glyf, mut offsets) = (Vec::new(), Vec::new());
    for g in &glyphs {
        offsets.push(glyf.len());
        glyf.extend_from_slice(g);
    }
    offsets.push(glyf.len());

    let mut loca = Vec::new();
    for off in &offsets {
        if short_loca {
            loca.extend_from_slice(&((*off / 2) as u16).to_be_bytes());
        } else {
            loca.extend_from_slice(&(*off as u32).to_be_bytes());
        }
    }
    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    head[12..16].copy_from_slice(&0x5F0F_3CF5u32.to_be_bytes());
    head[50..52].copy_from_slice(&(if short_loca { 0i16 } else { 1i16 }).to_be_bytes());

    let mut maxp = vec![0u8; 6];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&num_glyphs.to_be_bytes());

    let cmap = build_synthetic_cmap(
        &[(0x0041, 1), (0x4E2D, 2), (0x4E2E, 4), (0x9000, 6)],
        &[(0x1F600, 3)],
    );
    assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"cmap", cmap),
            (*b"glyf", glyf),
            (*b"head", head),
            (*b"loca", loca),
            (*b"maxp", maxp),
        ],
    )
}

fn build_synthetic_otf() -> Vec<u8> {
    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    let mut maxp = vec![0u8; 6];
    maxp[0..4].copy_from_slice(&0x0000_5000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&12u16.to_be_bytes());
    let cmap = build_synthetic_cmap(&[(0x0041, 1), (0x4E2D, 2)], &[(0x1F600, 3)]);
    assemble_sfnt(
        SFNT_TAG_OTTO,
        vec![
            (*b"CFF ", vec![1, 0, 4, 1, 0, 0, 0, 0]),
            (*b"cmap", cmap),
            (*b"head", head),
            (*b"maxp", maxp),
        ],
    )
}

#[test]
fn collects_deduplicated_sorted_unicode_codepoints() {
    assert_eq!(
        collect_unique_codepoints(&["中A中😀", "A中!"]),
        vec![0x0021, 0x0041, 0x4E2D, 0x1F600]
    );
}

#[test]
fn subsets_synthetic_ttf_format4_format12_short_and_long_loca_with_composite_closure() {
    for short_loca in [true, false] {
        let ttf = build_synthetic_ttf(short_loca);
        let out = subset_ttf_font_bytes(&ttf, &["A中😀\u{4E2E}A"]).expect("ttf subset");
        assert!(out.report.subset_applied);
        assert_eq!(out.report.outline_format, "truetype_glyf");
        assert_eq!(out.report.unique_codepoints, 4);
        assert_eq!(out.report.mapped_glyphs, 4);
        assert_eq!(out.report.retained_glyphs, 6);
        assert_eq!(out.report.total_glyphs, 16);
        assert!(out.report.bytes_saved > 9_000);

        let (_, spans) = parse_sfnt_directory(&out.subset_bytes).expect("rebuilt dir");
        let head = find_table(&out.subset_bytes, &spans, b"head").unwrap();
        let loca = find_table(&out.subset_bytes, &spans, b"loca").unwrap();
        let glyf = find_table(&out.subset_bytes, &spans, b"glyf").unwrap();
        let offs =
            parse_loca_offsets(loca, 16, read_i16(head, 50).unwrap() == 0, glyf.len()).unwrap();
        for gid in 0..=5 {
            assert!(offs[gid + 1] > offs[gid]);
        }
        for gid in 6..16 {
            assert_eq!(offs[gid + 1], offs[gid]);
        }
    }
}

#[test]
fn reports_cff_otf_telemetry_fallback_with_real_cmap_coverage() {
    let otf = build_synthetic_otf();
    let report = inspect_or_subset_font_bytes(&otf, &["A中😀未收录字"]).expect("otf telemetry");
    assert!(!report.subset_applied);
    assert_eq!(report.outline_format, "cff_otf");
    assert_eq!(report.original_bytes, otf.len() as u64);
    assert_eq!(report.subset_bytes, otf.len() as u64);
    assert_eq!(report.bytes_saved, 0);
    assert_eq!(report.unique_codepoints, 7);
    assert_eq!(report.mapped_glyphs, 3);
    assert_eq!(report.total_glyphs, 12);
    assert!(report
        .fallback_reason
        .as_deref()
        .unwrap_or("")
        .contains("CFF/OTF"));
}

#[test]
fn inspect_or_subset_font_file_with_bytes_returns_payload_only_for_smaller_ttf() {
    let dir = TempDirGuard::new("test");

    let ttf_path = dir.path().join("synthetic.ttf");
    let ttf = build_synthetic_ttf(true);
    std::fs::write(&ttf_path, &ttf).unwrap();
    let (ttf_report, ttf_payload) =
        inspect_or_subset_font_file_with_bytes(&ttf_path, &["A中"]).expect("ttf with bytes");
    assert!(ttf_report.subset_applied);
    assert!(ttf_report.bytes_saved > 0);
    let subset_bytes = ttf_payload.expect("smaller ttf must return Some(subset_bytes)");
    assert!(!subset_bytes.is_empty());
    assert!(subset_bytes.len() < ttf.len());

    let otf_path = dir.path().join("synthetic.otf");
    let otf = build_synthetic_otf();
    std::fs::write(&otf_path, &otf).unwrap();
    let (otf_report, otf_payload) =
        inspect_or_subset_font_file_with_bytes(&otf_path, &["A中"]).expect("otf with bytes");
    assert!(!otf_report.subset_applied);
    assert_eq!(otf_report.bytes_saved, 0);
    assert!(otf_payload.is_none());
}

#[test]
fn primitives_and_sfnt_directory_reject_truncated_ttcf_and_oob_tables() {
    assert!(read_u16(&[1], 0).unwrap_err().contains("read_u16 OOB"));
    assert!(read_i16(&[1], 0).unwrap_err().contains("read_i16 OOB"));
    assert!(read_u32(&[1, 2, 3], 0)
        .unwrap_err()
        .contains("read_u32 OOB"));

    assert!(parse_sfnt_directory(&[0; 11]).is_err_and(|e| e.contains("header truncated")));

    let mut ttcf = vec![0u8; 12];
    ttcf[0..4].copy_from_slice(b"ttcf");
    assert!(parse_sfnt_directory(&ttcf).is_err_and(|e| e.contains("ttcf")));

    let mut dir_oob = vec![0u8; 12];
    dir_oob[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    dir_oob[4..6].copy_from_slice(&2u16.to_be_bytes());
    assert!(parse_sfnt_directory(&dir_oob).is_err_and(|e| e.contains("directory exceeds")));

    let mut table_oob = vec![0u8; 28];
    table_oob[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    table_oob[4..6].copy_from_slice(&1u16.to_be_bytes());
    table_oob[12..16].copy_from_slice(b"head");
    table_oob[20..24].copy_from_slice(&u32::MAX.to_be_bytes());
    table_oob[24..28].copy_from_slice(&1u32.to_be_bytes());
    assert!(parse_sfnt_directory(&table_oob).is_err_and(|e| e.contains("out of bounds")));

    assert_eq!(cmap_priority(3, 10), 0);
    assert_eq!(cmap_priority(0, 4), 1);
    assert_eq!(cmap_priority(0, 6), 1);
    assert_eq!(cmap_priority(3, 1), 2);
    assert_eq!(cmap_priority(0, 3), 3);
    assert_eq!(cmap_priority(0, 0), 4);
    assert_eq!(cmap_priority(1, 0), 5);
}

#[test]
fn cmap_format4_format12_and_resolver_cover_range_offset_and_error_branches() {
    assert_eq!(lookup_cmap_format4(&[0u8; 15], 0x41).unwrap(), 0);
    assert_eq!(lookup_cmap_format4(&[0u8; 32], 0x1_0000).unwrap(), 0);

    let mut bad_seg = vec![0u8; 16];
    bad_seg[6..8].copy_from_slice(&0u16.to_be_bytes());
    assert!(lookup_cmap_format4(&bad_seg, 0x41)
        .unwrap_err()
        .contains("segCountX2"));
    bad_seg[6..8].copy_from_slice(&3u16.to_be_bytes());
    assert!(lookup_cmap_format4(&bad_seg, 0x41)
        .unwrap_err()
        .contains("segCountX2"));

    let mut trunc_seg = vec![0u8; 16];
    trunc_seg[6..8].copy_from_slice(&2u16.to_be_bytes());
    assert!(lookup_cmap_format4(&trunc_seg, 0x41)
        .unwrap_err()
        .contains("segment arrays truncated"));

    // Format 4 with no 0xFFFF sentinel exercises lo >= seg_count.
    let mut no_sentinel = vec![0u8; 24];
    no_sentinel[0..2].copy_from_slice(&4u16.to_be_bytes());
    no_sentinel[6..8].copy_from_slice(&2u16.to_be_bytes());
    no_sentinel[14..16].copy_from_slice(&0x0041u16.to_be_bytes());
    no_sentinel[18..20].copy_from_slice(&0x0041u16.to_be_bytes());
    assert_eq!(lookup_cmap_format4(&no_sentinel, 0x0042).unwrap(), 0);

    // Format 4 with non-zero idRangeOffset pointing to glyphIdArray.
    let mut f4_range = Vec::new();
    for w in [
        4u16, 38, 0, 4, 0, 0, 0, // header (14 bytes)
        0x0043, 0xFFFF, // endCode
        0,      // reservedPad
        0x0041, 0xFFFF, // startCode
        10, 1, // idDelta
        4, 0, // idRangeOffset
        5, 0, 9, // glyphIdArray
    ] {
        f4_range.extend_from_slice(&w.to_be_bytes());
    }
    assert_eq!(lookup_cmap_format4(&f4_range, 0x0020).unwrap(), 0);
    assert_eq!(lookup_cmap_format4(&f4_range, 0x0041).unwrap(), 15);
    assert_eq!(lookup_cmap_format4(&f4_range, 0x0042).unwrap(), 0);
    assert_eq!(lookup_cmap_format4(&f4_range, 0x0043).unwrap(), 19);
    assert_eq!(lookup_cmap_format4(&f4_range, 0x0044).unwrap(), 0);

    let mut f4_oob = f4_range.clone();
    f4_oob[28..30].copy_from_slice(&0xFFFEu16.to_be_bytes());
    assert!(lookup_cmap_format4(&f4_oob, 0x0041)
        .unwrap_err()
        .contains("read_u16 OOB"));

    // Format 12 edge cases.
    assert!(lookup_cmap_format12(&[0u8; 15], 0x41)
        .unwrap_err()
        .contains("header truncated"));
    let mut f12_trunc = vec![0u8; 16];
    f12_trunc[12..16].copy_from_slice(&2u32.to_be_bytes());
    assert!(lookup_cmap_format12(&f12_trunc, 0x41)
        .unwrap_err()
        .contains("groups truncated"));

    let mut f12 = Vec::new();
    f12.extend_from_slice(&12u16.to_be_bytes());
    f12.extend_from_slice(&0u16.to_be_bytes());
    f12.extend_from_slice(&40u32.to_be_bytes());
    f12.extend_from_slice(&0u32.to_be_bytes());
    f12.extend_from_slice(&2u32.to_be_bytes());
    for v in [0x1_0000u32, 0x1_0002, 10, 0x1_F600, 0x1_F600, 70_000] {
        f12.extend_from_slice(&v.to_be_bytes());
    }
    assert_eq!(lookup_cmap_format12(&f12, 0x0050).unwrap(), 0);
    assert_eq!(lookup_cmap_format12(&f12, 0x1_0001).unwrap(), 11);
    assert_eq!(lookup_cmap_format12(&f12, 0x1_0003).unwrap(), 0);
    assert_eq!(lookup_cmap_format12(&f12, 0x1_F600).unwrap(), 0);

    let mut f12_overflow = Vec::new();
    f12_overflow.extend_from_slice(&12u16.to_be_bytes());
    f12_overflow.extend_from_slice(&0u16.to_be_bytes());
    f12_overflow.extend_from_slice(&28u32.to_be_bytes());
    f12_overflow.extend_from_slice(&0u32.to_be_bytes());
    f12_overflow.extend_from_slice(&1u32.to_be_bytes());
    for v in [0x1_0000u32, 0x1_0002, u32::MAX] {
        f12_overflow.extend_from_slice(&v.to_be_bytes());
    }
    assert!(lookup_cmap_format12(&f12_overflow, 0x1_0001)
        .unwrap_err()
        .contains("gid overflow"));

    // resolve_cmap_glyphs edge cases: truncated, bad dir, OOB sub_off, unknown format 6,
    // f12 returning 0 falling back to f4, and gid >= num_glyphs filtered.
    assert!(resolve_cmap_glyphs(&[0; 3], 10, &[0x41])
        .unwrap_err()
        .contains("truncated"));
    let mut cmap_bad_dir = vec![0u8; 4];
    cmap_bad_dir[2..4].copy_from_slice(&2u16.to_be_bytes());
    assert!(resolve_cmap_glyphs(&cmap_bad_dir, 10, &[0x41])
        .unwrap_err()
        .contains("directory truncated"));

    let mut f6 = vec![0u8; 10];
    f6[0..2].copy_from_slice(&6u16.to_be_bytes());
    let base_cmap = build_synthetic_cmap(&[(0x0041, 1), (0x0042, 99)], &[(0x1_F600, 2)]);
    let mut mixed_cmap = Vec::new();
    let num_subs = 4u16; // f4, f12, f6, oob
    mixed_cmap.extend_from_slice(&0u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&num_subs.to_be_bytes());
    let f4_off = 4 + num_subs as usize * 8;
    let f4_len = read_u16(&base_cmap, 20 + 2).unwrap() as usize;
    let f12_off = f4_off + f4_len;
    let f12_len = 28usize;
    let f6_off = f12_off + f12_len;
    // Copy f4 and f12 records from base_cmap (which starts with 2 records of 8 bytes).
    mixed_cmap.extend_from_slice(&3u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&1u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&(f4_off as u32).to_be_bytes());
    mixed_cmap.extend_from_slice(&0u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&4u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&(f12_off as u32).to_be_bytes());
    mixed_cmap.extend_from_slice(&1u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&0u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&(f6_off as u32).to_be_bytes());
    mixed_cmap.extend_from_slice(&0u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&3u16.to_be_bytes());
    mixed_cmap.extend_from_slice(&9999u32.to_be_bytes());
    mixed_cmap.extend_from_slice(&base_cmap[20..20 + f4_len + f12_len]);
    mixed_cmap.extend_from_slice(&f6);

    let resolved = resolve_cmap_glyphs(&mixed_cmap, 5, &[0x0041, 0x0042, 0x1_F600]).unwrap();
    assert_eq!(resolved, BTreeSet::from([1, 2]));
}

#[test]
fn loca_composite_glyphs_and_assemble_sfnt_cover_edge_cases() {
    assert!(parse_loca_offsets(&[0u8; 2], 1, true, 100)
        .unwrap_err()
        .contains("too short"));
    // Decreasing short loca offsets.
    let mut dec_loca = Vec::new();
    for v in [4u16, 2] {
        dec_loca.extend_from_slice(&v.to_be_bytes());
    }
    assert!(parse_loca_offsets(&dec_loca, 1, true, 100)
        .unwrap_err()
        .contains("invalid or exceed"));
    // Exceeds glyf length.
    let mut over_loca = Vec::new();
    for v in [0u32, 200] {
        over_loca.extend_from_slice(&v.to_be_bytes());
    }
    assert!(parse_loca_offsets(&over_loca, 1, false, 100)
        .unwrap_err()
        .contains("invalid or exceed"));

    // Composite glyph covering flags 0x0001, 0x0008, 0x0040, 0x0080, 0x0020 and out-of-range gid.
    let mut glyf = Vec::new();
    let mut offs = Vec::new();
    // GID 0: short glyph (< 10 bytes)
    offs.push(glyf.len());
    glyf.extend_from_slice(&[0u8; 6]);
    // GID 1: simple glyph
    offs.push(glyf.len());
    glyf.extend_from_slice(&simple_glyph_bytes(12, 0x11));
    // GID 2: composite referencing 3, 4, 5, and out-of-range 99
    offs.push(glyf.len());
    for v in [-1i16, 0, 0, 100, 100] {
        glyf.extend_from_slice(&v.to_be_bytes());
    }
    // Component -> 3: MORE_COMPONENTS | ARG_1_AND_2_ARE_WORDS | WE_HAVE_A_SCALE
    glyf.extend_from_slice(&(0x0020u16 | 0x0001 | 0x0008).to_be_bytes());
    glyf.extend_from_slice(&3u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 6]);
    // Component -> 4: MORE_COMPONENTS | WE_HAVE_AN_X_AND_Y_SCALE
    glyf.extend_from_slice(&(0x0020u16 | 0x0040).to_be_bytes());
    glyf.extend_from_slice(&4u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 6]);
    // Component -> 5: MORE_COMPONENTS | WE_HAVE_A_TWO_BY_TWO
    glyf.extend_from_slice(&(0x0020u16 | 0x0080).to_be_bytes());
    glyf.extend_from_slice(&5u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 10]);
    // Component -> 99 (>= num_glyphs=6): final component
    glyf.extend_from_slice(&0x0000u16.to_be_bytes());
    glyf.extend_from_slice(&99u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 2]);
    // GIDs 3, 4, 5: empty/simple
    for _ in 3..=5 {
        offs.push(glyf.len());
        glyf.extend_from_slice(&simple_glyph_bytes(12, 0x22));
    }
    offs.push(glyf.len());

    let mut retained = BTreeSet::from([0u16, 1, 2, 10]);
    expand_composite_glyphs(&glyf, &offs, &mut retained, 6).expect("composite expand");
    assert_eq!(retained, BTreeSet::from([0, 1, 2, 3, 4, 5, 10]));

    // Truncated composite glyph.
    let mut trunc_glyf = Vec::new();
    for v in [-1i16, 0, 0, 100, 100] {
        trunc_glyf.extend_from_slice(&v.to_be_bytes());
    }
    trunc_glyf.extend_from_slice(&0x0080u16.to_be_bytes());
    trunc_glyf.extend_from_slice(&0u16.to_be_bytes());
    trunc_glyf.extend_from_slice(&[0u8; 2]);
    let mut ret_trunc = BTreeSet::from([0u16]);
    assert!(
        expand_composite_glyphs(&trunc_glyf, &[0, trunc_glyf.len()], &mut ret_trunc, 1)
            .unwrap_err()
            .contains("composite glyph 0 truncated")
    );

    // assemble_sfnt with 0 tables, short head (<12), and non-4-byte-aligned table padding.
    let empty_sfnt = assemble_sfnt(0x0001_0000, vec![]);
    assert_eq!(empty_sfnt.len(), 12);
    assert_eq!(read_u16(&empty_sfnt, 4).unwrap(), 0);

    let padded = assemble_sfnt(
        0x0001_0000,
        vec![(*b"head", vec![1, 2, 3, 4, 5]), (*b"test", vec![9, 8, 7])],
    );
    assert_eq!(padded.len() % 4, 0);
}

#[test]
fn subset_ttf_and_inspect_font_cover_missing_tables_non_shrinking_and_io_errors() {
    let otf = build_synthetic_otf();
    assert!(subset_ttf_font_bytes(&otf, &["A"]).is_err_and(|e| e.contains("CFF/OTF (OTTO)")));

    let valid_head = {
        let mut h = vec![0u8; 54];
        h[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        h
    };
    let valid_maxp = {
        let mut m = vec![0u8; 6];
        m[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        m
    };
    let empty_cmap = vec![0u8; 4];

    for missing in ["head", "maxp", "cmap", "loca", "glyf"] {
        let mut tables = vec![
            (*b"head", valid_head.clone()),
            (*b"maxp", valid_maxp.clone()),
            (*b"cmap", empty_cmap.clone()),
            (*b"loca", vec![0u8; 2]),
            (*b"glyf", vec![]),
        ];
        tables.retain(|(tag, _)| tag != missing.as_bytes());
        let font = assemble_sfnt(0x0001_0000, tables);
        assert!(subset_ttf_font_bytes(&font, &["A"])
            .is_err_and(|e| e.contains(&format!("Missing {missing}"))));
    }

    let trunc_head = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"head", vec![0u8; 20]),
            (*b"maxp", valid_maxp.clone()),
            (*b"cmap", empty_cmap.clone()),
            (*b"loca", vec![0u8; 2]),
            (*b"glyf", vec![]),
        ],
    );
    assert!(subset_ttf_font_bytes(&trunc_head, &["A"])
        .is_err_and(|e| e.contains("head or maxp table truncated")));

    let mut bad_loc_head = valid_head.clone();
    bad_loc_head[50..52].copy_from_slice(&2i16.to_be_bytes());
    let bad_loc = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"head", bad_loc_head),
            (*b"maxp", valid_maxp.clone()),
            (*b"cmap", empty_cmap.clone()),
            (*b"loca", vec![0u8; 2]),
            (*b"glyf", vec![]),
        ],
    );
    assert!(subset_ttf_font_bytes(&bad_loc, &["A"])
        .is_err_and(|e| e.contains("Unsupported head.indexToLocFormat=2")));

    // num_glyphs == 0 succeeds cleanly with empty retained set.
    let zero_glyph = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"head", valid_head.clone()),
            (*b"maxp", valid_maxp),
            (*b"cmap", empty_cmap.clone()),
            (*b"loca", vec![0u8; 2]),
            (*b"glyf", vec![]),
        ],
    );
    let zero_out = subset_ttf_font_bytes(&zero_glyph, &["A"]).expect("zero glyphs");
    assert_eq!(zero_out.report.retained_glyphs, 0);
    assert_eq!(zero_out.report.total_glyphs, 0);

    // Non-4-byte-aligned retained glyph pads output glyf and non-shrinking TTF returns None.
    let mut g14 = vec![0u8; 14];
    g14[0..2].copy_from_slice(&1i16.to_be_bytes());
    let mut tiny_maxp = vec![0u8; 6];
    tiny_maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    tiny_maxp[4..6].copy_from_slice(&2u16.to_be_bytes());
    let mut tiny_loca = Vec::new();
    for off in [0u16, 7, 14] {
        tiny_loca.extend_from_slice(&off.to_be_bytes());
    }
    let tiny_glyf = [g14.as_slice(), g14.as_slice()].concat();
    let tiny_cmap = build_synthetic_cmap(&[(0x0041, 1)], &[]);
    let tiny_ttf = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"head", valid_head.clone()),
            (*b"maxp", tiny_maxp),
            (*b"cmap", tiny_cmap),
            (*b"loca", tiny_loca),
            (*b"glyf", tiny_glyf),
        ],
    );
    let (tiny_report, tiny_payload) =
        inspect_or_subset_font_bytes_with_bytes(&tiny_ttf, &["A"]).expect("tiny ttf");
    assert!(!tiny_report.subset_applied);
    assert_eq!(tiny_report.bytes_saved, 0);
    assert!(tiny_payload.is_none());
    assert!(tiny_report
        .fallback_reason
        .as_deref()
        .unwrap_or("")
        .contains("not smaller"));

    // CFF/OTF missing maxp, missing cmap, and truncated maxp.
    let otf_no_maxp = assemble_sfnt(
        SFNT_TAG_OTTO,
        vec![(*b"CFF ", vec![0; 4]), (*b"cmap", empty_cmap.clone())],
    );
    assert!(
        inspect_or_subset_font_bytes_with_bytes(&otf_no_maxp, &["A"])
            .unwrap_err()
            .contains("Missing maxp")
    );
    let otf_no_cmap = assemble_sfnt(
        SFNT_TAG_OTTO,
        vec![(*b"CFF ", vec![0; 4]), (*b"maxp", vec![0; 6])],
    );
    assert!(
        inspect_or_subset_font_bytes_with_bytes(&otf_no_cmap, &["A"])
            .unwrap_err()
            .contains("Missing cmap")
    );
    let otf_trunc_maxp = assemble_sfnt(
        SFNT_TAG_OTTO,
        vec![
            (*b"CFF ", vec![0; 4]),
            (*b"maxp", vec![0; 4]),
            (*b"cmap", empty_cmap),
        ],
    );
    assert!(
        inspect_or_subset_font_bytes_with_bytes(&otf_trunc_maxp, &["A"])
            .unwrap_err()
            .contains("maxp table truncated")
    );

    // inspect_or_subset_font_file happy path and missing file error.
    let dir = TempDirGuard::new("file-api");
    let missing = dir.path().join("does-not-exist.ttf");
    let err = inspect_or_subset_font_file(&missing, &["A"]).unwrap_err();
    assert!(err.contains("read font '") && err.contains("' failed: "));

    let ttf_path = dir.path().join("ok.ttf");
    std::fs::write(&ttf_path, build_synthetic_ttf(true)).unwrap();
    let report = inspect_or_subset_font_file(&ttf_path, &["A"]).expect("file report");
    assert!(report.subset_applied);
}

#[test]
fn w3c4_composite_cycle_truncated_maxp_and_cff2_variants() {
    // Shared/cyclic composite component hits `retained.insert(comp_gid) == false`.
    let mut glyf = Vec::new();
    let mut offs = Vec::new();
    // GID 0: composite referencing 1 (MORE_COMPONENTS) then 1 again (final).
    offs.push(glyf.len());
    for v in [-1i16, 0, 0, 100, 100] {
        glyf.extend_from_slice(&v.to_be_bytes());
    }
    glyf.extend_from_slice(&0x0020u16.to_be_bytes());
    glyf.extend_from_slice(&1u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 2]);
    glyf.extend_from_slice(&0x0000u16.to_be_bytes());
    glyf.extend_from_slice(&1u16.to_be_bytes());
    glyf.extend_from_slice(&[0u8; 2]);
    // GID 1: simple glyph.
    offs.push(glyf.len());
    glyf.extend_from_slice(&simple_glyph_bytes(12, 0x33));
    offs.push(glyf.len());

    let mut retained = BTreeSet::from([0u16]);
    expand_composite_glyphs(&glyf, &offs, &mut retained, 2).expect("shared component ok");
    assert_eq!(retained, BTreeSet::from([0, 1]));

    // Valid head + truncated maxp (<6 bytes).
    let mut valid_head = vec![0u8; 54];
    valid_head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    let empty_cmap = vec![0u8; 4];
    let trunc_maxp = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"head", valid_head),
            (*b"maxp", vec![0u8; 4]),
            (*b"cmap", empty_cmap.clone()),
            (*b"loca", vec![0u8; 2]),
            (*b"glyf", vec![]),
        ],
    );
    assert!(subset_ttf_font_bytes(&trunc_maxp, &["A"])
        .expect_err("truncated maxp must err")
        .contains("head or maxp table truncated"));

    // CFF2 table present even with TrueType version + glyf falls back to cff_otf telemetry.
    let mut maxp6 = vec![0u8; 6];
    maxp6[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp6[4..6].copy_from_slice(&2u16.to_be_bytes());
    let cff2_font = assemble_sfnt(
        0x0001_0000,
        vec![
            (*b"CFF2", vec![2, 0, 5, 0, 0]),
            (*b"glyf", vec![]),
            (*b"maxp", maxp6.clone()),
            (*b"cmap", empty_cmap.clone()),
        ],
    );
    let (rep_cff2, payload_cff2) =
        inspect_or_subset_font_bytes_with_bytes(&cff2_font, &["A"]).expect("cff2 telemetry");
    assert_eq!(rep_cff2.outline_format, "cff_otf");
    assert!(payload_cff2.is_none());

    // Missing `glyf` table with TrueType version also falls back to cff_otf telemetry.
    let no_glyf_font = assemble_sfnt(0x0001_0000, vec![(*b"maxp", maxp6), (*b"cmap", empty_cmap)]);
    let (rep_no_glyf, payload_no_glyf) =
        inspect_or_subset_font_bytes_with_bytes(&no_glyf_font, &["A"]).expect("no glyf telemetry");
    assert_eq!(rep_no_glyf.outline_format, "cff_otf");
    assert!(payload_no_glyf.is_none());
}
