import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { logger, toErrorMessage } from "@/lib/utils";
import { McpServerOverridesSection } from "@/components/settings/McpServerOverridesSection";

import {
  DEFAULT_TRANSPORT_MODE,
  TRANSPORT_MODES,
  auditRemotePayload,
  closeRemote,
  connectRemote,
  getTransportMode,
  isAuditBlocked,
  mayEnableTransport,
  normalizeTransport,
  requestRemote,
  setTransportMode,
  type RemoteSession,
  type ServerTransportOverride,
  type TransportMode,
} from "@/lib/mcp/remote-transport";

export interface McpTransportSettingsProps {
  /** 当前项目根路径（IPC 参数）。 */
  projectPath: string;
}

interface StatusState {
  kind: "idle" | "ok" | "blocked" | "error";
  text: string;
}

/**
 * 连接状态机。
 *
 * 远程会话是进程内的，本面板是它的唯一生命周期持有人，因此状态只能由
 * `connectRemote` / `closeRemote` 的真实返回值驱动——不伪造“环境探测”。
 */
type ConnectionPhase = "idle" | "connecting" | "connected" | "closed" | "failed";

const CONNECTION_LABEL_KEY: Record<ConnectionPhase, string> = {
  idle: "mcp.transport.connection.idle",
  connecting: "mcp.transport.connection.connecting",
  connected: "mcp.transport.connection.connected",
  closed: "mcp.transport.connection.closed",
  failed: "mcp.transport.connection.failed",
};

const CONNECTION_DOT: Record<ConnectionPhase, string> = {
  idle: "bg-muted-foreground/50",
  connecting: "bg-warning animate-pulse",
  connected: "bg-success",
  closed: "bg-muted-foreground/50",
  failed: "bg-destructive",
};

async function executeAuditedRemoteRequest(
  projectPath: string,
  serverId: string,
  sourceLicense: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): Promise<StatusState> {
  try {
    const payload = await requestRemote(projectPath, serverId, JSON.stringify({ id: 1 }));
    const normalizedLicense = sourceLicense.trim();
    const audit = auditRemotePayload(payload.body, {
      license: normalizedLicense.length > 0 ? normalizedLicense : undefined,
    });
    if (!audit.allowed) {
      return { kind: "blocked", text: `${t("mcp.remote.audit.blocked")} — ${audit.reason}` };
    }
    return { kind: "ok", text: t("mcp.transport.status.audited", { bytes: payload.body.length }) };
  } catch (error) {
    return {
      kind: isAuditBlocked(error) ? "blocked" : "error",
      text: isAuditBlocked(error) ? t("mcp.remote.audit.blocked") : toErrorMessage(error),
    };
  }
}

function McpConnectionStatusBanner({
  phase,
  session,
  t,
}: {
  phase: ConnectionPhase;
  session: RemoteSession | null;
  t: (key: string) => string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="mcp-transport-connection"
      data-state={phase}
      className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm"
    >
      <span
        className={`inline-block h-2 w-2 shrink-0 rounded-full ${CONNECTION_DOT[phase]}`}
        aria-hidden="true"
      />
      <span className="text-muted-foreground">{t("mcp.transport.connection.label")}</span>
      <span data-testid="mcp-transport-connection-label" className="font-medium">
        {t(CONNECTION_LABEL_KEY[phase])}
      </span>
      {session ? (
        <span
          data-testid="mcp-transport-connection-detail"
          className="text-xs text-muted-foreground"
        >
          {session.transport} · {session.endpoint} ·{" "}
          {t(
            session.credential_present
              ? "mcp.transport.credential.present"
              : "mcp.transport.credential.absent",
          )}
        </span>
      ) : null}
    </div>
  );
}

