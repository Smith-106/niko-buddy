//! MCP 会话注册表（方案 `d23eb1df` P0）。
//!
//! ## 为什么需要它
//!
//! 「外部控制」必须**可见且可掐断**：用户要能在设置页看到现在有几个外部 Agent
//! 连着、各自什么时候连上、最后一次调用是什么时候，然后一键断开。没有会话表，
//! 这个开关就只是「停监听」——已经握手的客户端会被一起丢掉，但用户看不到丢了谁。
//!
//! ## 会话 id 从哪来
//!
//! MCP 2025-06-18 规定服务端在 `initialize` 响应里用 `Mcp-Session-Id` 头下发会话 id，
//! 客户端后续请求带同一个头。因此这里只在 `initialize` 时**新建**，其余请求按头
//! 更新活跃时间；带了未知 id 的请求照样放行（P0 不靠会话做鉴权——鉴权是 bearer
//! token 的事，两者不混）。
//!
//! ## 会话权限域（P1）
//!
//! 会话在 `initialize` 时**继承服务端当时授予的 scope**，之后不再跟着服务端变。
//! 这是有意的：用户把服务端升到 `settings` 之后，已经在读的老会话不应该凭空获得
//! 写权限——要写就重连一次。降级则相反，服务端一停所有会话就清空（见 `stop`）。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use super::session_full_lease::{
    expire_full_lease_if_needed_locked, now_secs, prune_orphan_leases_locked,
};
pub use super::session_full_lease::{FullGrantLease, ScopedFullDecision};

/// 显式断开会话墓碑集合上限（防止被 `DELETE /mcp` 主动终止的会话在回环重启恢复中被复活）。
const MAX_REVOKED_SESSION_IDS: usize = 512;

/// 会话表硬上限：满额时淘汰最久未活跃项，兼顾多进程高频成对并发写作/审校代理并防止无界增长。
pub const MAX_SESSIONS: usize = 256;

/// 会话空闲 TTL（30 分钟）：超过该时间无调用的会话会被自动淘汰。
pub const SESSION_IDLE_TTL_MS: u64 = 30 * 60 * 1000;

/// 全表空闲会话清理的摊还间隔（30 秒）：热路径先执行 O(1) 单条 TTL 校验，到达间隔再扫全表。
pub const SESSION_FULL_EVICTION_INTERVAL_MS: u64 = 30_000;

/// MCP 工具线格式命名风格（按会话在 `initialize` 时确定）。
///
/// 规范内部名仍统一采用点号分层（如 `app.ping`、`chapter.write`）；
/// Antigravity CLI 1.6.0+（`agy 1.6.1`）的 MCP 工具校验器会静默丢弃含 `.` 的工具名，
/// 因此对 Antigravity 客户端（或显式指定 `?tool_names=underscore` / `X-Niko-Tool-Names: underscore`）
/// 在 `tools/list` 中暴露下划线名（如 `app_ping`、`chapter_write`），而 `tools/call` 同时兼容两套写法。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolNamingStyle {
    /// 传统点号命名（如 `app.ping`、`project.state`）。
    #[default]
    Dot,
    /// 下划线安全命名（如 `app_ping`、`project_state`，兼容 `agy 1.6.1+` 等严格 `[A-Za-z0-9_-]+` 校验器）。
    Underscore,
}

impl ToolNamingStyle {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "dot" => Some(Self::Dot),
            "underscore" => Some(Self::Underscore),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dot => "dot",
            Self::Underscore => "underscore",
        }
    }

    pub fn format_tool_name(self, canonical: &str) -> String {
        match self {
            Self::Dot => canonical.to_string(),
            Self::Underscore => canonical.replace('.', "_"),
        }
    }
}

/// MCP 工具曝光密度模式（按会话在 `initialize` 时冻结，与 `ToolProfile` / `SessionScope` 正交）。
///
/// - `Full`（默认，向后兼容）：`tools/list` 返回当前 `(SessionScope, ToolProfile)` 下的全量工具 Schema；
/// - `Compact`（`?compact=1` 或 `X-Niko-Compact: 1`）：`tools/list` 仅返回高频核心工具 + `tools.describe`
///   惰性发现入口（将 WriterSub 80+ 工具 / ~20k tok 瘦身至 ~20 核心工具 / ~4.5k tok，削减 >74%），
///   其余被同一 `(SessionScope, ToolProfile)` 放行的长尾工具仍可通过 `tools.describe` 查询后按需 `tools/call`，
///   安全边界与全量模式 100% 等价（绝不越权）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolExposureMode {
    #[default]
    Full,
    Compact,
}

impl ToolExposureMode {
    pub fn parse_flag(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "compact" => Some(Self::Compact),
            "0" | "false" | "no" | "full" => Some(Self::Full),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Compact => "compact",
        }
    }
}

/// 单次加锁校验并刷新会话活跃时间的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidateSessionOutcome {
    /// 会话存在、未过期且 profile 一致，已刷新 `last_call_at` 与 `calls`。
    Valid {
        scope: SessionScope,
        profile: ToolProfile,
        tool_naming: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
    },
    /// 会话不存在或已超过空闲 TTL（已顺带驱逐）。
    UnknownOrExpired,
    /// 会话存在且未过期，但请求声明的 profile 与会话冻结 profile 不一致（未刷新活跃时间）。
    ProfileMismatch { frozen: ToolProfile },
}

/// 会话权限域。
///
/// **刻意不做全序**：`Project` 不蕴含 `Settings`，`Settings` 也不蕴含 `Project`。
/// 用全序（`Read < Settings < Project`）会让「授予项目动作」顺带授予设置写入——
/// 一次授权换来两处能力，是最容易被忽略的权限泄漏。所以判定走
/// [`SessionScope::satisfies`]，按「该 scope 是否满足该项要求」逐项回答。
///
/// 同时具备两类写权限的组合 scope 有两档：`auto`（设置 + 项目动作）与 `full`
/// （再叠加直写正文/正式记忆）。两档都只能在设置页逐会话授权。
///
/// ## `auto`（一窗口全流程）为什么是独立一档
///
/// 「一个窗口跑完整写作流程」要求同一个会话既能改设置、又能起管线/跑门控。按上面的
/// 反全序原则，`settings` 与 `project` 互不蕴含，而让会话自由叠加两个 scope 会把授权
/// 变成可组合的集合——用户看到的开关与真实生效能力会逐渐对不上。折中是把它做成
/// **一档显式的组合**：`auto` = `settings` + `project`，且**不含** `full`。
///
/// 它同样只能逐会话授予：`auto` 能起生成、能改设置，与 `full` 的差别只在「不经草稿
/// 直接改正文」这一件事上；少一条护栏的能力不该在握手时随手发出。
///
/// ## `full`（P3）为什么不能像其他三档那样在连接时授予
///
/// `read` / `settings` / `project` 三档的风险是「多了一项能力」，而 `full` 的风险
/// 是「能改正文且事后才能发现」——它的安全网是审计与快照（C-008 / C-002 修订），
/// 不是事前拦截。这种能力不应该在握手时随手发出：客户端只要带着 token 重新
/// `initialize` 就能拿到，而用户根本不知道发过。
///
/// 所以 `full` 是**逐会话**的：会话先用普通 scope 连上，用户在设置页看到它、
/// 明确点「授予完整写入」，它才拿到；随时可以单独吊销。见
/// [`SessionRegistry::grant_full`] / [`SessionRegistry::revoke_full`]。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionScope {
    /// 只读：P0 的全部查询工具。
    Read,
    /// 额外允许 `settings.set`。
    Settings,
    /// 额外允许项目动作（`chapter.write` / `pipeline.*` / `gate.run`）。
    Project,
    /// 自动编排：同时满足 `Settings` 与 `Project` 两类要求，但**不**满足 `Full`。
    /// 「一个窗口跑完整流程」用这一档；直写正文仍需 `full`。只能逐会话授权。
    Auto,
    /// 完整写入：额外允许直写正文 / 正式记忆与 `undo_last`。
    /// 只能逐会话授权，不能在 `mcp_server_start` 时授予。
    Full,
}

impl SessionScope {
    /// 解析外部传入的 scope 名。未知值返回 `None`（调用方按参数错误处理，不猜）。
    ///
    /// 注意：能解析出 `Full` 不等于允许在连接时使用它——那是
    /// [`super::mcp_server_start`] 的判断，与本函数无关。
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(Self::Read),
            "settings" => Some(Self::Settings),
            "project" => Some(Self::Project),
            "auto" => Some(Self::Auto),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Settings => "settings",
            Self::Project => "project",
            Self::Auto => "auto",
            Self::Full => "full",
        }
    }

    /// 本 scope 是否满足 `required`。
    ///
    /// 只读要求任何 scope 都满足（只读永远可做）；写要求必须**同项**授权。
    /// `Full` 与 `Auto` 都同时满足 `Settings` 与 `Project` 两类写要求，`Full` 额外
    /// 满足自身。除此之外仍无全序——`Project` 不蕴含 `Settings`，反之亦然。
    ///
    /// 没有任何工具会要求 `Auto`：它是**被满足方**（组合档），不是被要求方。
    /// 这条说的是**工具需求侧**的约束（由 tools.rs 的
    /// `no_registered_tool_requires_auto_scope` 守住），不是 `satisfies` 的非自反性——
    /// `Auto.satisfies(Auto)` 仍为 true（偏序自反）。
    pub fn satisfies(self, required: Self) -> bool {
        match required {
            Self::Read => true,
            Self::Full => self == Self::Full,
            Self::Auto => self == Self::Auto,
            Self::Settings => matches!(self, Self::Settings | Self::Auto | Self::Full),
            Self::Project => matches!(self, Self::Project | Self::Auto | Self::Full),
        }
    }
}

