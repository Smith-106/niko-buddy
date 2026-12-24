// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Web Clipper 受控 HTTP 端点（挂载于本地回环 MCP HTTP 服务，零未鉴权端口）。
//!
//! - `GET /clipper/status`：健康检查与限额探测（强制 Bearer 鉴权）
//! - `GET /clipper/projects`：列出已登记的合法项目目录（强制 Bearer 鉴权）
//! - `POST /clipper/clip`：向已登记合法项目的 `sources/clipped/` 原子写入带 YAML frontmatter 的 Markdown（<= 2 MiB）

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    AUTHORIZATION, ORIGIN, VARY,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
    validate_safe_single_segment,
};
use crate::commands::fs::write_atomic_physical_bytes;
use crate::fs_scope;

use super::http_guards::{
    is_allowed_host, is_allowed_origin, next_mcp_request_id, rate_limited_response,
};
use super::state_bridge::StateQuery;
use super::trusted_workspaces::{clean_display_path, strip_verbatim_prefix};
use super::{session, ServerState};

/// 单次剪藏请求体硬上限（2 MiB）。
pub const CLIPPER_MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const CLIPPER_TRANSPORT_CAP_BYTES: usize = CLIPPER_MAX_BODY_BYTES + 128 * 1024;
const MAX_FILENAME_SLUG_CHARS: usize = 80;
const MAX_TITLE_CHARS: usize = 240;
const MAX_URL_CHARS: usize = 2048;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipperProjectEntry {
    pub path: String,
    pub name: String,
    pub current: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClipPayload {
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    content: String,
    project_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipSuccessResponse {
    ok: bool,
    path: String,
    relative_path: String,
    file_name: String,
    bytes_written: usize,
}

/// 挂载到既有本地 MCP HTTP `Router` 的 Web Clipper 子路由。
pub(super) fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route(
            "/clipper/status",
            get(handle_clipper_status).options(handle_clipper_options),
        )
        .route(
            "/clipper/projects",
            get(handle_clipper_projects).options(handle_clipper_options),
        )
        .route(
            "/clipper/clip",
            post(handle_clipper_clip)
                .options(handle_clipper_options)
                .layer(DefaultBodyLimit::max(CLIPPER_TRANSPORT_CAP_BYTES)),
        )
}

fn is_browser_extension_origin(origin: &str) -> bool {
    let Some((scheme, auth)) = origin.split_once("://") else {
        return false;
    };
    let ok_scheme = scheme.eq_ignore_ascii_case("chrome-extension")
        || scheme.eq_ignore_ascii_case("moz-extension")
        || scheme.eq_ignore_ascii_case("safari-web-extension");
    ok_scheme
        && (16..=64).contains(&auth.len())
        && auth.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 校验 Clipper 请求的 `Origin`：放行无 Origin、回环/Tauri Origin 与浏览器扩展 Origin。
fn validated_clipper_origin(headers: &HeaderMap) -> Result<Option<String>, ()> {
    let mut all = headers.get_all(ORIGIN).iter();
    let Some(first) = all.next() else {
        return Ok(None);
    };
    if all.next().is_some() {
        return Err(());
    }
    let raw = first.to_str().map_err(|_| ())?;
    if is_allowed_origin(headers) || is_browser_extension_origin(raw) {
        Ok(Some(raw.to_string()))
    } else {
        Err(())
    }
}

fn attach_cors(mut resp: Response, origin: Option<&str>) -> Response {
    let headers = resp.headers_mut();
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    if let Some(val) = origin.and_then(|o| HeaderValue::from_str(o).ok()) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Authorization, Content-Type"),
        );
    }
    resp
}

fn json_error(status: StatusCode, message: impl Into<String>) -> Response {
    (
        status,
        axum::Json(json!({ "ok": false, "error": message.into() })),
    )
        .into_response()
}

fn reject_with_cors(
    status: StatusCode,
    msg: impl Into<String>,
    origin: Option<&str>,
) -> Box<Response> {
    Box::new(attach_cors(json_error(status, msg), origin))
}