function McpTransportPolicyCheckboxes({
  allowHttp,
  allowLoopback,
  allowPlaintextHttp,
  optInRequired,
  onToggleHttp,
  onToggleLoopback,
  onTogglePlaintextHttp,
  t,
}: {
  allowHttp: boolean;
  allowLoopback: boolean;
  allowPlaintextHttp: boolean;
  optInRequired: boolean;
  onToggleHttp: (checked: boolean) => void;
  onToggleLoopback: (checked: boolean) => void;
  onTogglePlaintextHttp: (checked: boolean) => void;
  t: (key: string) => string;
}) {
  return (
    <div className="flex flex-col gap-2">
      <label className="flex min-h-6 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="mcp-transport-optin"
          checked={allowHttp}
          onChange={(e) => onToggleHttp(e.target.checked)}
        />
        <span>{t("mcp.transport.optin.http")}</span>
      </label>
      <label className="flex min-h-6 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="mcp-transport-optin-loopback"
          checked={allowLoopback}
          onChange={(e) => onToggleLoopback(e.target.checked)}
        />
        <span>{t("mcp.transport.optin.loopback")}</span>
      </label>
      <label className="flex min-h-6 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          data-testid="mcp-transport-optin-plaintext"
          checked={allowPlaintextHttp}
          onChange={(e) => onTogglePlaintextHttp(e.target.checked)}
        />
        <span>{t("mcp.transport.optin.plaintextHttp")}</span>
      </label>
      {optInRequired ? (
        <p role="alert" data-testid="mcp-transport-optin-required" className="text-xs text-warning-foreground">
          {t("mcp.transport.optin.required")}
        </p>
      ) : null}
    </div>
  );
}

type TransportBusyAction = "save" | "connect" | "request" | "close" | null;

function McpTransportActionButtons({
  canSave,
  busyAction,
  phase,
  onSave,
  onConnect,
  onRequest,
  onClose,
  t,
}: {
  canSave: boolean;
  busyAction: TransportBusyAction;
  phase: ConnectionPhase;
  onSave: () => void;
  onConnect: () => void;
  onRequest: () => void;
  onClose: () => void;
  t: (key: string) => string;
}) {
  const locked = busyAction !== null;
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" data-testid="mcp-transport-save" disabled={!canSave || locked} onClick={onSave}>
        {t("mcp.transport.save")}
      </button>
      <button
        type="button"
        data-testid="mcp-transport-connect"
        disabled={phase === "connecting" || locked}
        onClick={onConnect}
      >
        {t("mcp.transport.connect")}
      </button>
      <button type="button" data-testid="mcp-transport-request" disabled={locked} onClick={onRequest}>
        {t("mcp.transport.request")}
      </button>
      <button type="button" data-testid="mcp-transport-close" disabled={locked} onClick={onClose}>
        {t("mcp.transport.close")}
      </button>
    </div>
  );
}

interface McpTransportControlsSectionProps {
  mode: TransportMode;
  allowHttp: boolean;
  allowLoopback: boolean;
  allowPlaintextHttp: boolean;
  optInRequired: boolean;
  canSave: boolean;
  busyAction: TransportBusyAction;
  phase: ConnectionPhase;
  serverId: string;
  sourceLicense: string;
  status: StatusState;
  onModeChange: (value: string) => void;
  onToggleHttp: (checked: boolean) => void;
  onToggleLoopback: (checked: boolean) => void;
  onTogglePlaintextHttp: (checked: boolean) => void;
  onSave: () => void;
  onConnect: () => void;
  onRequest: () => void;
  onClose: () => void;
  onServerIdChange: (value: string) => void;
  onSourceLicenseChange: (value: string) => void;
  t: ReturnType<typeof useTranslation>["t"];
}