/// MCP 工具曝光 Profile（按会话在 `initialize` 时冻结，防中途提权）。
///
/// 与 [`SessionScope`] 正交：
/// - `SessionScope` 管「授权边界」（只读 / 设置 / 项目 / 自动 / 直写）；
/// - `ToolProfile` 管「工具面裁剪」（订阅写作模式隐藏内部 LLM 管线工具，只暴露零 LLM 原语与受控写工具）。
///
/// 两者取交集（单调子集）：只有 `scope.satisfies(required) && profile.allows(name)` 才可见、可调。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToolProfile {
    /// 订阅写作主模式（Read 26 / Project 47 / Full 51 工具）：默认收敛档案，隐藏管理面（`settings.manage`/`mcp.admin`）与独立审校写回（`draft.record_review`），保留全部零 LLM 读写分域工具；仅 Full scope 解锁 `draft.accept`/`snapshot.commit`/`chapter.commit_bundle`/`canon.write`。
    #[default]
    WriterSub,
    /// 只读审查模式（Read 26 / Project & Full 27 工具：26 只读 + `draft.record_review`）：禁止正文/规划/不变量/结算/导航/导出写、正式章自动采纳与项目生命周期切换（用于独立上下文复核）。
    Reviewer,
    /// 架构规划模式（Read 26 / Project 40 / Full 42 工具）：聚焦开书/世界观/大纲/规划/角色/书规/运维与项目生命周期工具（Full 下开放 `snapshot.commit`/`canon.write`），不含正文写作/草稿写、`draft.accept`/`chapter.commit_bundle`、去 AI 规则写与整书导出。
    Architect,
    /// 全量兼容模式（全部 54 工具：Read 26 / Settings 28 / Project 48 / Auto 50 / Full 54）：需显式通过 `?profile=full-legacy` 或 `X-Niko-Profile: full-legacy` 声明。
    FullLegacy,
}

impl ToolProfile {
    pub const ALL: [ToolProfile; 4] = [
        Self::WriterSub,
        Self::Reviewer,
        Self::Architect,
        Self::FullLegacy,
    ];

    /// 严格解析 profile 名；未知或空值返回 `None`（fail-closed，不猜）。
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "writer-sub" => Some(Self::WriterSub),
            "reviewer" => Some(Self::Reviewer),
            "architect" => Some(Self::Architect),
            "full-legacy" => Some(Self::FullLegacy),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::WriterSub => "writer-sub",
            Self::Reviewer => "reviewer",
            Self::Architect => "architect",
            Self::FullLegacy => "full-legacy",
        }
    }

    /// 按 D1 强隔离策略校验已鉴权 Token 归属档位（`self`）是否允许本次请求的 `requested` Profile：
    /// - `WriterSub` / `Reviewer` / `Architect` 严格 1:1 封顶：缺省（`None`）回落自身，显式请求仅允许自身；
    /// - `FullLegacy` 作为兼容超集：缺省（`None`）维持最小权限默认收敛为 `WriterSub`，显式请求允许全部 4 档。
    pub fn permits_requested_profile(
        self,
        requested: Option<ToolProfile>,
    ) -> Result<ToolProfile, ToolProfile> {
        match (self, requested) {
            (Self::FullLegacy, None) => Ok(Self::WriterSub),
            (Self::FullLegacy, Some(target)) => Ok(target),
            (token_profile, None) => Ok(token_profile),
            (token_profile, Some(target)) if target == token_profile => Ok(token_profile),
            (_, Some(forbidden)) => Err(forbidden),
        }
    }
}

/// 一条活跃会话。
#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionInfo {
    pub id: String,
    /// 该会话被授予的权限域（`initialize` 时从服务端继承）。
    pub scope: SessionScope,
    /// 该会话在 `initialize` 时冻结的工具曝光 Profile（后续请求不可切换或提权）。
    pub profile: ToolProfile,
    /// 签发该会话的 Bearer Token 归属 Profile（D2 会话隔离边界，不参与序列化以保持前端 JSON 兼容）。
    #[serde(skip)]
    pub token_profile: ToolProfile,
    /// 该会话在 `initialize` 时确定的工具命名线格式（不参与序列化以保持前端 JSON 兼容）。
    #[serde(skip)]
    pub tool_naming: ToolNamingStyle,
    /// 该会话在 `initialize` 时冻结的工具曝光密度模式（`Full` 或 `Compact`）。
    #[serde(skip)]
    pub exposure_mode: ToolExposureMode,
    /// 建立连接的时间（unix 毫秒）。
    pub connected_at: u64,
    /// 最近一次调用的时间（unix 毫秒）。
    pub last_call_at: u64,
    /// 累计请求数。
    pub calls: u64,
    /// 是否被用户**逐会话**授予了完整写入（`full`）。
    ///
    /// 与 `scope` 分开存：`scope` 是连接时继承的上限，本字段是用户事后单独加的
    /// 一次性授权，两者叠加才是有效权限（见 [`SessionRegistry::effective_scope`]）。
    pub full_granted: bool,
    /// 是否被用户**逐会话**授予了自动编排（`auto` = settings + project）。
    ///
    /// 与 `full_granted` 分开：`auto` 不含直写正文。两者同时为真时以 `full` 为准
    /// （见 [`SessionRegistry::effective_scope`]）。
    pub auto_granted: bool,
    /// 客户端在 `initialize` 握手中上报的 `clientInfo.name`（经清洗截断）。
    pub client_name: Option<String>,
    /// 客户端在 `initialize` 握手中上报的 `clientInfo.version`（经清洗截断）。
    pub client_version: Option<String>,
    /// 该会话当前绑定的项目根路径（`None` 表示尚未绑定项目）。
    pub bound_project_path: Option<String>,
    /// 项目绑定代际：初始为 `0`，每次有效打开或切换项目递增 `1`。
    pub project_generation: u64,
    /// 已通过安全规范化校验的绑定路径缓存键（供热路径 O(1) 快速比对，不参与序列化）。
    #[serde(skip)]
    pub(crate) verified_bound_key: Option<String>,
    /// 已通过 `paths_refer_to_same_project` 校验的前端路径拼写别名（如 Windows 斜杠/大小写变体），
    /// 用于状态桥后续调用直接 O(1) 单往返命中；绑定切换或清除时失效，不参与序列化。
    #[serde(skip)]
    pub(crate) frontend_project_alias: Option<String>,
}

impl SessionInfo {
    /// 绑定或切换该会话关联的项目路径，并将 `project_generation` 单调递增 `1`。
    /// 空路径将被忽略并保留原代际。
    pub fn bind_project(&mut self, project_path: impl AsRef<str>) -> u64 {
        let trimmed = project_path.as_ref().trim();
        if trimmed.is_empty() {
            return self.project_generation;
        }
        self.bound_project_path = Some(trimmed.to_string());
        self.project_generation = self.project_generation.saturating_add(1);
        self.verified_bound_key = None;
        self.frontend_project_alias = None;
        self.project_generation
    }

    /// 清除该会话当前绑定的项目路径（保留单调代际不归零）。
    pub fn clear_bound_project(&mut self) {
        self.bound_project_path = None;
        self.verified_bound_key = None;
        self.frontend_project_alias = None;
    }
}

#[derive(Default)]
pub(super) struct SessionTable {
    pub(super) entries: HashMap<String, SessionInfo>,
    /// 逐会话限时限次细粒度 Full 授权租约（#219-3，与 `SessionInfo.full_granted` 联动，不破坏 IPC 线格式）。
    pub(super) full_leases: HashMap<String, FullGrantLease>,
    pub(super) last_full_eviction_ms: Option<u64>,
    /// 已被显式删除/断开的会话 ID 墓碑（绝不允许经回环重水复活）。
    pub(super) revoked_ids: HashSet<String>,
    /// #202.4: 在 `table` 互斥锁内单调递增的快照序号，防止乱序并发落盘覆盖新态。
    pub(super) snapshot_seq: u64,
}

