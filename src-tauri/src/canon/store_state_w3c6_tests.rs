// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c6_readers_propagate_missing_data_column_errors() {
    let missing = RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            "other",
            DataType::Utf8,
            false,
        )])),
        vec![Arc::new(StringArray::from(vec!["x"]))],
    )
    .expect("batch without data column");

    assert!(read_edges(std::slice::from_ref(&missing))
        .unwrap_err()
        .contains("missing data column"));
    assert!(read_episodes(std::slice::from_ref(&missing))
        .unwrap_err()
        .contains("missing data column"));
    assert!(read_events(&[missing])
        .unwrap_err()
        .contains("missing data column"));
}