function McpTransportControlsSection({
  mode,
  allowHttp,
  allowLoopback,
  allowPlaintextHttp,
  optInRequired,
  canSave,
  busyAction,
  phase,
  serverId,
  sourceLicense,
  status,
  onModeChange,
  onToggleHttp,
  onToggleLoopback,
  onTogglePlaintextHttp,
  onSave,
  onConnect,
  onRequest,
  onClose,
  onServerIdChange,
  onSourceLicenseChange,
  t,
}: McpTransportControlsSectionProps) {
  return (
    <>
      <label className="flex flex-col gap-1 text-sm">
        <span>{t("mcp.transport.mode")}</span>
        <select
          data-testid="mcp-transport-mode"
          value={mode}
          onChange={(e) => onModeChange(e.target.value)}
        >
          {TRANSPORT_MODES.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </label>

      <McpTransportPolicyCheckboxes
        allowHttp={allowHttp}
        allowLoopback={allowLoopback}
        allowPlaintextHttp={allowPlaintextHttp}
        optInRequired={optInRequired}
        onToggleHttp={onToggleHttp}
        onToggleLoopback={onToggleLoopback}
        onTogglePlaintextHttp={onTogglePlaintextHttp}
        t={t}
      />

      <McpTransportActionButtons
        canSave={canSave}
        busyAction={busyAction}
        phase={phase}
        onSave={onSave}
        onConnect={onConnect}
        onRequest={onRequest}
        onClose={onClose}
        t={t}
      />

      <label htmlFor="mcp-server-id" className="flex flex-col gap-1 text-sm">
        <span>{t("mcp.transport.serverId")}</span>
        <input
          id="mcp-server-id"
          className="rounded border px-2 py-1 text-sm"
          data-testid="mcp-server-id"
          aria-label={t("mcp.transport.serverId")}
          placeholder={t("mcp.transport.serverId")}
          value={serverId}
          onChange={(e) => onServerIdChange(e.target.value)}
        />
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>{t("mcp.transport.sourceLicense")}</span>
        <input
          className="rounded border px-2 py-1 text-sm"
          data-testid="mcp-source-license"
          aria-label={t("mcp.transport.sourceLicense")}
          placeholder={t("mcp.transport.sourceLicensePlaceholder")}
          value={sourceLicense}
          onChange={(e) => onSourceLicenseChange(e.target.value)}
        />
      </label>

      <p
        data-testid="mcp-transport-status"
        data-status={status.kind}
        role="status"
        aria-live="polite"
        className="text-xs"
      >
        {status.text}
      </p>
    </>
  );
}

type TranslateFn = ReturnType<typeof useTranslation>["t"];

async function executeSaveTransport(
  projectPath: string,
  mode: TransportMode,
  allowHttp: boolean,
  policyOpts: { allowLoopback: boolean; allowPlaintextHttp: boolean } | undefined,
  t: TranslateFn,
): Promise<{ servers?: Record<string, ServerTransportOverride>; status: StatusState }> {
  const saved = await (policyOpts
    ? setTransportMode(projectPath, mode, allowHttp, policyOpts)
    : setTransportMode(projectPath, mode, allowHttp));
  return {
    servers: saved.servers ?? {},
    status: {
      kind: "ok",
      text: t("mcp.transport.status.saved", {
        transport: saved.transport,
        optin: t(
          saved.allow_http ? "mcp.transport.status.optin.on" : "mcp.transport.status.optin.off",
        ),
      }),
    },
  };
}

async function executeConnectRemote(
  projectPath: string,
  serverId: string,
  t: TranslateFn,
): Promise<{ session: RemoteSession; status: StatusState }> {
  const next = await connectRemote(projectPath, serverId);
  return {
    session: next,
    status: {
      kind: "ok",
      text: t("mcp.transport.status.connected", {
        transport: next.transport,
        endpoint: next.endpoint,
      }),
    },
  };
}

async function executeCloseRemote(
  serverId: string,
  projectPath: string,
  t: TranslateFn,
): Promise<{ closed: boolean; status: StatusState }> {
  const closed = await closeRemote(serverId, projectPath);
  return {
    closed,
    status: {
      kind: closed ? "ok" : "error",
      text: closed ? t("mcp.transport.status.closed") : t("mcp.transport.status.closeFailed"),
    },
  };
}

function useMcpTransportState(projectPath: string) {
  const [mode, setMode] = useState<TransportMode>(DEFAULT_TRANSPORT_MODE);
  const [allowHttp, setAllowHttp] = useState(false);
  const [allowLoopback, setAllowLoopback] = useState(false);
  const [allowPlaintextHttp, setAllowPlaintextHttp] = useState(false);
  const [serverId, setServerId] = useState("");
  const [sourceLicense, setSourceLicense] = useState("");
  const [status, setStatus] = useState<StatusState>({ kind: "idle", text: "" });
  const [phase, setPhase] = useState<ConnectionPhase>("idle");
  const [session, setSession] = useState<RemoteSession | null>(null);
  const [serverOverrides, setServerOverrides] = useState<Record<string, ServerTransportOverride>>({});
  const [busyAction, setBusyAction] = useState<TransportBusyAction>(null);
  const userEditedTransportRef = useRef(false);
  const policyOptionsTouchedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    userEditedTransportRef.current = false;
    policyOptionsTouchedRef.current = false;
    if (!projectPath || typeof getTransportMode !== "function") return;
    let cancelled = false;
    void Promise.resolve(getTransportMode(projectPath))
      .then((persisted) => {
        if (cancelled || !mountedRef.current || userEditedTransportRef.current || !persisted) return;
        const normalized = normalizeTransport(persisted.transport);
        if (normalized) setMode(normalized);
        if (typeof persisted.allow_http === "boolean") setAllowHttp(persisted.allow_http);
        if (typeof persisted.allow_loopback === "boolean") {
          setAllowLoopback(persisted.allow_loopback);
          if (persisted.allow_loopback) policyOptionsTouchedRef.current = true;
        }
        if (typeof persisted.allow_plaintext_http === "boolean") {
          setAllowPlaintextHttp(persisted.allow_plaintext_http);
          if (persisted.allow_plaintext_http) policyOptionsTouchedRef.current = true;
        }
        setServerOverrides(persisted.servers ?? {});
      })
      .catch((err) => {
        logger.warn("mcp-transport", "failed to load persisted mode, using default stdio", {
          error: toErrorMessage(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  return {
    mode, setMode,
    allowHttp, setAllowHttp,
    allowLoopback, setAllowLoopback,
    allowPlaintextHttp, setAllowPlaintextHttp,
    serverId, setServerId,
    sourceLicense, setSourceLicense,
    status, setStatus,
    phase, setPhase,
    session, setSession,
    serverOverrides, setServerOverrides,
    busyAction, setBusyAction,
    userEditedTransportRef,
    policyOptionsTouchedRef,
    mountedRef,
  };
}

type McpTransportState = ReturnType<typeof useMcpTransportState>;

function useMcpTransportActions(
  projectPath: string,
  state: McpTransportState,
  t: TranslateFn,
) {
  const {
    mode,
    allowHttp,
    allowLoopback,
    allowPlaintextHttp,
    serverId,
    sourceLicense,
    setStatus,
    setPhase,
    setSession,
    setServerOverrides,
    setBusyAction,
    policyOptionsTouchedRef,
    mountedRef,
  } = state;

  const save = async () => {
    setBusyAction("save");
    try {
      const policyOpts =
        policyOptionsTouchedRef.current || allowLoopback || allowPlaintextHttp
          ? { allowLoopback, allowPlaintextHttp }
          : undefined;
      const result = await executeSaveTransport(projectPath, mode, allowHttp, policyOpts, t);
      if (!mountedRef.current) return;
      setServerOverrides(result.servers ?? {});
      setStatus(result.status);
    } catch (error) {
      if (mountedRef.current) setStatus({ kind: "error", text: toErrorMessage(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const connect = async () => {
    setBusyAction("connect");
    setPhase("connecting");
    setSession(null);
    try {
      const result = await executeConnectRemote(projectPath, serverId, t);
      if (!mountedRef.current) return;
      setSession(result.session);
      setPhase("connected");
      setStatus(result.status);
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase("failed");
      setStatus({ kind: "error", text: toErrorMessage(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const disconnect = async () => {
    setBusyAction("close");
    try {
      const result = await executeCloseRemote(serverId, projectPath, t);
      if (!mountedRef.current) return;
      setSession(null);
      setPhase(result.closed ? "closed" : "failed");
      setStatus(result.status);
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase("failed");
      setStatus({ kind: "error", text: toErrorMessage(error) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const requestAndAudit = async () => {
    setBusyAction("request");
    try {
      const outcome = await executeAuditedRemoteRequest(projectPath, serverId, sourceLicense, t);
      if (mountedRef.current) setStatus(outcome);
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  return { save, connect, disconnect, requestAndAudit };
}

/**
 * MCP 传输设置（F-005 UI 面）。
 *
 * 默认值恒为 stdio；HTTP/SSE 必须显式勾选 opt-in 才能保存（勾选框默认未勾选）。
 * 远程取回的内容在本组件里先过审计门，被拦时展示 `mcp.remote.audit.blocked` 提示，
 * 且不把内容交给任何入库路径。
 */
export function McpTransportSettings({ projectPath }: McpTransportSettingsProps) {
  const { t } = useTranslation();
  const state = useMcpTransportState(projectPath);
  const { save, connect, disconnect, requestAndAudit } = useMcpTransportActions(projectPath, state, t);

  const optInRequired = !mayEnableTransport(state.mode, state.allowHttp);
  const canSave = !optInRequired;

  return (
    <section data-testid="mcp-transport-settings" className="flex flex-col gap-3 p-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">
          {t("mcp.transport.projectPolicyTitle", {
            defaultValue: "Project-Scoped Remote Transport Policy",
          })}
        </h2>
        <p
          data-testid="mcp-transport-project-policy-hint"
          className="text-xs text-muted-foreground"
        >
          {t("mcp.transport.projectPolicyHint", {
            defaultValue:
              "Applies to remote MCP transport security for the current project (configure per-server connections and Bearer credentials in the server cards above).",
          })}
        </p>
      </div>

      <McpConnectionStatusBanner phase={state.phase} session={state.session} t={t} />

      <McpTransportControlsSection
        mode={state.mode}
        allowHttp={state.allowHttp}
        allowLoopback={state.allowLoopback}
        allowPlaintextHttp={state.allowPlaintextHttp}
        optInRequired={optInRequired}
        canSave={canSave}
        busyAction={state.busyAction}
        phase={state.phase}
        serverId={state.serverId}
        sourceLicense={state.sourceLicense}
        status={state.status}
        onModeChange={(value) => {
          state.userEditedTransportRef.current = true;
          state.setMode(normalizeTransport(value) ?? DEFAULT_TRANSPORT_MODE);
        }}
        onToggleHttp={(checked) => { state.userEditedTransportRef.current = true; state.setAllowHttp(checked); }}
        onToggleLoopback={(checked) => { state.userEditedTransportRef.current = true; state.policyOptionsTouchedRef.current = true; state.setAllowLoopback(checked); }}
        onTogglePlaintextHttp={(checked) => { state.userEditedTransportRef.current = true; state.policyOptionsTouchedRef.current = true; state.setAllowPlaintextHttp(checked); }}
        onSave={() => void save()}
        onConnect={() => void connect()}
        onRequest={() => void requestAndAudit()}
        onClose={() => void disconnect()}
        onServerIdChange={state.setServerId}
        onSourceLicenseChange={state.setSourceLicense}
        t={t}
      />

      <McpServerOverridesSection
        projectPath={projectPath}
        servers={state.serverOverrides}
        onUpdated={(cfg) => state.setServerOverrides(cfg.servers ?? {})}
      />
    </section>
  );
}

export default McpTransportSettings;