/// 会话表。
#[derive(Default)]
pub struct SessionRegistry {
    pub(super) table: Mutex<SessionTable>,
    pub(super) persistence: Option<super::session_persistence::SessionPersistence>,
    pub(super) loopback_rehydrate: AtomicBool,
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// 在已持 `self.table` 互斥锁内递增单调序号并拍摄确定性排序快照（#202.4）。
    pub(super) fn capture_snapshot_locked(table: &mut SessionTable) -> (u64, Vec<SessionInfo>) {
        table.snapshot_seq = table.snapshot_seq.saturating_add(1);
        let mut items: Vec<SessionInfo> = table.entries.values().cloned().collect();
        items.sort_by(|a, b| {
            a.connected_at
                .cmp(&b.connected_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        (table.snapshot_seq, items)
    }

    /// 新建会话，返回会话 id。`scope` 是该会话被授予的权限域。
    pub fn create(&self, scope: SessionScope) -> String {
        self.create_at(scope, now_ms())
    }

    /// 新建带客户端身份元数据的会话（默认 `ToolProfile::WriterSub`），返回会话 id。
    pub fn create_with_client(
        &self,
        scope: SessionScope,
        client_name: Option<String>,
        client_version: Option<String>,
    ) -> String {
        self.create_at_with_client_and_profile(
            scope,
            now_ms(),
            client_name,
            client_version,
            ToolProfile::WriterSub,
        )
    }

    /// 新建带客户端身份元数据与冻结 `ToolProfile` 的会话（归属 Token 档位默认同 `profile`），返回会话 id。
    pub fn create_with_client_and_profile(
        &self,
        scope: SessionScope,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
    ) -> String {
        self.create_at_with_client_profile_and_token(
            scope,
            now_ms(),
            client_name,
            client_version,
            profile,
            profile,
        )
    }

    /// 新建带客户端身份元数据、冻结 `ToolProfile` 与签发 Token 档位的会话，返回会话 id。
    pub fn create_with_client_profile_and_token(
        &self,
        scope: SessionScope,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
    ) -> String {
        self.create_with_client_profile_token_and_naming(
            scope,
            client_name,
            client_version,
            profile,
            token_profile,
            ToolNamingStyle::Dot,
        )
    }

    /// 新建带客户端身份元数据、冻结 `ToolProfile`、签发 Token 档位与工具命名风格的会话，返回会话 id。
    pub fn create_with_client_profile_token_and_naming(
        &self,
        scope: SessionScope,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
    ) -> String {
        self.create_with_client_profile_token_naming_and_mode(
            scope,
            client_name,
            client_version,
            profile,
            token_profile,
            tool_naming,
            ToolExposureMode::Full,
        )
    }

    /// 新建带客户端身份元数据、冻结 `ToolProfile`、签发 Token 档位、工具命名风格与曝光密度的会话。
    #[allow(clippy::too_many_arguments)]
    pub fn create_with_client_profile_token_naming_and_mode(
        &self,
        scope: SessionScope,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
    ) -> String {
        self.create_at_with_client_profile_token_naming_and_mode(
            scope,
            now_ms(),
            client_name,
            client_version,
            profile,
            token_profile,
            tool_naming,
            exposure_mode,
        )
    }

    /// 清理所有已超过 [`SESSION_IDLE_TTL_MS`] 的空闲会话。
    pub fn evict_expired(&self) {
        self.evict_expired_at(now_ms());
    }

    /// 按指定时间戳清理空闲过期会话。
    pub fn evict_expired_at(&self, now: u64) {
        let mut guard = self.lock();
        evict_expired_locked(&mut guard.entries, now);
        prune_orphan_leases_locked(&mut guard);
        guard.last_full_eviction_ms = Some(now);
    }

    /// 指定时间戳新建会话：先淘汰超过 [`SESSION_IDLE_TTL_MS`] 的空闲会话，
    /// 若仍达到 [`MAX_SESSIONS`] 则淘汰最久未活跃项。
    pub fn create_at(&self, scope: SessionScope, now: u64) -> String {
        self.create_at_with_client(scope, now, None, None)
    }

    /// 指定时间戳新建带客户端身份元数据的会话（默认 `ToolProfile::WriterSub`）：
    /// 先淘汰超过 [`SESSION_IDLE_TTL_MS`] 的空闲会话，若仍达到 [`MAX_SESSIONS`] 则淘汰最久未活跃项。
    pub fn create_at_with_client(
        &self,
        scope: SessionScope,
        now: u64,
        client_name: Option<String>,
        client_version: Option<String>,
    ) -> String {
        self.create_at_with_client_and_profile(
            scope,
            now,
            client_name,
            client_version,
            ToolProfile::WriterSub,
        )
    }

    /// 指定时间戳新建带客户端身份元数据与冻结 `ToolProfile` 的会话（归属 Token 档位默认同 `profile`）：
    /// 先淘汰超过 [`SESSION_IDLE_TTL_MS`] 的空闲会话，若仍达到 [`MAX_SESSIONS`] 则淘汰最久未活跃项。
    pub fn create_at_with_client_and_profile(
        &self,
        scope: SessionScope,
        now: u64,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
    ) -> String {
        self.create_at_with_client_profile_and_token(
            scope,
            now,
            client_name,
            client_version,
            profile,
            profile,
        )
    }

    /// 指定时间戳新建带客户端身份元数据、冻结 `ToolProfile` 与签发 Token 档位的会话：
    /// 先淘汰超过 [`SESSION_IDLE_TTL_MS`] 的空闲会话，若仍达到 [`MAX_SESSIONS`] 则淘汰最久未活跃项。
    pub fn create_at_with_client_profile_and_token(
        &self,
        scope: SessionScope,
        now: u64,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
    ) -> String {
        self.create_at_with_client_profile_token_and_naming(
            scope,
            now,
            client_name,
            client_version,
            profile,
            token_profile,
            ToolNamingStyle::Dot,
        )
    }

    /// 指定时间戳新建带客户端身份元数据、冻结 `ToolProfile`、签发 Token 档位与工具命名风格的会话。
    #[allow(clippy::too_many_arguments)]
    pub fn create_at_with_client_profile_token_and_naming(
        &self,
        scope: SessionScope,
        now: u64,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
    ) -> String {
        self.create_at_with_client_profile_token_naming_and_mode(
            scope,
            now,
            client_name,
            client_version,
            profile,
            token_profile,
            tool_naming,
            ToolExposureMode::Full,
        )
    }

    /// 指定时间戳新建带客户端身份元数据、冻结 `ToolProfile`、签发 Token 档位、工具命名风格与曝光密度的会话。
    #[allow(clippy::too_many_arguments)]
    pub fn create_at_with_client_profile_token_naming_and_mode(
        &self,
        scope: SessionScope,
        now: u64,
        client_name: Option<String>,
        client_version: Option<String>,
        profile: ToolProfile,
        token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
    ) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let mut guard = self.lock();
        evict_expired_locked(&mut guard.entries, now);
        guard.last_full_eviction_ms = Some(now);
        while guard.entries.len() >= MAX_SESSIONS {
            let oldest_key = guard
                .entries
                .iter()
                .min_by(|(ka, a), (kb, b)| {
                    a.last_call_at
                        .cmp(&b.last_call_at)
                        .then_with(|| a.connected_at.cmp(&b.connected_at))
                        .then_with(|| ka.cmp(kb))
                })
                .map(|(k, _)| k.clone());
            let Some(key) = oldest_key else {
                break;
            };
            guard.entries.remove(&key);
            guard.full_leases.remove(&key);
        }
        prune_orphan_leases_locked(&mut guard);
        guard.entries.insert(
            id.clone(),
            SessionInfo {
                id: id.clone(),
                scope,
                profile,
                token_profile,
                tool_naming,
                exposure_mode,
                connected_at: now,
                last_call_at: now,
                calls: 0,
                full_granted: false,
                auto_granted: false,
                client_name,
                client_version,
                bound_project_path: None,
                project_generation: 0,
                verified_bound_key: None,
                frontend_project_alias: None,
            },
        );
        let (seq, snapshot) = Self::capture_snapshot_locked(&mut guard);
        drop(guard);
        self.persist_snapshot(seq, &snapshot);
        id
    }

    /// 单次加锁完成会话存在性校验、单条 O(1) TTL 检查、30s 摊还全表过期驱逐、
    /// Token 归属校验（D2 反预言机隔离）、冻结 `ToolProfile` 比对与活跃时间/计数刷新。
    pub fn validate_and_touch(
        &self,
        id: &str,
        caller_token_profile: ToolProfile,
        requested_profile: Option<ToolProfile>,
    ) -> ValidateSessionOutcome {
        self.validate_and_touch_at(id, caller_token_profile, requested_profile, now_ms())
    }

    /// 指定时间戳执行单锁会话校验与刷新（测试与确定性时钟用）。
    pub fn validate_and_touch_at(
        &self,
        id: &str,
        caller_token_profile: ToolProfile,
        requested_profile: Option<ToolProfile>,
        now: u64,
    ) -> ValidateSessionOutcome {
        let mut guard = self.lock();
        let should_evict_all = match guard.last_full_eviction_ms {
            None => true,
            Some(last) => {
                now < last || now.saturating_sub(last) >= SESSION_FULL_EVICTION_INTERVAL_MS
            }
        };
        if should_evict_all {
            evict_expired_locked(&mut guard.entries, now);
            prune_orphan_leases_locked(&mut guard);
            guard.last_full_eviction_ms = Some(now);
        }
        if let Some(session) = guard.entries.get(id) {
            if now.saturating_sub(session.last_call_at) >= SESSION_IDLE_TTL_MS {
                guard.entries.remove(id);
                guard.full_leases.remove(id);
                return ValidateSessionOutcome::UnknownOrExpired;
            }
        }
        // #219-3：惰性校验限时限次 Full 租约是否已过 TTL 或次数归零，失效则立即撤销并回落基础 scope
        expire_full_lease_if_needed_locked(&mut guard, id, now / 1000);
        let Some(session) = guard.entries.get_mut(id) else {
            return ValidateSessionOutcome::UnknownOrExpired;
        };
        // D2 反存在性预言机：跨 Token 携带他人 Mcp-Session-Id 必须返回与未知会话完全一致的 UnknownOrExpired，
        // 且不得修改 calls / last_call_at，也不得泄露目标会话冻结的 profile。
        if session.token_profile != caller_token_profile {
            return ValidateSessionOutcome::UnknownOrExpired;
        }
        if let Some(req_prof) = requested_profile {
            if req_prof != session.profile {
                return ValidateSessionOutcome::ProfileMismatch {
                    frozen: session.profile,
                };
            }
        }
        session.last_call_at = now;
        session.calls += 1;
        ValidateSessionOutcome::Valid {
            scope: effective_scope_of(session),
            profile: session.profile,
            tool_naming: session.tool_naming,
            exposure_mode: session.exposure_mode,
        }
    }

    /// 记录一次调用。未知或已超空闲 TTL 的 id 返回 `false`（过期项同时驱逐，不新建、不报错）。
    pub fn touch(&self, id: &str) -> bool {
        self.touch_at(id, now_ms())
    }

    /// 指定时间戳记录一次调用。未知或已超空闲 TTL 的 id 返回 `false`。
    pub fn touch_at(&self, id: &str, now: u64) -> bool {
        let mut guard = self.lock();
        if let Some(session) = guard.entries.get(id) {
            if now.saturating_sub(session.last_call_at) >= SESSION_IDLE_TTL_MS {
                guard.entries.remove(id);
                guard.full_leases.remove(id);
                return false;
            }
        }
        match guard.entries.get_mut(id) {
            Some(session) => {
                session.last_call_at = now;
                session.calls += 1;
                true
            }
            None => false,
        }
    }

    /// 取某会话的权限域。未知 id 返回 `None`（调用方按**最小权限**处理，不隐式创建）。
    pub fn scope_of(&self, id: &str) -> Option<SessionScope> {
        self.lock().entries.get(id).map(|s| s.scope)
    }

    /// 取某会话在 `initialize` 时冻结的工具 Profile。未知 id 返回 `None`。
    pub fn profile_of(&self, id: &str) -> Option<ToolProfile> {
        self.lock().entries.get(id).map(|s| s.profile)
    }

    /// 取某会话创建时绑定的 Bearer Token 归属档位。未知 id 返回 `None`。
    pub fn token_profile_of(&self, id: &str) -> Option<ToolProfile> {
        self.lock().entries.get(id).map(|s| s.token_profile)
    }

    /// 某会话**实际生效**的权限域：普通 scope 叠加逐会话 `full` / `auto` 授权。
    ///
    /// 这是唯一应该用来做权限闸门的入口。直接读 `scope_of` 会漏掉逐会话授权，
    /// 而两处各读一半是权限系统最经典的漏法。优先级：`full` > `auto` > 连接时的 scope。
    pub fn effective_scope(&self, id: &str) -> Option<SessionScope> {
        let mut guard = self.lock();
        expire_full_lease_if_needed_locked(&mut guard, id, now_secs());
        let session = guard.entries.get(id)?;
        Some(effective_scope_of(session))
    }

    /// 原地同步全部活跃会话的基础权限域（服务端热切权限域时调用，无需重启断连）。
    ///
    /// 降级保护：当新权限域低于 `Full` 时同步收回逐会话 `full_granted`，低于 `Auto` 时同步收回
    /// 逐会话 `auto_granted`，确保降级立即生效而非被旧授权穿透。
    pub fn sync_all_base_scopes(&self, next: SessionScope) -> usize {
        let (count, snap) = {
            let mut guard = self.lock();
            for session in guard.entries.values_mut() {
                session.scope = next;
                if next != SessionScope::Full {
                    session.full_granted = false;
                }
                if !matches!(next, SessionScope::Auto | SessionScope::Full) {
                    session.auto_granted = false;
                }
            }
            if next != SessionScope::Full {
                guard.full_leases.clear();
            }
            let count = guard.entries.len();
            let snap = if self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (count, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        count
    }

    /// 授予某会话完整写入（无租约限制；若此前存在限时租约则覆盖清空）。未知 id 返回 `false`（不隐式创建会话）。
    pub fn grant_full(&self, id: &str) -> bool {
        let mut guard = self.lock();
        if let Some(session) = guard.entries.get_mut(id) {
            session.full_granted = true;
            guard.full_leases.remove(id);
            true
        } else {
            false
        }
    }

    /// 吊销某会话的完整写入（不影响它原有的 scope；同步清空限时 Full 租约）。未知 id 返回 `false`。
    pub fn revoke_full(&self, id: &str) -> bool {
        let mut guard = self.lock();
        if let Some(session) = guard.entries.get_mut(id) {
            session.full_granted = false;
            guard.full_leases.remove(id);
            true
        } else {
            false
        }
    }

    /// 某会话是否被授予了完整写入。
    pub fn has_full(&self, id: &str) -> bool {
        self.lock()
            .entries
            .get(id)
            .map(|s| s.full_granted)
            .unwrap_or(false)
    }

    /// 授予某会话自动编排（`auto` = settings + project，不含直写正文）。
    ///
    /// 未知 id 返回 `false`（不隐式创建会话）——与 [`Self::grant_full`] 同理。
    pub fn grant_auto(&self, id: &str) -> bool {
        let mut guard = self.lock();
        match guard.entries.get_mut(id) {
            Some(session) => {
                session.auto_granted = true;
                true
            }
            None => false,
        }
    }

    /// 吊销某会话的自动编排（不影响它原有的 scope 与 `full` 授权）。
    pub fn revoke_auto(&self, id: &str) -> bool {
        let mut guard = self.lock();
        match guard.entries.get_mut(id) {
            Some(session) => {
                session.auto_granted = false;
                true
            }
            None => false,
        }
    }

    /// 某会话是否被授予了自动编排。
    pub fn has_auto(&self, id: &str) -> bool {
        self.lock()
            .entries
            .get(id)
            .map(|s| s.auto_granted)
            .unwrap_or(false)
    }

    /// 为指定会话绑定/切换项目路径并递增 `project_generation`。未知会话或空路径返回 `None`。
    pub fn bind_project(&self, id: &str, project_path: impl AsRef<str>) -> Option<u64> {
        let trimmed = project_path.as_ref().trim();
        if trimmed.is_empty() {
            return None;
        }
        let (generation, snap) = {
            let mut guard = self.lock();
            let generation = guard.entries.get_mut(id)?.bind_project(trimmed);
            let snap = if self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (generation, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        Some(generation)
    }

    /// 为指定会话绑定经安全规范化验证的项目路径，同时缓存热路径比对键。
    pub(crate) fn bind_verified_project(
        &self,
        id: &str,
        canonical_project_path: impl AsRef<str>,
    ) -> Option<u64> {
        let trimmed = canonical_project_path.as_ref().trim();
        if trimmed.is_empty() {
            return None;
        }
        let (generation, snap) = {
            let mut guard = self.lock();
            let session = guard.entries.get_mut(id)?;
            let gen = session.bind_project(trimmed);
            session.verified_bound_key = Some(trimmed.to_string());
            let snap = if self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (gen, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        Some(generation)
    }

    /// 若会话尚未绑定项目，则原子写入初始绑定基线；若已绑定则直接返回当前 `(bound_project_path, project_generation)`。
    pub fn bind_project_if_unbound(
        &self,
        id: &str,
        project_path: impl AsRef<str>,
    ) -> Option<(String, u64)> {
        let trimmed = project_path.as_ref().trim();
        if trimmed.is_empty() {
            return None;
        }
        let (result, snap) = {
            let mut guard = self.lock();
            let (res, changed) = {
                let session = guard.entries.get_mut(id)?;
                if let Some(existing) = session.bound_project_path.clone() {
                    ((existing, session.project_generation), false)
                } else {
                    let next_gen = session.bind_project(trimmed);
                    ((trimmed.to_string(), next_gen), true)
                }
            };
            let snap = if changed && self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (res, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        Some(result)
    }

    /// 查询指定会话在当前代际下是否已缓存并校验过相同的绑定路径。
    pub(crate) fn is_verified_bound_project(&self, id: &str, generation: u64, path: &str) -> bool {
        let guard = self.lock();
        guard.entries.get(id).is_some_and(|session| {
            session.project_generation == generation
                && session.verified_bound_key.as_deref() == Some(path)
        })
    }

    /// 在通过 `paths_refer_to_same_project` 校验后，为对应代际写入热路径绑定缓存键。
    pub(crate) fn cache_verified_bound_project(&self, id: &str, generation: u64, path: &str) {
        let mut guard = self.lock();
        if let Some(session) = guard.entries.get_mut(id) {
            if session.project_generation == generation
                && session.bound_project_path.as_deref() == Some(path)
            {
                session.verified_bound_key = Some(path.to_string());
            }
        }
    }

    /// 缓存已通过 `paths_refer_to_same_project` 校验的前端激活路径拼写别名；
    /// 仅当会话当前绑定路径仍等于 `bound` 时生效，防止跨项目切换串写。
    pub(crate) fn cache_frontend_project_alias(&self, id: &str, bound: &str, alias: &str) {
        let trimmed_alias = alias.trim();
        if trimmed_alias.is_empty() {
            return;
        }
        let mut guard = self.lock();
        if let Some(session) = guard.entries.get_mut(id) {
            if session.bound_project_path.as_deref() == Some(bound) {
                if trimmed_alias == bound {
                    session.frontend_project_alias = None;
                } else {
                    session.frontend_project_alias = Some(trimmed_alias.to_string());
                }
            }
        }
    }

    /// 原子读取指定会话当前绑定的项目根路径及其已缓存的前端路径别名。
    pub(crate) fn bound_project_and_alias_of(&self, id: &str) -> Option<(String, Option<String>)> {
        let guard = self.lock();
        let session = guard.entries.get(id)?;
        let bound = session.bound_project_path.clone()?;
        Some((bound, session.frontend_project_alias.clone()))
    }

    /// 清除指定会话的项目绑定。未知会话返回 `false`。
    pub fn clear_bound_project(&self, id: &str) -> bool {
        let mut guard = self.lock();
        match guard.entries.get_mut(id) {
            Some(session) => {
                session.clear_bound_project();
                true
            }
            None => false,
        }
    }

    /// 查询指定会话当前绑定的项目根路径。
    pub fn bound_project_of(&self, id: &str) -> Option<String> {
        self.lock()
            .entries
            .get(id)
            .and_then(|s| s.bound_project_path.clone())
    }

    /// 查询指定会话的项目绑定代际。未知会话返回 `None`。
    pub fn project_generation_of(&self, id: &str) -> Option<u64> {
        self.lock().entries.get(id).map(|s| s.project_generation)
    }

    /// 原子读取指定会话的项目绑定快照 `(bound_project_path, project_generation)`。
    pub fn project_binding_of(&self, id: &str) -> Option<(Option<String>, u64)> {
        self.lock()
            .entries
            .get(id)
            .map(|s| (s.bound_project_path.clone(), s.project_generation))
    }

    /// 当前会话快照，按连接时间升序（稳定顺序，避免界面列表跳动）。
    pub fn list(&self) -> Vec<SessionInfo> {
        let guard = self.lock();
        let mut out: Vec<SessionInfo> = guard.entries.values().cloned().collect();
        out.sort_by_key(|s| (s.connected_at, s.id.clone()));
        out
    }

    /// 会话数。
    pub fn len(&self) -> usize {
        self.lock().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 主动移除指定会话。返回是否存在并已移除。
    pub fn remove(&self, id: &str) -> bool {
        let (removed, snap) = {
            let mut guard = self.lock();
            let existed = guard.entries.remove(id).is_some();
            if existed {
                guard.full_leases.remove(id);
                if guard.revoked_ids.len() >= MAX_REVOKED_SESSION_IDS {
                    guard.revoked_ids.clear();
                }
                guard.revoked_ids.insert(id.to_string());
            }
            let snap = if existed && self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (existed, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        removed
    }

    /// 按签发 Token 归属档位移除指定会话（MCP Streamable HTTP `DELETE /mcp` 使用，D2 反预言机隔离）。
    ///
    /// 仅当 `session.token_profile == caller_token_profile` 时才移除并返回 `true`；
    /// 跨 Token 或未知会话均静默无操作返回 `false`，绝不终止或探测他人活跃会话。
    pub fn remove_for_token(&self, id: &str, caller_token_profile: ToolProfile) -> bool {
        let (removed, snap) = {
            let mut guard = self.lock();
            let existed = if guard
                .entries
                .get(id)
                .is_some_and(|session| session.token_profile == caller_token_profile)
            {
                let existed = guard.entries.remove(id).is_some();
                if existed {
                    guard.full_leases.remove(id);
                    if guard.revoked_ids.len() >= MAX_REVOKED_SESSION_IDS {
                        guard.revoked_ids.clear();
                    }
                    guard.revoked_ids.insert(id.to_string());
                }
                existed
            } else {
                false
            };
            let snap = if existed && self.persistence.is_some() {
                Some(Self::capture_snapshot_locked(&mut guard))
            } else {
                None
            };
            (existed, snap)
        };
        if let Some((seq, snapshot)) = snap {
            self.persist_snapshot(seq, &snapshot);
        }
        removed
    }

    /// 清空（停止服务时调用：监听一停，握手过期的会话就不该继续显示为"连着"）。
    pub fn clear(&self) {
        let mut guard = self.lock();
        guard.entries.clear();
        guard.full_leases.clear();
        guard.last_full_eviction_ms = None;
    }

    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, SessionTable> {
        match self.table.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

pub(super) fn effective_scope_of(session: &SessionInfo) -> SessionScope {
    if session.full_granted || session.scope == SessionScope::Full {
        SessionScope::Full
    } else if session.auto_granted || session.scope == SessionScope::Auto {
        SessionScope::Auto
    } else {
        session.scope
    }
}

pub(super) fn evict_expired_locked(guard: &mut HashMap<String, SessionInfo>, now: u64) {
    guard.retain(|_, info| now.saturating_sub(info.last_call_at) < SESSION_IDLE_TTL_MS);
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_returns_distinct_ids() {
        let reg = SessionRegistry::new();
        let a = reg.create(SessionScope::Read);
        let b = reg.create(SessionScope::Read);
        assert_ne!(a, b);
        assert_eq!(reg.len(), 2);
    }

    #[test]
    fn touch_unknown_id_is_false_and_does_not_create() {
        let reg = SessionRegistry::new();
        assert!(!reg.touch("never-created"));
        assert_eq!(reg.len(), 0, "未知 id 不得被隐式创建");
    }

    #[test]
    fn touch_updates_call_count_and_last_call() {
        let reg = SessionRegistry::new();
        let id = reg.create(SessionScope::Read);
        let before = reg.list()[0].last_call_at;
        assert!(reg.touch(&id));
        assert!(reg.touch(&id));
        let after = reg.list()[0].clone();
        assert_eq!(after.calls, 2);
        assert!(after.last_call_at >= before);
        assert_eq!(after.scope, SessionScope::Read, "默认授予的是只读域");
    }

    #[test]
    fn list_is_sorted_by_connected_at() {
        let reg = SessionRegistry::new();
        for _ in 0..5 {
            reg.create(SessionScope::Read);
        }
        let list = reg.list();
        let mut sorted = list.clone();
        sorted.sort_by_key(|s| (s.connected_at, s.id.clone()));
        assert_eq!(
            list.iter().map(|s| &s.id).collect::<Vec<_>>(),
            sorted.iter().map(|s| &s.id).collect::<Vec<_>>()
        );
    }

    #[test]
    fn scope_is_inherited_at_create_and_looked_up_by_id() {
        let reg = SessionRegistry::new();
        let read_id = reg.create(SessionScope::Read);
        let settings_id = reg.create(SessionScope::Settings);
        assert_eq!(reg.scope_of(&read_id), Some(SessionScope::Read));
        assert_eq!(reg.scope_of(&settings_id), Some(SessionScope::Settings));
        // 未知 id 不得隐式创建，也不得默认给高权限。
        assert_eq!(reg.scope_of("never-created"), None);
    }

    #[test]
    fn scope_parse_rejects_unknown() {
        assert_eq!(SessionScope::parse("read"), Some(SessionScope::Read));
        assert_eq!(
            SessionScope::parse("settings"),
            Some(SessionScope::Settings)
        );
        assert_eq!(SessionScope::parse("project"), Some(SessionScope::Project));
        assert_eq!(SessionScope::parse("full"), Some(SessionScope::Full));
        assert_eq!(SessionScope::parse("admin"), None);
        assert_eq!(SessionScope::parse(""), None);
    }

    #[test]
    fn scope_satisfies_does_not_leak_across_kinds() {
        for s in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
            SessionScope::Full,
        ] {
            assert!(s.satisfies(SessionScope::Read), "{s:?} 应满足 Read");
        }
        assert!(SessionScope::Settings.satisfies(SessionScope::Settings));
        assert!(
            !SessionScope::Project.satisfies(SessionScope::Settings),
            "Project 不得顺带拿到设置写权限"
        );
        assert!(SessionScope::Project.satisfies(SessionScope::Project));
        assert!(
            !SessionScope::Settings.satisfies(SessionScope::Project),
            "Settings 不得顺带拿到项目动作权限"
        );
        assert!(!SessionScope::Read.satisfies(SessionScope::Settings));
        assert!(!SessionScope::Read.satisfies(SessionScope::Project));
        // Full 是唯一的超集；但它只能被显式授予，不能从连接时的 scope 得到。
        assert!(SessionScope::Full.satisfies(SessionScope::Settings));
        assert!(SessionScope::Full.satisfies(SessionScope::Project));
        assert!(SessionScope::Full.satisfies(SessionScope::Full));
        for s in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
        ] {
            assert!(
                !s.satisfies(SessionScope::Full),
                "{s:?} 不得顺带拿到完整写入"
            );
        }
    }

    #[test]
    fn auto_satisfies_both_write_kinds_but_never_full() {
        // auto 存在的理由：一个窗口同时要改设置 + 起项目动作。
        assert!(SessionScope::Auto.satisfies(SessionScope::Settings));
        assert!(SessionScope::Auto.satisfies(SessionScope::Project));
        assert!(SessionScope::Auto.satisfies(SessionScope::Read));
        assert!(
            !SessionScope::Auto.satisfies(SessionScope::Full),
            "auto 不得顺带拿到直写正文"
        );
        // 自反性：被要求时自己当然满足自己（required=Auto 时 Auto 通过）。
        // 「auto 不得成为被要求方」是**工具需求侧**的不变量，由 tools.rs 的
        // no_registered_tool_requires_auto_scope 守住——用 satisfies 的非自反性
        // 去表达它会破坏偏序语义，也会让 future 的 required=Auto 分支无故失效。
        assert!(
            SessionScope::Auto.satisfies(SessionScope::Auto),
            "satisfies 是自反的：required=auto 时 auto 必须通过"
        );
        // 反向不成立：单档不得冒充组合档。
        assert!(!SessionScope::Settings.satisfies(SessionScope::Auto));
        assert!(!SessionScope::Project.satisfies(SessionScope::Auto));
        // 解析与序列化名字稳定（写进文档与客户端配置的就是这两个字）。
        assert_eq!(SessionScope::parse("auto"), Some(SessionScope::Auto));
        assert_eq!(SessionScope::Auto.as_str(), "auto");
    }

    #[test]
    fn auto_is_per_session_and_revocable() {
        let reg = SessionRegistry::new();
        let a = reg.create(SessionScope::Project);
        let b = reg.create(SessionScope::Project);
        assert!(!reg.has_auto(&a), "新建会话不得自带自动编排");

        assert!(reg.grant_auto(&a));
        assert!(reg.has_auto(&a));
        assert!(!reg.has_auto(&b), "逐会话：授予 a 不得连带 b");
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Auto));
        assert_eq!(reg.effective_scope(&b), Some(SessionScope::Project));
        // 基础 scope 不被改写：吊销后回到 Project。
        assert_eq!(reg.scope_of(&a), Some(SessionScope::Project));

        assert!(reg.revoke_auto(&a));
        assert!(!reg.has_auto(&a));
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Project));

        assert!(!reg.grant_auto("never-created"));
        assert!(!reg.revoke_auto("never-created"));
        assert!(!reg.has_auto("never-created"));
    }

    #[test]
    fn full_outranks_auto() {
        // 两档同时授予时以更强的为准；吊销 full 后回落到 auto 而不是连接时的 scope。
        let reg = SessionRegistry::new();
        let id = reg.create(SessionScope::Read);
        reg.grant_auto(&id);
        reg.grant_full(&id);
        assert_eq!(reg.effective_scope(&id), Some(SessionScope::Full));
        reg.revoke_full(&id);
        assert_eq!(reg.effective_scope(&id), Some(SessionScope::Auto));
        reg.revoke_auto(&id);
        assert_eq!(reg.effective_scope(&id), Some(SessionScope::Read));
    }

    #[test]
    fn clear_drops_auto_grants_too() {
        let reg = SessionRegistry::new();
        let id = reg.create(SessionScope::Read);
        reg.grant_auto(&id);
        reg.clear();
        assert!(!reg.has_auto(&id));
        assert_eq!(reg.effective_scope(&id), None);
    }

    #[test]
    fn full_is_per_session_and_revocable() {
        let reg = SessionRegistry::new();
        let a = reg.create(SessionScope::Project);
        let b = reg.create(SessionScope::Project);
        assert!(!reg.has_full(&a), "新建会话不得自带完整写入");
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Project));

        assert!(reg.grant_full(&a));
        assert!(reg.has_full(&a));
        // 逐会话：授予 a 不得连带 b。
        assert!(!reg.has_full(&b));
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Full));
        assert_eq!(reg.effective_scope(&b), Some(SessionScope::Project));
        // 基础 scope 不被改写：吊销后回到 Project，不是回到 Read。
        assert_eq!(reg.scope_of(&a), Some(SessionScope::Project));

        assert!(reg.revoke_full(&a));
        assert!(!reg.has_full(&a));
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Project));

        // 未知会话不隐式创建、不报错。
        assert!(!reg.grant_full("never-created"));
        assert!(!reg.revoke_full("never-created"));
        assert!(!reg.has_full("never-created"));
        assert_eq!(reg.effective_scope("never-created"), None);
        assert_eq!(reg.len(), 2);
    }

    #[test]
    fn clear_drops_full_grants_too() {
        // 监听一停会话就清空，重连是新会话，不能继承上一次的完整写入授权。
        let reg = SessionRegistry::new();
        let id = reg.create(SessionScope::Read);
        reg.grant_full(&id);
        reg.clear();
        assert!(!reg.has_full(&id));
        assert_eq!(reg.effective_scope(&id), None);
    }

    #[test]
    fn sync_all_base_scopes_upgrades_and_revokes_downgraded_grants() {
        let reg = SessionRegistry::new();
        let a = reg.create(SessionScope::Read);
        let b = reg.create(SessionScope::Project);
        reg.grant_auto(&a);
        reg.grant_full(&b);

        assert_eq!(reg.sync_all_base_scopes(SessionScope::Full), 2);
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Full));
        assert_eq!(reg.effective_scope(&b), Some(SessionScope::Full));

        assert_eq!(reg.sync_all_base_scopes(SessionScope::Auto), 2);
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Auto));
        assert_eq!(reg.effective_scope(&b), Some(SessionScope::Auto));
        assert!(!reg.has_full(&b));

