use super::*;

#[tokio::test]
async fn webdav_target_rejects_ssrf_and_cross_domain_credentials_at_runtime() {
    let ssrf = WebDavTarget::new("https://169.254.169.254", "root", "nb:webdav:proj1");
    let err = ssrf.get("manifest.json").await.unwrap_err();
    assert!(err.contains("blocked"), "{err}");

    let loopback = WebDavTarget::new("http://127.0.0.1:9999", "root", "nb:webdav:proj1");
    let err = loopback.list("manifest").await.unwrap_err();
    assert!(err.contains("https://"), "{err}");

    let cross = WebDavTarget::new("https://dav.example.com", "root", "nb:github:acct1");
    let err = cross.authorization().await.unwrap_err();
    assert!(err.contains("nb:webdav:"), "{err}");
}

#[test]
fn def_w2_030_extract_hrefs_handles_arbitrary_namespaces_and_rejects_traversal_and_cross_origin() {
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<ns0:multistatus xmlns:ns0="DAV:" xmlns:lp1="DAV:">
  <!-- <ns0:response><ns0:href>/dav/commented/ignored</ns0:href></ns0:response> -->
  <ns0:response><ns0:href>/dav/demo/rev-1/manifest.json</ns0:href></ns0:response>
  <dav:response><lp1:href>/dav/demo/rev-1/blocks/aaa</lp1:href></dav:response>
  <response><HREF xmlns="DAV:">/dav/demo/rev-1/blocks/bbb</HREF><hreflang>en</hreflang></response>
</ns0:multistatus>"#;
    let hrefs = extract_hrefs(xml);
    assert_eq!(
        hrefs,
        vec![
            "/dav/demo/rev-1/manifest.json",
            "/dav/demo/rev-1/blocks/aaa",
            "/dav/demo/rev-1/blocks/bbb",
        ]
    );

    let parsed = parse_propfind_hrefs(xml, "https://dav.example.com").expect("valid DAV XML");
    assert_eq!(parsed.len(), 3);

    // 路径穿越与跨站 href 必须被 fail-closed 拦截
    let traversal_xml = r#"<d:multistatus><d:response><d:href>/dav/../etc/passwd</d:href></d:response></d:multistatus>"#;
    assert!(extract_hrefs(traversal_xml).is_empty());
    assert!(parse_propfind_hrefs(traversal_xml, "https://dav.example.com").is_err());

    let cross_origin_xml = r#"<d:multistatus><d:response><d:href>https://evil.example.net/dav/manifest.json</d:href></d:response></d:multistatus>"#;
    assert!(parse_propfind_hrefs(cross_origin_xml, "https://dav.example.com").is_err());

    // 非 multistatus XML 拒绝
    assert!(
        parse_propfind_hrefs("<html><body>Login</body></html>", "https://dav.example.com").is_err()
    );
}

#[tokio::test]
async fn def_w2_030_propfind_requires_207_and_xml_content_type() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    assert!(validate_propfind_response(
        reqwest::StatusCode::OK,
        Some("text/html; charset=utf-8"),
        "https://dav.example.com"
    )
    .is_err());
    assert!(validate_propfind_response(
        reqwest::StatusCode::MULTI_STATUS,
        Some("text/html"),
        "https://dav.example.com"
    )
    .is_err());
    assert!(validate_propfind_response(
        reqwest::StatusCode::MULTI_STATUS,
        None,
        "https://dav.example.com"
    )
    .is_err());
    assert!(validate_propfind_response(
        reqwest::StatusCode::MULTI_STATUS,
        Some("application/xml; charset=utf-8"),
        "https://dav.example.com"
    )
    .is_ok());

    async fn spawn_one_shot(raw_http: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let _ = s.write_all(raw_http.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    // HTTP 200 HTML 拦截页必须被拒，不得当作空目录
    let html_ep = spawn_one_shot(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 23\r\nConnection: close\r\n\r\n<html>Login Page</html>",
    )
    .await;
    let t_html = WebDavTarget::new(&html_ep, "root", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dGVzdDp0ZXN0");
    let err = t_html
        .list("")
        .await
        .expect_err("HTTP 200 HTML page must fail closed");
    assert!(err.contains("207 Multi-Status"), "{err}");

    // HTTP 207 + application/xml + ns0: 前缀必须成功提取
    let body = r#"<?xml version="1.0"?><ns0:multistatus xmlns:ns0="DAV:"><ns0:response><ns0:href>/root/demo/rev-1/manifest.json</ns0:href></ns0:response></ns0:multistatus>"#;
    let ok_resp = Box::leak(
        format!(
            "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_boxed_str(),
    );
    let ok_ep = spawn_one_shot(ok_resp).await;
    let t_ok = WebDavTarget::new(&ok_ep, "root", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dGVzdDp0ZXN0");
    let listed = t_ok.list("").await.expect("valid 207 XML should succeed");
    assert_eq!(listed, vec!["/root/demo/rev-1/manifest.json"]);
}
