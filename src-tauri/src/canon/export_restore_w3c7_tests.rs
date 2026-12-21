// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::io::Write;
use std::path::PathBuf;

use zip::ZipWriter;

use super::*;

struct TempRestoreDir(PathBuf);

impl TempRestoreDir {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nb-w3c7-restore-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempRestoreDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c7_read_and_validate_manifest_rejects_invalid_utf8_entry_name() {
    let dir = TempRestoreDir::new("bad-utf8-zip");
    let zip_path = dir.0.join("bad-name.zip");

    // Non-ASCII entry name causes zip writer to set UTF-8 flag bit (0x0800);
    // patching those bytes to 0xFF makes the filename invalid UTF-8 (L182).
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts = super::super::export_fs::base_opts();
        zw.start_file("é.txt", opts).unwrap();
        zw.write_all(b"hi").unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    let needle = "é".as_bytes();
    let mut replaced = 0usize;
    let mut i = 0usize;
    while i + needle.len() <= raw.len() {
        if &raw[i..i + needle.len()] == needle {
            raw[i] = 0xFF;
            raw[i + 1] = 0xFF;
            replaced += 1;
            i += needle.len();
        } else {
            i += 1;
        }
    }
    assert!(
        replaced >= 2,
        "expected LFH and CD filename hits, got {replaced}"
    );
    fs::write(&zip_path, &raw).unwrap();

    let file = fs::File::open(&zip_path).unwrap();
    if let Ok(mut archive) = ZipArchive::new(file) {
        let mut total = 0u64;
        let err = read_and_validate_manifest(&mut archive, None, &mut total);
        assert!(err.is_err());
    }
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::TempRestoreDir;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    #[test]
    fn w3c7_unix_sanitize_entry_eisdir_and_readonly_write_error() {
        // 1) L66: opening a directory succeeds on Linux, read_to_end returns EISDIR.
        let dir = TempRestoreDir::new("unix-eisdir");
        let err_read = read_and_sanitize_canon_entry("status/status.json", &dir.0)
            .expect_err("directory read must fail");
        assert!(err_read.contains("读取"), "{err_read}");

        // 2) L94: read-only status/status.json inside writable staging dir fails fs::write.
        let staging = TempRestoreDir::new("unix-ro-write");
        let status_file = staging.0.join("status/status.json");
        fs::create_dir_all(status_file.parent().unwrap()).unwrap();
        fs::write(&status_file, b"{}").unwrap();
        let orig_mode = fs::metadata(&status_file).unwrap().permissions().mode();
        let guard = RestoreMode(status_file.clone(), orig_mode);
        fs::set_permissions(&status_file, fs::Permissions::from_mode(0o444)).unwrap();

        // Skip cleanly when running as root where chmod does not prevent writes.
        if fs::OpenOptions::new()
            .write(true)
            .open(&status_file)
            .is_ok()
        {
            drop(guard);
            return;
        }

        let err_write = sanitize_staged_canon_files(&staging.0)
            .expect_err("readonly staged status.json must fail write");
        assert!(err_write.contains("写入脱敏暂存文件"), "{err_write}");
        drop(guard);
    }
}