        assert_eq!(reg.sync_all_base_scopes(SessionScope::Read), 2);
        assert_eq!(reg.effective_scope(&a), Some(SessionScope::Read));
        assert_eq!(reg.effective_scope(&b), Some(SessionScope::Read));
        assert!(!reg.has_auto(&a));
    }

    #[test]
    fn clear_empties_registry() {
        let reg = SessionRegistry::new();
        reg.create(SessionScope::Read);
        reg.clear();
        assert!(reg.is_empty());
    }

    #[test]
    fn create_at_evicts_least_recently_active_when_full() {
        let reg = SessionRegistry::new();
        let mut ids = Vec::with_capacity(MAX_SESSIONS);
        for i in 0..MAX_SESSIONS {
            ids.push(reg.create_at(SessionScope::Read, 1_000 + i as u64));
        }
        assert_eq!(reg.len(), MAX_SESSIONS);

        // 刷新最早创建的第 0 号会话，使其成为最近活跃，真正的最久未活跃项变为第 1 号。
        assert!(reg.touch_at(&ids[0], 5_000));

        let newest = reg.create_at(SessionScope::Project, 5_001);
        assert_eq!(
            reg.len(),
            MAX_SESSIONS,
            "满额创建后总数必须不超过 MAX_SESSIONS"
        );
        assert_eq!(
            reg.scope_of(&ids[0]),
            Some(SessionScope::Read),
            "最近活跃的会话不得被淘汰"
        );
        assert_eq!(reg.scope_of(&ids[1]), None, "最久未活跃的会话必须被淘汰");
        assert_eq!(reg.scope_of(&newest), Some(SessionScope::Project));
    }

    #[test]
    fn create_at_evicts_idle_expired_sessions_before_inserting() {
        let reg = SessionRegistry::new();
        let stale = reg.create_at(SessionScope::Read, 10_000);
        let active = reg.create_at(SessionScope::Settings, 10_000);

        // 在 TTL 临近前刷新 active，stale 保持不动。
        let refresh_ts = 10_000 + SESSION_IDLE_TTL_MS - 1_000;
        assert!(reg.touch_at(&active, refresh_ts));

        // 到达 stale 的 TTL 边界时创建新会话：stale 必须被清理，active 须保留。
        let expire_ts = 10_000 + SESSION_IDLE_TTL_MS;
        let fresh = reg.create_at(SessionScope::Project, expire_ts);

        assert_eq!(reg.len(), 2);
        assert_eq!(reg.scope_of(&stale), None, "超过空闲 TTL 的会话必须被清理");
        assert_eq!(
            reg.scope_of(&active),
            Some(SessionScope::Settings),
            "未过期的活跃会话必须保留"
        );
        assert_eq!(reg.scope_of(&fresh), Some(SessionScope::Project));
    }

    #[test]
    fn touch_at_and_evict_expired_at_enforce_30_minute_idle_ttl() {
        assert_eq!(SESSION_IDLE_TTL_MS, 30 * 60 * 1000);
        let reg = SessionRegistry::new();
        let sid = reg.create_at(SessionScope::Project, 10_000);
        reg.grant_full(&sid);

        // 29 分 59 秒活跃刷新仍有效。
        let before_ttl = 10_000 + SESSION_IDLE_TTL_MS - 1_000;
        assert!(reg.touch_at(&sid, before_ttl));
        assert_eq!(reg.effective_scope(&sid), Some(SessionScope::Full));

        // 超过 30 分钟空闲后 touch_at 返回 false 并驱逐，避免过期会话保留高权限。
        let after_ttl = before_ttl + SESSION_IDLE_TTL_MS;
        assert!(!reg.touch_at(&sid, after_ttl));
        assert_eq!(reg.effective_scope(&sid), None);
        assert!(reg.is_empty());

        // evict_expired_at 可主动清理到期会话。
        let sid2 = reg.create_at(SessionScope::Settings, 50_000);
        reg.evict_expired_at(50_000 + SESSION_IDLE_TTL_MS);
        assert_eq!(reg.scope_of(&sid2), None);
        assert!(reg.is_empty());
    }

    #[test]
    fn create_with_client_records_and_serializes_snake_case_metadata() {
        let reg = SessionRegistry::new();
        let plain_id = reg.create(SessionScope::Read);
        let with_now_id = reg.create_with_client(
            SessionScope::Settings,
            Some("claude-code".to_string()),
            None,
        );

        let list = reg.list();
        let plain = list.iter().find(|s| s.id == plain_id).expect("plain");
        assert_eq!(plain.client_name, None);
        assert_eq!(plain.client_version, None);

        let with_now = list.iter().find(|s| s.id == with_now_id).expect("with_now");
        assert_eq!(with_now.client_name.as_deref(), Some("claude-code"));
        assert_eq!(with_now.client_version, None);

        // 固定时间戳场景单独用一致时钟验证 `create_at` / `create_at_with_client`。
        let clocked = SessionRegistry::new();
        let clocked_plain_id = clocked.create_at(SessionScope::Read, 41_000);
        let client_id = clocked.create_at_with_client(
            SessionScope::Project,
            42_000,
            Some("antigravity-ide".to_string()),
            Some("1.2.3".to_string()),
        );
        let clocked_list = clocked.list();
        let clocked_plain = clocked_list
            .iter()
            .find(|s| s.id == clocked_plain_id)
            .expect("clocked_plain");
        assert_eq!(clocked_plain.client_name, None);
        assert_eq!(clocked_plain.client_version, None);

        let client = clocked_list
            .iter()
            .find(|s| s.id == client_id)
            .expect("client");
        assert_eq!(client.client_name.as_deref(), Some("antigravity-ide"));
        assert_eq!(client.client_version.as_deref(), Some("1.2.3"));
        assert_eq!(client.connected_at, 42_000);
        assert_eq!(client.scope, SessionScope::Project);

        let serialized = serde_json::to_value(client).expect("serialize SessionInfo");
        assert_eq!(serialized["client_name"], "antigravity-ide");
        assert_eq!(serialized["client_version"], "1.2.3");
        assert_eq!(serialized["profile"], "writer-sub");
        assert!(
            serialized.get("clientName").is_none(),
            "SessionInfo 必须保持 snake_case"
        );
    }

    #[test]
    fn tool_profile_parse_serde_and_session_freezing_work() {
        assert_eq!(ToolProfile::ALL.len(), 4);
        assert_eq!(ToolProfile::default(), ToolProfile::WriterSub);
        for (raw, expected) in [
            ("writer-sub", ToolProfile::WriterSub),
            ("reviewer", ToolProfile::Reviewer),
            ("architect", ToolProfile::Architect),
            ("full-legacy", ToolProfile::FullLegacy),
        ] {
            assert_eq!(ToolProfile::parse(raw), Some(expected));
            assert_eq!(expected.as_str(), raw);
            let encoded = serde_json::to_value(expected).expect("serialize ToolProfile");
            assert_eq!(encoded, serde_json::json!(raw));
            let decoded: ToolProfile =
                serde_json::from_value(encoded).expect("deserialize ToolProfile");
            assert_eq!(decoded, expected);
        }
        for invalid in [
            "",
            " ",
            "WRITER-SUB",
            "writer_sub",
            "admin",
            "full",
            "writer-sub ",
        ] {
            assert_eq!(
                ToolProfile::parse(invalid),
                None,
                "非法 profile `{invalid}` 必须拒绝"
            );
        }

        let reg = SessionRegistry::new();
        let default_id = reg.create(SessionScope::Read);
        assert_eq!(reg.profile_of(&default_id), Some(ToolProfile::WriterSub));
        let default_info = reg
            .list()
            .into_iter()
            .find(|s| s.id == default_id)
            .expect("default session");
        assert_eq!(
            serde_json::to_value(&default_info).expect("serialize default")["profile"],
            "writer-sub"
        );
        assert_eq!(reg.profile_of("unknown-session"), None);

        let sub_id = reg.create_with_client_and_profile(
            SessionScope::Project,
            Some("niko-buddy".to_string()),
            Some("2.30.0".to_string()),
            ToolProfile::WriterSub,
        );
        assert_eq!(reg.profile_of(&sub_id), Some(ToolProfile::WriterSub));

        let legacy_id = reg.create_with_client_and_profile(
            SessionScope::Project,
            Some("legacy-client".to_string()),
            None,
            ToolProfile::FullLegacy,
        );
        assert_eq!(reg.profile_of(&legacy_id), Some(ToolProfile::FullLegacy));

        let rev_id = reg.create_at_with_client_and_profile(
            SessionScope::Read,
            99_000,
            Some("antigravity".to_string()),
            None,
            ToolProfile::Reviewer,
        );
        assert_eq!(reg.profile_of(&rev_id), Some(ToolProfile::Reviewer));
        let info = reg
            .list()
            .into_iter()
            .find(|s| s.id == rev_id)
            .expect("rev session");
        assert_eq!(info.profile, ToolProfile::Reviewer);
        let serialized = serde_json::to_value(&info).expect("serialize");
        assert_eq!(serialized["profile"], "reviewer");
        assert_eq!(serialized["client_name"], "antigravity");
        assert!(serialized.get("clientName").is_none());
    }

    #[test]
    fn project_binding_initial_state_monotonic_generation_and_clear() {
        let reg = SessionRegistry::new();
        let sid = reg.create(SessionScope::Project);

        assert_eq!(reg.bound_project_of(&sid), None);
        assert_eq!(reg.project_generation_of(&sid), Some(0));
        assert_eq!(reg.project_binding_of(&sid), Some((None, 0)));

        let initial_info = reg.list().into_iter().find(|s| s.id == sid).unwrap();
        assert_eq!(initial_info.bound_project_path, None);
        assert_eq!(initial_info.project_generation, 0);

        let serialized_init = serde_json::to_value(&initial_info).unwrap();
        assert!(serialized_init["bound_project_path"].is_null());
        assert_eq!(serialized_init["project_generation"], 0);
        assert!(serialized_init.get("boundProjectPath").is_none());
        assert!(serialized_init.get("projectGeneration").is_none());

        // 空路径忽略 / fail-closed
        assert_eq!(reg.bind_project(&sid, "   "), None);
        assert_eq!(reg.project_generation_of(&sid), Some(0));

        // 首次绑定 -> generation = 1
        assert_eq!(reg.bind_project(&sid, "C:/Work/BookA"), Some(1));
        assert_eq!(reg.bound_project_of(&sid).as_deref(), Some("C:/Work/BookA"));
        assert_eq!(reg.project_generation_of(&sid), Some(1));

        // bind_project_if_unbound 对已绑定会话不覆盖也不递增
        assert_eq!(
            reg.bind_project_if_unbound(&sid, "C:/Work/BookOther"),
            Some(("C:/Work/BookA".to_string(), 1))
        );

        // 切换有效项目 -> generation = 2
        assert_eq!(reg.bind_project(&sid, "C:/Work/BookB"), Some(2));
        assert_eq!(reg.bound_project_of(&sid).as_deref(), Some("C:/Work/BookB"));
        assert_eq!(reg.project_generation_of(&sid), Some(2));

        // 清除绑定保留单调 generation=2，再次绑定递增至 3
        assert!(reg.clear_bound_project(&sid));
        assert_eq!(reg.bound_project_of(&sid), None);
        assert_eq!(reg.project_generation_of(&sid), Some(2));
        assert_eq!(
            reg.bind_project_if_unbound(&sid, "C:/Work/BookC"),
            Some(("C:/Work/BookC".to_string(), 3))
        );

        // 未知 session_id 严禁隐式建表
        assert_eq!(reg.bind_project("unknown-sid", "C:/Work/BookA"), None);
        assert!(!reg.clear_bound_project("unknown-sid"));
        assert_eq!(reg.bound_project_of("unknown-sid"), None);
        assert_eq!(reg.project_generation_of("unknown-sid"), None);

        // SessionInfo 直接调用 bind_project / clear_bound_project
        let mut standalone = initial_info;
        assert_eq!(standalone.bind_project(""), 0);
        assert_eq!(standalone.bind_project("/tmp/book1"), 1);
        assert_eq!(standalone.bound_project_path.as_deref(), Some("/tmp/book1"));
        assert_eq!(standalone.bind_project("/tmp/book2"), 2);
        assert_eq!(standalone.project_generation, 2);
        standalone.clear_bound_project();
        assert_eq!(standalone.bound_project_path, None);
        assert_eq!(standalone.project_generation, 2);
    }

    #[test]
    fn validate_and_touch_at_enforces_ttl_profile_freeze_and_amortized_eviction() {
        let reg = SessionRegistry::new();
        let stale = reg.create_at_with_client_and_profile(
            SessionScope::Read,
            10_000,
            None,
            None,
            ToolProfile::WriterSub,
        );
        let active = reg.create_at_with_client_and_profile(
            SessionScope::Project,
            10_000,
            None,
            None,
            ToolProfile::Architect,
        );
        reg.grant_auto(&active);

        // 1. 合法请求：单锁更新 calls 与 last_call_at，并返回有效 scope 与冻结 profile。
        let ok = reg.validate_and_touch_at(
            &active,
            ToolProfile::Architect,
            Some(ToolProfile::Architect),
            20_000,
        );
        assert_eq!(
            ok,
            ValidateSessionOutcome::Valid {
                scope: SessionScope::Auto,
                profile: ToolProfile::Architect,
                tool_naming: ToolNamingStyle::Dot,
                exposure_mode: ToolExposureMode::Full,
            }
        );
        let active_info = reg.list().into_iter().find(|s| s.id == active).unwrap();
        assert_eq!(active_info.calls, 1);
        assert_eq!(active_info.last_call_at, 20_000);

        // 2. profile 失配：绝不刷新 calls 或 last_call_at。
        let mismatch = reg.validate_and_touch_at(
            &active,
            ToolProfile::Architect,
            Some(ToolProfile::FullLegacy),
            25_000,
        );
        assert_eq!(
            mismatch,
            ValidateSessionOutcome::ProfileMismatch {
                frozen: ToolProfile::Architect,
            }
        );
        let active_after_mismatch = reg.list().into_iter().find(|s| s.id == active).unwrap();
        assert_eq!(active_after_mismatch.calls, 1);
        assert_eq!(active_after_mismatch.last_call_at, 20_000);

        // 3. 在 30s 摊还窗口内访问已过期的 stale：单条 O(1) TTL 检查仍立即拦截并驱逐。
        let near_expire = 10_000 + SESSION_IDLE_TTL_MS - 5_000;
        assert_eq!(
            reg.validate_and_touch_at(&active, ToolProfile::Architect, None, near_expire),
            ValidateSessionOutcome::Valid {
                scope: SessionScope::Auto,
                profile: ToolProfile::Architect,
                tool_naming: ToolNamingStyle::Dot,
                exposure_mode: ToolExposureMode::Full,
            }
        );
        let just_expired = 10_000 + SESSION_IDLE_TTL_MS;
        assert_eq!(
            reg.validate_and_touch_at(&stale, ToolProfile::WriterSub, None, just_expired),
            ValidateSessionOutcome::UnknownOrExpired
        );
        assert_eq!(reg.scope_of(&stale), None);

        // 4. 另建一个过期会话，确认 30s 摊还窗口到达后随其他活跃请求一并清理。
        let idle_other = reg.create_at(SessionScope::Read, just_expired);
        // 保持 active 在 TTL 内保活，而 idle_other 不再续期直至超过 TTL + 30s 摊还窗口。
        assert!(reg.touch_at(&active, just_expired + SESSION_IDLE_TTL_MS / 2));
        let after_other_ttl =
            just_expired + SESSION_IDLE_TTL_MS + SESSION_FULL_EVICTION_INTERVAL_MS;
        assert!(reg.touch_at(&active, after_other_ttl - 1_000));
        assert_eq!(
            reg.validate_and_touch_at(&active, ToolProfile::Architect, None, after_other_ttl),
            ValidateSessionOutcome::Valid {
                scope: SessionScope::Auto,
                profile: ToolProfile::Architect,
                tool_naming: ToolNamingStyle::Dot,
                exposure_mode: ToolExposureMode::Full,
            }
        );
        assert_eq!(reg.scope_of(&idle_other), None);
    }

    #[test]
    fn d1_permits_requested_profile_enforces_strict_one_to_one_and_full_legacy_superset() {
        for scoped in [
            ToolProfile::WriterSub,
            ToolProfile::Reviewer,
            ToolProfile::Architect,
        ] {
            assert_eq!(scoped.permits_requested_profile(None), Ok(scoped));
            assert_eq!(scoped.permits_requested_profile(Some(scoped)), Ok(scoped));
            for other in ToolProfile::ALL {
                if other != scoped {
                    assert_eq!(
                        scoped.permits_requested_profile(Some(other)),
                        Err(other),
                        "{scoped:?} must reject {other:?}"
                    );
                }
            }
        }

        // FullLegacy 缺省回落最小权限 WriterSub，显式请求放行全部 4 档。
        assert_eq!(
            ToolProfile::FullLegacy.permits_requested_profile(None),
            Ok(ToolProfile::WriterSub)
        );
        for target in ToolProfile::ALL {
            assert_eq!(
                ToolProfile::FullLegacy.permits_requested_profile(Some(target)),
                Ok(target)
            );
        }
    }

    #[test]
    fn d2_session_isolation_blocks_cross_token_validate_and_delete_without_oracle() {
        let reg = SessionRegistry::new();
        let writer_sid = reg.create_at_with_client_profile_and_token(
            SessionScope::Project,
            10_000,
            Some("writer-agent".to_string()),
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
        );
        let legacy_writer_sid = reg.create_at_with_client_profile_and_token(
            SessionScope::Project,
            10_000,
            Some("legacy-agent".to_string()),
            None,
            ToolProfile::WriterSub,
            ToolProfile::FullLegacy,
        );

        // SessionInfo 序列化保持向后兼容（不泄漏内部 token_profile 字段）。
        let info = reg
            .list()
            .into_iter()
            .find(|s| s.id == writer_sid)
            .expect("writer session");
        let serialized = serde_json::to_value(&info).unwrap();
        assert!(serialized.get("token_profile").is_none());

        // 跨 Token 校验返回与未知会话完全一致的 UnknownOrExpired，且不刷新 calls/last_call_at。
        assert_eq!(
            reg.validate_and_touch_at(&writer_sid, ToolProfile::Reviewer, None, 20_000),
            ValidateSessionOutcome::UnknownOrExpired
        );
        assert_eq!(
            reg.validate_and_touch_at(
                &writer_sid,
                ToolProfile::FullLegacy,
                Some(ToolProfile::WriterSub),
                20_000
            ),
            ValidateSessionOutcome::UnknownOrExpired
        );
        // 即使会话冻结 profile 是 WriterSub，签发 Token 为 FullLegacy 时也不允许 WriterSub Token 冒用。
        assert_eq!(
            reg.validate_and_touch_at(
                &legacy_writer_sid,
                ToolProfile::WriterSub,
                Some(ToolProfile::WriterSub),
                20_000
            ),
            ValidateSessionOutcome::UnknownOrExpired
        );

        // 跨 Token 删除静默返回 false 且原会话保持完好。
        assert!(!reg.remove_for_token(&writer_sid, ToolProfile::Reviewer));
        assert!(!reg.remove_for_token(&writer_sid, ToolProfile::FullLegacy));
        assert!(!reg.remove_for_token(&legacy_writer_sid, ToolProfile::WriterSub));
        assert_eq!(reg.len(), 2);

        // 归属 Token 校验与删除均正常生效。
        assert_eq!(
            reg.validate_and_touch_at(&writer_sid, ToolProfile::WriterSub, None, 25_000),
            ValidateSessionOutcome::Valid {
                scope: SessionScope::Project,
                profile: ToolProfile::WriterSub,
                tool_naming: ToolNamingStyle::Dot,
                exposure_mode: ToolExposureMode::Full,
            }
        );
        let owner_info = reg
            .list()
            .into_iter()
            .find(|s| s.id == writer_sid)
            .expect("writer session intact");
        assert_eq!(owner_info.calls, 1);
        assert_eq!(owner_info.last_call_at, 25_000);
        assert!(reg.remove_for_token(&writer_sid, ToolProfile::WriterSub));
        assert_eq!(reg.token_profile_of(&writer_sid), None);
        assert!(reg.remove_for_token(&legacy_writer_sid, ToolProfile::FullLegacy));
        assert!(reg.is_empty());
    }

    #[test]
    fn frontend_project_alias_caches_and_invalidates_on_rebind_or_clear() {
        let reg = SessionRegistry::new();
        let sid = reg.create(SessionScope::Project);
        assert_eq!(reg.bound_project_and_alias_of(&sid), None);

        reg.bind_project(&sid, r"C:\Work\BookA");
        assert_eq!(
            reg.bound_project_and_alias_of(&sid),
            Some((r"C:\Work\BookA".to_string(), None))
        );

        // 绑定路径不匹配时必须忽略，防止过期在途请求污染新项目绑定。
        reg.cache_frontend_project_alias(&sid, r"C:\Work\StaleBook", "C:/Work/StaleBook");
        assert_eq!(
            reg.bound_project_and_alias_of(&sid),
            Some((r"C:\Work\BookA".to_string(), None))
        );

        // 匹配当前绑定路径时写入前端拼写别名，且不参与序列化。
        reg.cache_frontend_project_alias(&sid, r"C:\Work\BookA", "C:/Work/BookA");
        assert_eq!(
            reg.bound_project_and_alias_of(&sid),
            Some((
                r"C:\Work\BookA".to_string(),
                Some("C:/Work/BookA".to_string()),
            ))
        );
        let info = reg.list().into_iter().find(|s| s.id == sid).unwrap();
        let serialized = serde_json::to_value(&info).unwrap();
        assert!(serialized.get("frontend_project_alias").is_none());

        // 切换到其他项目后别名自动失效。
        reg.bind_project(&sid, r"C:\Work\BookB");
        assert_eq!(
            reg.bound_project_and_alias_of(&sid),
            Some((r"C:\Work\BookB".to_string(), None))
        );

        // 再次缓存后调用 clear_bound_project 必须同步清空别名。
        reg.cache_frontend_project_alias(&sid, r"C:\Work\BookB", "c:/work/bookb");
        assert!(reg.clear_bound_project(&sid));
        assert_eq!(reg.bound_project_and_alias_of(&sid), None);
        reg.bind_project(&sid, r"C:\Work\BookB");
        assert_eq!(
            reg.bound_project_and_alias_of(&sid),
            Some((r"C:\Work\BookB".to_string(), None))
        );
    }
}

#[cfg(test)]
#[path = "session_w3b_tests.rs"]
mod w3b_tests;
