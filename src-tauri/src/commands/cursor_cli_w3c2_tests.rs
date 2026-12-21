// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c2_installed_proxy_version_validates_package_name_and_version() {
    let dir = std::env::temp_dir().join(format!(
        "nb-cursor-ver-w3c2-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let pkg_dir = dir.join("node_modules/cursor-api-proxy");
    std::fs::create_dir_all(&pkg_dir).unwrap();
    let bin = dir.join("cursor-api-proxy");
    std::fs::write(&bin, b"stub").unwrap();

    // Wrong package name -> None
    std::fs::write(
        pkg_dir.join("package.json"),
        r#"{"name":"other","version":"1.0.0"}"#,
    )
    .unwrap();
    assert_eq!(installed_proxy_version(&bin), None);

    // Missing version -> None
    std::fs::write(
        pkg_dir.join("package.json"),
        r#"{"name":"cursor-api-proxy"}"#,
    )
    .unwrap();
    assert_eq!(installed_proxy_version(&bin), None);

    // Valid -> Some("1.7.0")
    std::fs::write(
        pkg_dir.join("package.json"),
        r#"{"name":"cursor-api-proxy","version":"1.7.0"}"#,
    )
    .unwrap();
    assert_eq!(installed_proxy_version(&bin).as_deref(), Some("1.7.0"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn w3c2_http_get_status_errors_and_cursor_proxy_ensure_with() {
    let _port_guard = super::tests::TEST_PORT_LOCK.lock().await;
    // 1) Refused connection error
    let unused_port = allocate_proxy_port().unwrap();
    let unused_base = base_url_for_port(unused_port);
    let _ = http_get_status(&unused_base, "health").await;

    // 2) Malformed HTTP response
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_port = listener.local_addr().unwrap().port();
    let bad_srv = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let _ = sock.write_all(b"NOT_HTTP\r\n\r\n").await;
        let _ = sock.shutdown().await;
    });
    let bad_err = http_get_status(&base_url_for_port(bad_port), "/health")
        .await
        .unwrap_err();
    assert!(
        bad_err.contains("unexpected health response"),
        "got: {bad_err}"
    );
    bad_srv.await.unwrap();

    // 3) cursor_proxy_ensure_with timeout path with fast short-lived child
    let state = CursorProxyState::default();
    let err = cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_| async {
            #[cfg(unix)]
            {
                let mut cmd = Command::new("/bin/sh");
                cmd.args(["-c", "exec sleep 10"]);
                cmd.kill_on_drop(true).spawn().map_err(|e| e.to_string())
            }
            #[cfg(windows)]
            {
                let mut cmd = Command::new("cmd.exe");
                cmd.args(["/C", "exit 0"]);
                cmd.kill_on_drop(true).spawn().map_err(|e| e.to_string())
            }
        },
        Duration::from_millis(80),
        Duration::from_millis(20),
    )
    .await
    .err()
    .expect("expected not-ready error");
    assert!(err.contains("did not become ready"), "got: {err}");

    // 4) cursor_proxy_ensure_with reuses healthy existing child & handles force_restart
    let ok_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ok_port = ok_listener.local_addr().unwrap().port();
    let ok_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = ok_listener.accept().await else {
                break;
            };
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
            let _ = sock.shutdown().await;
        }
    });
    let live_child = {
        #[cfg(unix)]
        {
            Command::new("/bin/sh")
                .args(["-c", "exec sleep 10"])
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        }
        #[cfg(windows)]
        {
            Command::new("powershell.exe")
                .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 10"])
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        }
    };
    {
        let mut guard = state.managed.lock().await;
        guard.child = Some(live_child);
        guard.base_url = Some(base_url_for_port(ok_port));
    }
    let reused = cursor_proxy_ensure_with(
        &state,
        Some(false),
        |_| async { Err("spawn must not be called when reusing healthy proxy".to_string()) },
        Duration::from_millis(100),
        Duration::from_millis(20),
    )
    .await
    .expect("reused healthy child");
    assert!(reused.healthy);
    assert!(reused.managed);

    // Force restart cleans up previous healthy child and invokes spawn_fn
    let forced = cursor_proxy_ensure_with(
        &state,
        Some(true),
        |_| async { Err("forced-spawn-reached".to_string()) },
        Duration::from_millis(50),
        Duration::from_millis(20),
    )
    .await
    .err()
    .expect("expected forced-spawn error");
    assert_eq!(forced, "forced-spawn-reached");

    state.stop_sync();
    ok_srv.abort();
}
