//! SEC-PATH-SSRF integration verification:
//! - Blocked private/reserved/CGNAT/ULA/link-local/IPv4-mapped IP CIDRs
//! - Anti-DNS-rebinding via pre-resolution validation and `resolve_to_addrs`
//! - Anti-redirect SSRF via manual Location validation and zero auto-follow
//! - `safe_fetch_web_page` command fail-closed URL rejections
//! - `commands::fs` symlink / Windows directory junction rejections under both
//!   active `agent_gate` project root and `std::env::temp_dir()`

use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use niko_buddy_lib::agent_gate;
use niko_buddy_lib::commands::fs::{
    do_copy_directory, do_copy_file, do_create_directory, do_delete_file, do_file_exists,
    do_list_directory, do_path_is_directory, do_read_file, do_write_file, do_write_file_atomic,
    grant_fs_scope_dir_for_test, register_fs_scope_project_root_for_test,
};
use niko_buddy_lib::commands::web_fetch::{
    fetch_public_web_page_with_resolver, is_blocked_ip, safe_fetch_web_page,
    validate_public_web_url, validate_redirect_location,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct TempDirGuard {
    junctions: Vec<PathBuf>,
    root: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-sec-path-ssrf-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        Self {
            junctions: Vec::new(),
            root,
        }
    }

    fn path(&self) -> &Path {
        &self.root
    }

    fn track_link(&mut self, link: PathBuf) {
        self.junctions.push(link);
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for j in self.junctions.iter().rev() {
            let _ = fs::remove_dir(j);
            let _ = fs::remove_file(j);
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn create_dir_link(guard: &mut TempDirGuard, link: &Path, target: &Path) {
    guard.track_link(link.to_path_buf());
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .expect("spawn cmd mklink /J");
        assert!(status.success(), "mklink /J failed: {status}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).expect("unix symlink_dir");
    }
}

#[test]
fn ssrf_ip_filter_blocks_all_11_cidrs_and_allows_public_ips() {
    let blocked = [
        "10.0.0.1",
        "10.255.255.254",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.0.1",
        "192.168.1.254",
        "127.0.0.1",
        "127.255.255.1",
        "169.254.0.1",
        "169.254.169.254",
        "100.64.0.1",
        "100.127.255.254",
        "0.0.0.0",
        "0.10.20.30",
        "::1",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "febf::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:8.8.8.8",
        "64:ff9b::127.0.0.1",
        "64:ff9b::8.8.8.8",
        "64:ff9b:1::1",
        "2002:7f00:1::1",
        "2001:0:4136:e378:8000:63bf:3fff:fdd2",
        "::ffff:0:127.0.0.1",
        "100::1",
    ];
    for raw in blocked {
        let ip: IpAddr = raw.parse().unwrap();
        assert!(is_blocked_ip(ip), "expected blocked CIDR IP: {raw}");
    }

    let allowed = [
        "1.1.1.1",
        "8.8.8.8",
        "93.184.216.34",
        "100.63.255.254",
        "100.128.0.1",
        "2606:4700:4700::1111",
    ];
    for raw in allowed {
        let ip: IpAddr = raw.parse().unwrap();
        assert!(!is_blocked_ip(ip), "expected public IP: {raw}");
    }
}

#[tokio::test]
async fn ssrf_dns_rebinding_including_trailing_dot_has_zero_tcp_hits() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_bg = Arc::clone(&hits);
    let server = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await;
        }
    });

    let public_ip: IpAddr = "93.184.216.34".parse().unwrap();
    let loopback_ip: IpAddr = "127.0.0.1".parse().unwrap();

    for url in [
        format!("http://rebind.example:{port}/secret"),
        format!("http://rebind-dot.example.:{port}/secret"),
    ] {
        let err = fetch_public_web_page_with_resolver(&url, 3, move |_domain, p| async move {
            Ok(vec![
                SocketAddr::new(public_ip, p),
                SocketAddr::new(loopback_ip, p),
            ])
        })
        .await
        .unwrap_err();
        assert!(err.contains("SSRF"), "unexpected error: {err}");
    }
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    server.abort();
}

