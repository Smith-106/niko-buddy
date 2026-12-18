mod diff_health_planning;
mod pipeline_export_round1;
mod registry_and_settings;
mod round2_and_phase2;
mod steward_parity;
mod wave2_3_canon_context;

use crate::mcp_server::tools::direct_write::{append_audit_line, open_audit_log, DirectWriteAudit};

// ── P3：直写审计与回滚的纯 fs 部分 ──────────────────────────────────

pub(super) struct TempProject(std::path::PathBuf);

impl TempProject {
    pub(super) fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-direct-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp project");
        Self(dir)
    }
    pub(super) fn path_str(&self) -> String {
        self.0.to_string_lossy().to_string()
    }
}

impl Drop for TempProject {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) fn append_test_write(project: &TempProject, target: &str, snapshot: Option<&str>) {
    let (mut file, _path) = open_audit_log(&project.0).expect("audit");
    let record = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool: "chapter.write_direct",
        kind: "direct_write",
        path: target,
        before_hash: "before".to_string(),
        after_hash: "after".to_string(),
        snapshot_ref: snapshot.map(|s| s.to_string()),
    };
    append_audit_line(&mut file, &record).expect("append");
}