/// 复用 MCP HTTP 安全闸门与 `auth.rs` 常量时间 Bearer Token 鉴权。
fn verify_clipper_guards(
    state: &ServerState,
    headers: &HeaderMap,
    req_id: u64,
) -> Result<(session::ToolProfile, Option<String>), Box<Response>> {
    if !is_allowed_host(headers, state.port) {
        log::warn!("[clipper] req_id={req_id} outcome=reject_host status=403");
        return Err(Box::new(json_error(
            StatusCode::FORBIDDEN,
            "forbidden host header",
        )));
    }
    let origin = validated_clipper_origin(headers).map_err(|()| {
        log::warn!("[clipper] req_id={req_id} outcome=reject_origin status=403");
        Box::new(json_error(StatusCode::FORBIDDEN, "forbidden origin header"))
    })?;
    if crate::app_lock::is_currently_locked() {
        log::warn!("[clipper] req_id={req_id} outcome=app_locked status=423");
        return Err(reject_with_cors(
            StatusCode::LOCKED,
            super::APP_LOCKED_HTTP_ERROR,
            origin.as_deref(),
        ));
    }

    let now = Instant::now();
    if let Err(retry_after) = state.rate_limiter.check_and_record_request(now) {
        log::warn!(
            "[clipper] req_id={req_id} outcome=rate_limited status=429 retry_after={retry_after}"
        );
        return Err(Box::new(attach_cors(
            rate_limited_response("rate limit exceeded", retry_after),
            origin.as_deref(),
        )));
    }
    if state.revoked.load(std::sync::atomic::Ordering::Acquire) {
        log::warn!("[clipper] req_id={req_id} outcome=auth_revoked status=401");
        return Err(reject_with_cors(
            StatusCode::UNAUTHORIZED,
            "missing or invalid bearer token",
            origin.as_deref(),
        ));
    }

    let auth_header = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok());
    let Some(verified) = state.authenticate_bearer(auth_header, now) else {
        if let Some(retry_after) = state.rate_limiter.record_auth_failure(now) {
            log::warn!("[clipper] req_id={req_id} outcome=auth_backoff status=429 retry_after={retry_after}");
            return Err(Box::new(attach_cors(
                rate_limited_response("too many authentication failures", retry_after),
                origin.as_deref(),
            )));
        }
        log::warn!(
            "[clipper] req_id={req_id} outcome=auth_failed status=401 auth_header_present={}",
            auth_header.is_some()
        );
        return Err(reject_with_cors(
            StatusCode::UNAUTHORIZED,
            "missing or invalid bearer token",
            origin.as_deref(),
        ));
    };
    let profile = verified.token_profile;
    state.rate_limiter.record_auth_success();
    Ok((profile, origin))
}

async fn handle_clipper_options(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Response {
    if !is_allowed_host(&headers, state.port) {
        return json_error(StatusCode::FORBIDDEN, "forbidden host header");
    }
    match validated_clipper_origin(&headers) {
        Ok(origin) => attach_cors(StatusCode::NO_CONTENT.into_response(), origin.as_deref()),
        Err(()) => json_error(StatusCode::FORBIDDEN, "forbidden origin header"),
    }
}

async fn handle_clipper_status(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Response {
    let req_id = next_mcp_request_id();
    let (profile, origin) = match verify_clipper_guards(&state, &headers, req_id) {
        Ok(ok) => ok,
        Err(resp) => return *resp,
    };
    let body = json!({
        "ok": true,
        "service": "niko-buddy-clipper",
        "port": state.port,
        "profile": profile.as_str(),
        "maxBodyBytes": CLIPPER_MAX_BODY_BYTES,
    });
    attach_cors(
        (StatusCode::OK, axum::Json(body)).into_response(),
        origin.as_deref(),
    )
}

fn extract_dir_name(path: &Path) -> String {
    path.file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| clean_display_path(path))
}

fn normalized_dedup_key(path: &Path) -> String {
    let cleaned = clean_display_path(path).replace('\\', "/");
    if cfg!(windows) {
        cleaned.to_ascii_lowercase()
    } else {
        cleaned
    }
}

fn forbidden_err(msg: String) -> (StatusCode, String) {
    (StatusCode::FORBIDDEN, msg)
}

fn bad_request_err(msg: String) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, msg)
}

fn internal_err(msg: String) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, msg)
}

fn validate_registered_project_dir(
    state: &ServerState,
    raw_project_path: &str,
) -> Result<PathBuf, (StatusCode, String)> {
    let trimmed = raw_project_path.trim();
    if trimmed.is_empty() {
        return Err(bad_request_err("projectPath must not be empty".into()));
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(bad_request_err(
            "projectPath contains forbidden control characters".into(),
        ));
    }
    if trimmed.replace('\\', "/").split('/').any(|s| s == "..") {
        return Err(forbidden_err(
            "path traversal ('..') is forbidden in projectPath".into(),
        ));
    }
    let raw_path = Path::new(trimmed);
    if !raw_path.is_absolute()
        || raw_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(forbidden_err(
            "projectPath must be a clean absolute path".into(),
        ));
    }
    fs_scope::validate_project_root(raw_path).map_err(forbidden_err)?;

    let Ok(meta) = fs::symlink_metadata(raw_path) else {
        return Err(forbidden_err(
            "projectPath does not exist or is not accessible".into(),
        ));
    };
    if metadata_is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return Err(forbidden_err(
            "projectPath must be a real registered directory".into(),
        ));
    }

    let Ok(canon) = fs::canonicalize(raw_path) else {
        return Err(forbidden_err("failed to resolve projectPath".into()));
    };
    let display_root = strip_verbatim_prefix(&canon);
    fs_scope::validate_project_root(&display_root).map_err(forbidden_err)?;

    let in_trusted = state
        .trusted_workspaces
        .is_path_trusted_or_child(&display_root)
        .unwrap_or(false);
    if !in_trusted && !fs_scope::is_directory_explicitly_authorized(&display_root) {
        return Err(forbidden_err(
            "projectPath is not a registered or trusted project directory".into(),
        ));
    }
    Ok(display_root)
}