#[tokio::test]
async fn ssrf_redirect_location_and_live_302_never_hit_loopback_target() {
    let base = validate_public_web_url("https://public.example/start").unwrap();
    for bad_loc in [
        "http://127.0.0.1:8080/admin",
        "http://169.254.169.254/latest/meta-data",
        "http://100.64.0.1/",
        "https://[::1]/",
        "https://[::ffff:10.0.0.1]/",
        "file:///C:/secret.txt",
        "",
    ] {
        assert!(
            validate_redirect_location(&base, bad_loc).is_err(),
            "expected blocked redirect Location: {bad_loc}"
        );
    }
    assert!(validate_redirect_location(&base, "https://example.com/public-next").is_ok());

    let secret_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let secret_port = secret_listener.local_addr().unwrap().port();
    let secret_hits = Arc::new(AtomicUsize::new(0));
    let secret_hits_bg = Arc::clone(&secret_hits);
    let secret_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = secret_listener.accept().await {
            secret_hits_bg.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret")
                .await;
        }
    });

    let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_port = redirect_listener.local_addr().unwrap().port();
    let redirect_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = redirect_listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{secret_port}/secret\r\nContent-Length: 0\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = client
        .get(format!("http://127.0.0.1:{redirect_port}/jump"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 302);
    let loc = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    let err = validate_redirect_location(&base, loc).unwrap_err();
    assert!(err.contains("SSRF"), "{err}");
    assert_eq!(secret_hits.load(Ordering::SeqCst), 0);

    secret_task.abort();
    redirect_task.abort();
}

#[tokio::test]
async fn safe_fetch_web_page_rejects_local_metadata_credentials_and_bad_schemes() {
    for url in [
        "http://localhost:11434/api/tags",
        "http://127.0.0.1:8080/internal",
        "http://169.254.169.254/latest/meta-data",
        "https://[::ffff:127.0.0.1]/",
        "https://user:pass@example.com/",
        "file:///C:/Windows/win.ini",
    ] {
        assert!(
            safe_fetch_web_page(url.to_string(), Some(5)).await.is_err(),
            "safe_fetch_web_page must fail closed on {url}"
        );
    }
}

fn assert_fs_ops_reject_link(link_dir: &Path, normal_file: &Path, other_normal_dir: &Path) {
    let via_link_file = link_dir.join("secret.md");
    let via_link_str = via_link_file.to_string_lossy().to_string();
    let link_dir_str = link_dir.to_string_lossy().to_string();
    let normal_str = normal_file.to_string_lossy().to_string();
    let copy_dst_ok = other_normal_dir.join("copied.md");
    let copy_dst_link = link_dir.join("pwn_copy.md");
    let copy_dir_dst = other_normal_dir.join("copied_dir");

    assert!(do_read_file(&normal_str).is_ok());

    assert!(do_read_file(&via_link_str).is_err());
    assert!(do_write_file(&via_link_str, "pwn").is_err());
    assert!(do_write_file_atomic(&via_link_str, "pwn").is_err());
    assert!(do_delete_file(&via_link_str).is_err());
    assert!(do_copy_file(&via_link_str, &copy_dst_ok.to_string_lossy(), false).is_err());
    assert!(do_copy_file(&normal_str, &copy_dst_link.to_string_lossy(), false).is_err());
    assert!(do_copy_directory(&link_dir_str, &copy_dir_dst.to_string_lossy()).is_err());
    assert!(do_copy_directory(
        &other_normal_dir.to_string_lossy(),
        &link_dir.join("sub_out").to_string_lossy()
    )
    .is_err());
    assert!(do_create_directory(&link_dir.join("created").to_string_lossy()).is_err());
    assert!(do_list_directory(&link_dir_str).is_err());
    assert!(do_file_exists(&via_link_str).is_err());
    assert!(do_path_is_directory(&link_dir_str).is_err());
}

