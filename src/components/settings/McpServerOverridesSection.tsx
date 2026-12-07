import { useState } from "react";
import { useTranslation } from "react-i18next";

import { toErrorMessage } from "@/lib/utils";
import {
  TRANSPORT_MODES,
  normalizeTransport,
  setServerTransportOverride,
  type ServerTransportOverride,
  type TransportConfig,
} from "@/lib/mcp/remote-transport";

export interface McpServerOverridesSectionProps {
  /** 当前项目根路径（IPC 参数）。 */
  projectPath: string;
  /** 已持久化的单服务覆写映射表。 */
  servers: Record<string, ServerTransportOverride>;
  /** 覆写更新或清除成功后的回调。 */
  onUpdated: (config: TransportConfig) => void;
}

/**
 * 已持久化的单服务传输覆写条目列表。
 */
function McpServerOverrideList({
  entries,
  busy,
  onEdit,
  onClear,
  t,
}: {
  entries: Array<[string, ServerTransportOverride]>;
  busy: boolean;
  onEdit: (id: string, ov: ServerTransportOverride) => void;
  onClear: (id: string) => void;
  t: (key: string) => string;
}) {
  if (entries.length === 0) {
    return (
      <p data-testid="mcp-override-empty" className="text-xs text-muted-foreground">
        {t("mcp.transport.override.empty")}
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-1.5" data-testid="mcp-override-list">
      {entries.map(([id, ov]) => {
        const flags = [
          ov.transport ?? t("mcp.transport.override.inherit"),
          ov.allow_http ? "allow_http" : null,
          ov.allow_loopback ? "loopback" : null,
          ov.allow_plaintext_http ? "http" : null,
          ov.endpoint ? ov.endpoint : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <li
            key={id}
            data-testid={`mcp-override-row-${id}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs"
          >
            <div className="min-w-0">
              <span className="font-medium">{id}</span>
              <span className="ml-2 break-all text-muted-foreground">{flags}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid={`mcp-override-edit-${id}`}
                disabled={busy}
                onClick={() => onEdit(id, ov)}
                className="min-h-7 rounded border px-2 py-1 text-xs disabled:opacity-50"
              >
                {t("mcp.transport.override.edit")}
              </button>
              <button
                type="button"
                data-testid={`mcp-override-clear-${id}`}
                disabled={busy}
                onClick={() => onClear(id)}
                className="min-h-7 rounded border px-2 py-1 text-xs disabled:opacity-50"
              >
                {t("mcp.transport.override.clear")}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function McpServerOverrideFormFields({
  serverId,
  transport,
  endpoint,
  allowHttp,
  allowLoopback,
  allowPlaintextHttp,
  busy,
  onServerIdChange,
  onTransportChange,
  onEndpointChange,
  onAllowHttpChange,
  onAllowLoopbackChange,
  onAllowPlaintextHttpChange,
  onSave,
  t,
}: {
  serverId: string;
  transport: string;
  endpoint: string;
  allowHttp: boolean;
  allowLoopback: boolean;
  allowPlaintextHttp: boolean;
  busy: boolean;
  onServerIdChange: (v: string) => void;
  onTransportChange: (v: string) => void;
  onEndpointChange: (v: string) => void;
  onAllowHttpChange: (v: boolean) => void;
  onAllowLoopbackChange: (v: boolean) => void;
  onAllowPlaintextHttpChange: (v: boolean) => void;
  onSave: () => void;
  t: (key: string) => string;
}) {
  return (
    <>
      <div className="grid gap-2 md:grid-cols-2">
        <label htmlFor="mcp-override-server-id" className="flex flex-col gap-1 text-xs">
          <span>{t("mcp.transport.override.serverId")}</span>
          <input
            id="mcp-override-server-id"
            data-testid="mcp-override-server-id"
            className="rounded border bg-background px-2 py-1.5 text-sm text-foreground"
            placeholder={t("mcp.transport.override.serverIdPlaceholder")}
            value={serverId}
            onChange={(e) => onServerIdChange(e.target.value)}
          />
        </label>
        <label htmlFor="mcp-override-transport" className="flex flex-col gap-1 text-xs">
          <span>{t("mcp.transport.override.transport")}</span>
          <select
            id="mcp-override-transport"
            data-testid="mcp-override-transport"
            className="rounded border bg-background px-2 py-1.5 text-sm text-foreground"
            value={transport}
            onChange={(e) => onTransportChange(e.target.value)}
          >
            <option value="">{t("mcp.transport.override.inherit")}</option>
            {TRANSPORT_MODES.map((opt) => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </select>
        </label>
      </div>
      <label htmlFor="mcp-override-endpoint" className="flex flex-col gap-1 text-xs">
        <span>{t("mcp.transport.override.endpoint")}</span>
        <input
          id="mcp-override-endpoint"
          data-testid="mcp-override-endpoint"
          className="rounded border bg-background px-2 py-1.5 text-sm text-foreground"
          placeholder={t("mcp.transport.override.endpointPlaceholder")}
          value={endpoint}
          onChange={(e) => onEndpointChange(e.target.value)}
        />
      </label>
      <div className="flex flex-col gap-1.5 text-xs">
        <label htmlFor="mcp-override-allow-http" className="flex min-h-6 items-center gap-2">
          <input id="mcp-override-allow-http" data-testid="mcp-override-allow-http" type="checkbox" checked={allowHttp} onChange={(e) => onAllowHttpChange(e.target.checked)} />
          <span>{t("mcp.transport.optin.http")}</span>
        </label>
        <label htmlFor="mcp-override-allow-loopback" className="flex min-h-6 items-center gap-2">
          <input id="mcp-override-allow-loopback" data-testid="mcp-override-allow-loopback" type="checkbox" checked={allowLoopback} onChange={(e) => onAllowLoopbackChange(e.target.checked)} />
          <span>{t("mcp.transport.optin.loopback")}</span>
        </label>
        <label htmlFor="mcp-override-allow-plaintext" className="flex min-h-6 items-center gap-2">
          <input id="mcp-override-allow-plaintext" data-testid="mcp-override-allow-plaintext" type="checkbox" checked={allowPlaintextHttp} onChange={(e) => onAllowPlaintextHttpChange(e.target.checked)} />
          <span>{t("mcp.transport.optin.plaintextHttp")}</span>
        </label>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" data-testid="mcp-override-save" disabled={busy} onClick={onSave} className="min-h-8 rounded border px-3 py-1.5 text-sm disabled:opacity-50">
          {t("mcp.transport.override.save")}
        </button>
      </div>
    </>
  );
}

/**
 * 单服务传输覆写设置区：允许为特定 server_id 配置独立 transport / opt-in / endpoint 或清除回退全局配置。
 */
export function McpServerOverridesSection({
  projectPath,
  servers,
  onUpdated,
}: McpServerOverridesSectionProps) {
  const { t } = useTranslation();
  const [serverId, setServerId] = useState("");
  const [transport, setTransport] = useState<string>("");
  const [allowHttp, setAllowHttp] = useState(false);
  const [allowLoopback, setAllowLoopback] = useState(false);
  const [allowPlaintextHttp, setAllowPlaintextHttp] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: "idle" | "ok" | "error"; text: string }>({ kind: "idle", text: "" });

  const loadForEdit = (id: string, ov: ServerTransportOverride) => {
    setServerId(id);
    setTransport(ov.transport ?? "");
    setAllowHttp(Boolean(ov.allow_http));
    setAllowLoopback(Boolean(ov.allow_loopback));
    setAllowPlaintextHttp(Boolean(ov.allow_plaintext_http));
    setEndpoint(ov.endpoint ?? "");
    setStatus({ kind: "idle", text: "" });
  };

  const handleSave = async () => {
    const id = serverId.trim();
    if (!id) {
      setStatus({ kind: "error", text: t("mcp.transport.override.needServerId") });
      return;
    }
    setBusy(true);
    try {
      const ov: ServerTransportOverride = {};
      const norm = transport ? normalizeTransport(transport) : null;
      if (norm) ov.transport = norm;
      if (allowHttp) ov.allow_http = true;
      if (allowLoopback) ov.allow_loopback = true;
      if (allowPlaintextHttp) ov.allow_plaintext_http = true;
      if (endpoint.trim()) ov.endpoint = endpoint.trim();
      const updated = await setServerTransportOverride(projectPath, id, ov);
      onUpdated(updated);
      setStatus({ kind: "ok", text: t("mcp.transport.override.saved", { serverId: id }) });
    } catch (error) {
      setStatus({ kind: "error", text: toErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async (id: string) => {
    setBusy(true);
    try {
      const updated = await setServerTransportOverride(projectPath, id, null);
      onUpdated(updated);
      if (serverId.trim() === id) {
        setServerId("");
        setTransport("");
        setAllowHttp(false);
        setAllowLoopback(false);
        setAllowPlaintextHttp(false);
        setEndpoint("");
      }
      setStatus({ kind: "ok", text: t("mcp.transport.override.cleared", { serverId: id }) });
    } catch (error) {
      setStatus({ kind: "error", text: toErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="mcp-server-overrides" className="mt-2 flex flex-col gap-2.5 border-t pt-3">
      <div>
        <h3 className="text-sm font-medium">{t("mcp.transport.override.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("mcp.transport.override.hint")}</p>
      </div>
      <McpServerOverrideList
        entries={Object.entries(servers)}
        busy={busy}
        onEdit={loadForEdit}
        onClear={(id) => void handleClear(id)}
        t={t}
      />
      <McpServerOverrideFormFields
        serverId={serverId}
        transport={transport}
        endpoint={endpoint}
        allowHttp={allowHttp}
        allowLoopback={allowLoopback}
        allowPlaintextHttp={allowPlaintextHttp}
        busy={busy}
        onServerIdChange={setServerId}
        onTransportChange={setTransport}
        onEndpointChange={setEndpoint}
        onAllowHttpChange={setAllowHttp}
        onAllowLoopbackChange={setAllowLoopback}
        onAllowPlaintextHttpChange={setAllowPlaintextHttp}
        onSave={() => void handleSave()}
        t={t}
      />
      <p data-testid="mcp-override-status" data-status={status.kind} role="status" aria-live="polite" className="text-xs">
        {status.text}
      </p>
    </div>
  );
}