async fn collect_registered_projects(state: &Arc<ServerState>) -> Vec<ClipperProjectEntry> {
    let mut active_project: Option<(String, Option<String>)> = None;
    if state.ctx.ensure_app_ready().is_ok() {
        if let Ok(val) = state
            .ctx
            .bridge_query(StateQuery::new("project-state"))
            .await
        {
            let pick = |a: &str, b: &str| {
                val.get(a)
                    .or_else(|| val.get(b))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            if let Some(p) = pick("projectPath", "path") {
                active_project = Some((p, pick("projectName", "name")));
            }
        }
    }

    let state_bg = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        let mut push_if_valid = |raw: &str, name_opt: Option<String>, current: bool| {
            if let Ok(root) = validate_registered_project_dir(&state_bg, raw) {
                if seen.insert(normalized_dedup_key(&root)) {
                    entries.push(ClipperProjectEntry {
                        path: clean_display_path(&root),
                        name: name_opt.unwrap_or_else(|| extract_dir_name(&root)),
                        current,
                    });
                }
            }
        };
        if let Some((active_path, active_name)) = active_project {
            push_if_valid(&active_path, active_name, true);
        }
        for root_str in state_bg.trusted_workspaces.get_roots() {
            push_if_valid(&root_str, None, false);
        }
        entries
    })
    .await
    .unwrap_or_default()
}

async fn handle_clipper_projects(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Response {
    let req_id = next_mcp_request_id();
    let (_profile, origin) = match verify_clipper_guards(&state, &headers, req_id) {
        Ok(ok) => ok,
        Err(resp) => return *resp,
    };
    let projects = collect_registered_projects(&state).await;
    attach_cors(
        (
            StatusCode::OK,
            axum::Json(json!({ "ok": true, "projects": projects })),
        )
            .into_response(),
        origin.as_deref(),
    )
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// 严格清洗剪藏文件名片段：零路径遍历 `..`、零 `/`、`\`、零控制字符与保留设备名。
pub fn sanitize_clip_filename_slug(raw_title: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw_title.chars() {
        let bad = ch.is_control()
            || ch.is_whitespace()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '.' | '-'
            );
        if bad {
            if !prev_dash && !slug.is_empty() {
                slug.push('-');
                prev_dash = true;
            }
            continue;
        }
        slug.push(ch);
        prev_dash = false;
        if slug.chars().count() >= MAX_FILENAME_SLUG_CHARS {
            break;
        }
    }
    let trimmed = slug.trim_matches(['-', '.']);
    let mut clean = if trimmed.is_empty() {
        "untitled-clip".into()
    } else {
        trimmed.to_string()
    };
    if is_windows_reserved_stem(&clean) {
        clean = format!("clip-{clean}");
    }
    clean
}

fn sanitize_single_line_meta(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn yaml_double_quoted(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('"');
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn render_clipped_markdown(title: &str, url: &str, clipped_at: &str, content: &str) -> String {
    let t = sanitize_single_line_meta(title, MAX_TITLE_CHARS);
    let safe_title = if t.is_empty() {
        "Untitled Clip"
    } else {
        t.as_str()
    };
    let raw_url = sanitize_single_line_meta(url, MAX_URL_CHARS);
    let safe_url = if raw_url.starts_with("http://") || raw_url.starts_with("https://") {
        raw_url.as_str()
    } else {
        ""
    };
    let safe_at = sanitize_single_line_meta(clipped_at, 64);
    let body = content.replace("\r\n", "\n");
    format!(
        "---\ntitle: {}\nsource_url: {}\nclipped_at: {}\nsource_type: \"web_clipper\"\n---\n\n{}\n",
        yaml_double_quoted(safe_title),
        yaml_double_quoted(safe_url),
        yaml_double_quoted(&safe_at),
        body.trim()
    )
}

fn write_clip_file(
    state: &ServerState,
    payload: &ClipPayload,
) -> Result<ClipSuccessResponse, (StatusCode, String)> {
    if payload.content.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "content must not be empty".into()));
    }
    let project_root = validate_registered_project_dir(state, &payload.project_path)?;
    let clipped_dir = project_root.join("sources").join("clipped");

    assert_no_symlink_or_reparse_in_scope(&clipped_dir, Some(&project_root))
        .map_err(forbidden_err)?;
    fs_scope::assert_path(&clipped_dir, fs_scope::Access::Write).map_err(forbidden_err)?;
    fs::create_dir_all(&clipped_dir)
        .map_err(|e| internal_err(format!("failed to create sources/clipped directory: {e}")))?;
    assert_no_symlink_or_reparse_in_scope(&clipped_dir, Some(&project_root))
        .map_err(forbidden_err)?;

    let now = Utc::now();
    let stamp = now.format("%Y%m%d-%H%M%S").to_string();
    let clipped_at = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let slug = sanitize_clip_filename_slug(&payload.title);

    let mut chosen_name = format!("{stamp}-{slug}.md");
    for suffix in 1..=99u32 {
        if fs::symlink_metadata(clipped_dir.join(&chosen_name)).is_err() {
            break;
        }
        chosen_name = format!("{stamp}-{slug}-{suffix}.md");
    }

    validate_safe_single_segment(&chosen_name, "fileName").map_err(bad_request_err)?;
    let target_path = clipped_dir.join(&chosen_name);
    if target_path.parent() != Some(clipped_dir.as_path()) {
        return Err(forbidden_err(
            "resolved clip target escaped sources/clipped directory".into(),
        ));
    }
    assert_no_symlink_or_reparse_in_scope(&target_path, Some(&project_root))
        .map_err(forbidden_err)?;
    fs_scope::assert_path(&target_path, fs_scope::Access::Write).map_err(forbidden_err)?;

    let markdown =
        render_clipped_markdown(&payload.title, &payload.url, &clipped_at, &payload.content);
    let bytes = markdown.as_bytes();
    if bytes.len() > CLIPPER_MAX_BODY_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "rendered markdown exceeds 2 MiB limit".into(),
        ));
    }
    write_atomic_physical_bytes(&target_path, bytes).map_err(internal_err)?;

    Ok(ClipSuccessResponse {
        ok: true,
        path: clean_display_path(&target_path),
        relative_path: format!("sources/clipped/{chosen_name}"),
        file_name: chosen_name,
        bytes_written: bytes.len(),
    })
}

