// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn dir_size_sums_files_and_nested_directories_and_handles_missing() {
    let root = std::env::temp_dir().join(format!(
        "nb-store-migrate-test-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let missing = root.join("nope");
    assert_eq!(dir_size(&missing), 0);

    let nested = root.join("sub");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(root.join("a.bin"), [1u8, 2, 3]).unwrap();
    std::fs::write(nested.join("b.bin"), [4u8, 5, 6, 7, 8]).unwrap();

    assert_eq!(dir_size(&root.join("a.bin")), 3);
    assert_eq!(dir_size(&root), 8);

    let _ = std::fs::remove_dir_all(&root);
}
