import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  addTrustedSkillPublisher,
  listTrustedSkillPublishers,
  revokeTrustedSkillPublisher,
} from "@/lib/novel/skills";
import type { TrustedPublisherKey } from "@/lib/novel/skills";
import { isTauri } from "@/lib/platform";
import { logger, toErrorMessage } from "@/lib/utils";

export interface SkillTrustedPublishersSectionProps {
  bundleDestRoot?: string | null;
  refreshToken?: number;
  initialPublishers?: readonly TrustedPublisherKey[];
}

function AddTrustedPublisherForm(props: {
  disabled: boolean;
  onSubmit: (publisherId: string, keyId: string, publicKeyBase64: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [publisherId, setPublisherId] = useState("");
  const [keyId, setKeyId] = useState("");
  const [publicKeyBase64, setPublicKeyBase64] = useState("");
  const [confirmTrust, setConfirmTrust] = useState(false);

  const canAdd =
    confirmTrust &&
    publisherId.trim().length > 0 &&
    keyId.trim().length > 0 &&
    publicKeyBase64.trim().length > 0 &&
    !props.disabled;

  const handleClick = async () => {
    if (!canAdd) return;
    const ok = await props.onSubmit(publisherId.trim(), keyId.trim(), publicKeyBase64.trim());
    if (ok) {
      setPublisherId("");
      setKeyId("");
      setPublicKeyBase64("");
      setConfirmTrust(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-2 rounded border p-2.5 text-xs sm:grid-cols-3">
      <input
        type="text"
        value={publisherId}
        onChange={(e) => setPublisherId(e.target.value)}
        aria-label={t("skillbundle.publishers.publisherIdPlaceholder")}
        placeholder={t("skillbundle.publishers.publisherIdPlaceholder")}
        data-testid="skillbundle-publisher-id-input"
        className="rounded border bg-background px-2 py-1"
      />
      <input
        type="text"
        value={keyId}
        onChange={(e) => setKeyId(e.target.value)}
        aria-label={t("skillbundle.publishers.keyIdPlaceholder")}
        placeholder={t("skillbundle.publishers.keyIdPlaceholder")}
        data-testid="skillbundle-key-id-input"
        className="rounded border bg-background px-2 py-1"
      />
      <input
        type="text"
        value={publicKeyBase64}
        onChange={(e) => setPublicKeyBase64(e.target.value)}
        aria-label={t("skillbundle.publishers.publicKeyPlaceholder")}
        placeholder={t("skillbundle.publishers.publicKeyPlaceholder")}
        data-testid="skillbundle-pubkey-input"
        className="rounded border bg-background px-2 py-1 font-mono"
      />
      <label className="flex min-h-6 cursor-pointer items-center gap-2 sm:col-span-2">
        <input
          type="checkbox"
          checked={confirmTrust}
          onChange={(e) => setConfirmTrust(e.target.checked)}
          data-testid="skillbundle-publisher-confirm"
        />
        <span>{t("skillbundle.publishers.confirmCheckbox")}</span>
      </label>
      <button
        type="button"
        disabled={!canAdd}
        onClick={() => void handleClick()}
        data-testid="skillbundle-publisher-add-btn"
        className="rounded border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t("skillbundle.publishers.addBtn")}
      </button>
    </div>
  );
}

export function SkillTrustedPublishersSection({
  bundleDestRoot,
  refreshToken,
  initialPublishers,
}: SkillTrustedPublishersSectionProps) {
  const { t } = useTranslation();
  const [publishers, setPublishers] = useState<TrustedPublisherKey[]>(() =>
    initialPublishers ? [...initialPublishers] : [],
  );
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialPublishers !== undefined) {
      setPublishers([...initialPublishers]);
      setLoading(false);
      return;
    }
    if (!isTauri()) {
      setPublishers([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    listTrustedSkillPublishers(bundleDestRoot)
      .then((list) => {
        if (!cancelled) setPublishers(Array.isArray(list) ? list : []);
      })
      .catch((err) => {
        logger.warn("SkillTrustedPublishersSection", "listTrustedSkillPublishers failed", {
          bundleDestRoot,
          error: toErrorMessage(err),
        });
        if (!cancelled) setPublishers([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialPublishers, bundleDestRoot, refreshToken]);

  const handleAdd = async (publisherId: string, keyId: string, publicKeyBase64: string): Promise<boolean> => {
    setBusyKey("add");
    setError(null);
    try {
      const updated = await addTrustedSkillPublisher(publisherId, keyId, publicKeyBase64, true, bundleDestRoot);
      setPublishers(updated);
      return true;
    } catch (cause: unknown) {
      setError(toErrorMessage(cause));
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevoke = async (entry: TrustedPublisherKey) => {
    const id = `${entry.publisher_id}:${entry.key_id}`;
    setBusyKey(id);
    setError(null);
    try {
      const updated = await revokeTrustedSkillPublisher(entry.publisher_id, entry.key_id, true, bundleDestRoot);
      setPublishers(updated);
    } catch (cause: unknown) {
      setError(toErrorMessage(cause));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section data-testid="skillbundle-publishers-section" className="space-y-2 border-t pt-3">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">{t("skillbundle.publishers.sectionTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("skillbundle.publishers.sectionHint")}</p>
      </div>

      {error ? (
        <p
          role="alert"
          data-testid="skillbundle-publishers-error"
          className="rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}

      <AddTrustedPublisherForm disabled={busyKey !== null} onSubmit={handleAdd} />

      {loading ? (
        <p className="text-xs text-muted-foreground">{t("skillbundle.publishers.loading")}</p>
      ) : publishers.length === 0 ? (
        <p data-testid="skillbundle-publishers-empty" className="text-xs text-muted-foreground">
          {t("skillbundle.publishers.empty")}
        </p>
      ) : (
        <ul className="space-y-1.5 text-xs" data-testid="skillbundle-publishers-list">
          {publishers.map((entry) => {
            const composite = `${entry.publisher_id}:${entry.key_id}`;
            return (
              <li
                key={composite}
                data-testid={`skillbundle-publisher-row-${entry.publisher_id}-${entry.key_id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{entry.publisher_id}</span>
                  <span className="font-mono text-muted-foreground">{entry.key_id}</span>
                  <span
                    data-testid={`skillbundle-publisher-status-${entry.publisher_id}-${entry.key_id}`}
                    className={
                      entry.revoked
                        ? "rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-destructive"
                        : "rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-success-foreground"
                    }
                  >
                    {entry.revoked
                      ? t("skillbundle.publishers.statusRevoked")
                      : t("skillbundle.publishers.statusActive")}
                  </span>
                </div>
                {!entry.revoked ? (
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => void handleRevoke(entry)}
                    data-testid={`skillbundle-publisher-revoke-${entry.publisher_id}-${entry.key_id}`}
                    className="rounded border px-2 py-0.5 text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t("skillbundle.publishers.revokeBtn")}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