async fn handle_clipper_clip(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req_id = next_mcp_request_id();
    let (profile, origin) = match verify_clipper_guards(&state, &headers, req_id) {
        Ok(ok) => ok,
        Err(resp) => return *resp,
    };
    if matches!(profile, session::ToolProfile::Reviewer) {
        log::warn!(
            "[clipper] req_id={req_id} outcome=reject_readonly_profile status=403 profile={}",
            profile.as_str()
        );
        return attach_cors(
            (
                StatusCode::FORBIDDEN,
                axum::Json(json!({
                    "ok": false,
                    "code": "MCP_PROFILE_ESCALATION_FORBIDDEN",
                    "error": "MCP_PROFILE_ESCALATION_FORBIDDEN: read-only `reviewer` profile token is not permitted to invoke POST /clipper/clip",
                    "tokenProfile": profile.as_str(),
                })),
            )
                .into_response(),
            origin.as_deref(),
        );
    }
    if body.len() > CLIPPER_MAX_BODY_BYTES {
        log::warn!(
            "[clipper] req_id={req_id} outcome=payload_too_large status=413 bytes={}",
            body.len()
        );
        return attach_cors(
            json_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "clip payload exceeds 2 MiB limit",
            ),
            origin.as_deref(),
        );
    }
    let payload: ClipPayload = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(err) => {
            log::warn!("[clipper] req_id={req_id} outcome=invalid_json status=400");
            return attach_cors(
                json_error(StatusCode::BAD_REQUEST, format!("invalid clip JSON: {err}")),
                origin.as_deref(),
            );
        }
    };
    let state_bg = Arc::clone(&state);
    let resp = match tokio::task::spawn_blocking(move || write_clip_file(&state_bg, &payload)).await
    {
        Ok(Ok(ok_body)) => {
            log::info!(
                "[clipper] req_id={req_id} outcome=ok file={} bytes={}",
                ok_body.file_name,
                ok_body.bytes_written
            );
            (StatusCode::OK, axum::Json(ok_body)).into_response()
        }
        Ok(Err((status, msg))) => {
            log::warn!(
                "[clipper] req_id={req_id} outcome=rejected status={}",
                status.as_u16()
            );
            json_error(status, msg)
        }
        Err(err) => {
            log::error!("[clipper] req_id={req_id} outcome=join_error err={err}");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "clip write worker interrupted",
            )
        }
    };
    attach_cors(resp, origin.as_deref())
}

#[cfg(test)]
#[path = "clipper_tests.rs"]
mod tests;
