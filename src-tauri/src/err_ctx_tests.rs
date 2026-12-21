// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;
use std::sync::Arc;

#[test]
fn result_ctx_ext_preserves_ok_and_formats_errors() {
    let path = PathBuf::from("demo.txt");
    let tag = "stage-1";

    assert_eq!(Ok::<i32, &str>(42).ctx("prefix"), Ok(42));
    assert_eq!(
        Ok::<i32, &str>(42).ctx_fmt(format_args!("op {tag}")),
        Ok(42)
    );
    assert_eq!(Ok::<i32, &str>(42).ctx_sep("prefix", "："), Ok(42));
    assert_eq!(
        Ok::<i32, &str>(42).ctx_sep_fmt(format_args!("步骤 {tag}"), "："),
        Ok(42)
    );
    assert_eq!(Ok::<i32, &str>(42).ctx_path("read", &path), Ok(42));
    assert_eq!(Ok::<i32, &str>(42).ctx_quoted("load", "item"), Ok(42));
    assert_eq!(Ok::<i32, &str>(42).ctx_quoted_path("open", &path), Ok(42));
    assert_eq!(Ok::<i32, &str>(42).ctx_str(), Ok(42));

    assert_eq!(
        Err::<i32, &str>("boom").ctx("op failed"),
        Err("op failed: boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_fmt(format_args!("op {tag}")),
        Err("op stage-1: boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_sep("操作失败", "："),
        Err("操作失败：boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_sep_fmt(format_args!("步骤 {tag}"), "："),
        Err("步骤 stage-1：boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_path("open", &path),
        Err("open demo.txt: boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_quoted("load", "cfg"),
        Err("load 'cfg': boom".to_string())
    );
    assert_eq!(
        Err::<i32, &str>("boom").ctx_quoted_path("open", &path),
        Err("open 'demo.txt': boom".to_string())
    );
    assert_eq!(Err::<i32, &str>("boom").ctx_str(), Err("boom".to_string()));
}

#[test]
fn option_ctx_ext_handles_some_and_none() {
    let field = "token";
    assert_eq!(Some(7).ok_or_msg("missing"), Ok(7));
    assert_eq!(None::<i32>.ok_or_msg("missing"), Err("missing".to_string()));
    assert_eq!(Some(9).ok_or_fmt(format_args!("missing {field}")), Ok(9));
    assert_eq!(
        None::<i32>.ok_or_fmt(format_args!("missing {field}")),
        Err("missing token".to_string())
    );
}

#[test]
fn lock_helpers_cover_unpoisoned_and_poisoned_states() {
    let mutex = Arc::new(Mutex::new(10));
    assert_eq!(*lock_recover(&mutex), 10);
    let m_clone = Arc::clone(&mutex);
    let _ = std::panic::catch_unwind(move || {
        let mut g = lock_recover(&m_clone);
        *g = 20;
        panic!("poison mutex");
    });
    assert_eq!(*lock_recover(&mutex), 20);

    let rw = Arc::new(RwLock::new(30));
    assert_eq!(*rwlock_read_recover(&rw), 30);
    *rwlock_write_recover(&rw) = 31;
    assert_eq!(*rwlock_read_recover(&rw), 31);
    let rw_clone = Arc::clone(&rw);
    let _ = std::panic::catch_unwind(move || {
        let mut g = rwlock_write_recover(&rw_clone);
        *g = 40;
        panic!("poison rwlock");
    });
    assert_eq!(*rwlock_read_recover(&rw), 40);
    *rwlock_write_recover(&rw) = 41;
    assert_eq!(*rwlock_read_recover(&rw), 41);
}

#[test]
fn dyn_write_seek_and_read_seek_forward_io() {
    use std::io::{Cursor, Read, Seek, SeekFrom, Write};

    let mut cursor = Cursor::new(Vec::<u8>::new());
    {
        let mut writer = DynWriteSeek(&mut cursor);
        assert_eq!(writer.write(b"hello ").unwrap(), 6);
        writer.write_all(b"world").unwrap();
        writer.flush().unwrap();
        assert_eq!(writer.seek(SeekFrom::Start(0)).unwrap(), 0);
    }

    let mut reader = DynReadSeek(&mut cursor);
    let mut out = String::new();
    reader.read_to_string(&mut out).unwrap();
    assert_eq!(out, "hello world");
    assert_eq!(reader.seek(SeekFrom::Start(6)).unwrap(), 6);
    let mut tail = [0u8; 5];
    assert_eq!(reader.read(&mut tail).unwrap(), 5);
    assert_eq!(&tail, b"world");
}