#[test]
fn fs_commands_reject_links_in_both_active_project_and_temp_dir_scopes() {
    #[cfg(feature = "test-vault-stub")]
    if !niko_buddy_lib::credential_vault::vault_available() {
        niko_buddy_lib::credential_vault::install_empty_memory_vault_for_integration_test();
    }

    let mut guard = TempDirGuard::new("fs");
    let project = guard.path().join("project");
    let proj_normal_dir = project.join("notes");
    let proj_normal_file = proj_normal_dir.join("ok.md");
    let proj_link = project.join("escape_link");

    let outside = guard.path().join("outside");
    let outside_secret = outside.join("secret.md");

    let standalone_temp = guard.path().join("standalone_temp");
    let temp_normal_dir = standalone_temp.join("regular");
    let temp_normal_file = temp_normal_dir.join("temp_ok.md");
    let temp_link = standalone_temp.join("temp_link");

    fs::create_dir_all(&proj_normal_dir).unwrap();
    fs::write(&proj_normal_file, "project normal").unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(&outside_secret, "top secret").unwrap();
    fs::create_dir_all(&temp_normal_dir).unwrap();
    fs::write(&temp_normal_file, "temp normal").unwrap();

    // 集成测试不带 #[cfg(test)] 编译，未授权路径（含 temp_dir 子目录）必须默认 fail-closed 拒绝。
    let err_unregistered_proj = do_read_file(&proj_normal_file.to_string_lossy())
        .expect_err("unregistered project file must be rejected by fs_scope");
    assert!(
        err_unregistered_proj.contains("FS_SCOPE_DENIED"),
        "expected FS_SCOPE_DENIED for unregistered project, got: {err_unregistered_proj}"
    );
    let err_outside_read = do_read_file(&outside_secret.to_string_lossy())
        .expect_err("outside temp file must be rejected by fs_scope");
    assert!(
        err_outside_read.contains("FS_SCOPE_DENIED"),
        "expected FS_SCOPE_DENIED for outside read, got: {err_outside_read}"
    );
    let err_outside_write = do_write_file(&outside_secret.to_string_lossy(), "pwn")
        .expect_err("outside temp write must be rejected by fs_scope");
    assert!(
        err_outside_write.contains("FS_SCOPE_DENIED"),
        "expected FS_SCOPE_DENIED for outside write, got: {err_outside_write}"
    );

    create_dir_link(&mut guard, &proj_link, &outside);
    create_dir_link(&mut guard, &temp_link, &outside);

    register_fs_scope_project_root_for_test(&project)
        .expect("register test project root in fs_scope");
    grant_fs_scope_dir_for_test(&standalone_temp).expect("grant standalone test dir in fs_scope");
    agent_gate::set_gate_project_root(project.clone());

    assert_fs_ops_reject_link(&proj_link, &proj_normal_file, &proj_normal_dir);
    assert_fs_ops_reject_link(&temp_link, &temp_normal_file, &temp_normal_dir);

    let err_outside_after_grant = do_read_file(&outside_secret.to_string_lossy()).expect_err(
        "sibling outside dir must remain denied after granting project and standalone_temp",
    );
    assert!(
        err_outside_after_grant.contains("FS_SCOPE_DENIED"),
        "expected FS_SCOPE_DENIED for sibling outside dir, got: {err_outside_after_grant}"
    );

    let root_link = guard.path().join("linked_project");
    create_dir_link(&mut guard, &root_link, &project);
    for suffix in ["", "/", "\\", "/.", "\\."] {
        let root_suffixed = PathBuf::from(format!("{}{suffix}", root_link.display()));
        agent_gate::set_gate_project_root(root_suffixed.clone());
        let target_in_linked_root = root_suffixed.join("notes").join("ok.md");
        assert!(
            do_read_file(&target_in_linked_root.to_string_lossy()).is_err(),
            "linked project root with suffix '{suffix}' must be rejected"
        );
        let dir_suffixed = format!("{}{suffix}", proj_link.display());
        agent_gate::set_gate_project_root(project.clone());
        assert!(
            do_list_directory(&dir_suffixed).is_err(),
            "linked child dir with suffix '{suffix}' must be rejected"
        );
        assert!(
            do_path_is_directory(&dir_suffixed).is_err(),
            "linked child dir path_is_directory with suffix '{suffix}' must be rejected"
        );
    }

    assert_eq!(fs::read_to_string(&outside_secret).unwrap(), "top secret");
}
