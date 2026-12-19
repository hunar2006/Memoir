import { useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  WriterBadge,
} from "./shared";
import type { ToolsResponse, ToolStatusProps } from "./types";

const SETUP_COMMAND = "memoir setup";

const STATUS: Record<
  ToolsResponse["rows"][number]["status"],
  ["on" | "warn" | "off", string]
> = {
  connected: ["on", "Connected"],
  "needs-ok": ["warn", "Needs your OK"],
  "finish-setup": ["warn", "Finish setup"],
  "not-used": ["off", "Not used yet"],
  "not-connected": ["off", "Not connected"],
  absent: ["off", "Not on this computer"],
};

function permissionsErrorText(
  err: NonNullable<ToolsResponse["error"]>,
): string {
  const refused = "Until it is fixed, every app is refused.";
  if (err.code === "MISSING") {
    return "There is no permissions.yaml yet, so every app is refused. Run memoir init to create it.";
  }
  if (err.code === "TOO_LARGE") {
    return `permissions.yaml is too large to read. ${refused}`;
  }
  const loc = [
    err.line !== undefined ? `line ${err.line}` : null,
    err.column !== undefined ? `column ${err.column}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return `permissions.yaml does not parse (${err.code}${loc ? `, ${loc}` : ""}). ${refused}`;
}

export function ToolStatus(props: ToolStatusProps = {}) {
  void props;
  const { api, version, openApps } = useAsk();
  const [data, setData] = useState<ToolsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [showPath, setShowPath] = useState<boolean>(false);
  const [retryTick, setRetryTick] = useState<number>(0);
  const { copiedKey, copyError, copy } = useCopyState();

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<ToolsResponse>("/api/tools", {})
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(errorMessage(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, version, retryTick]);

  if (loading && data === null) {
    return (
      <section className="ask ask-card ask-tools" aria-label="Tool status">
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && data === null) {
    return (
      <section className="ask ask-card ask-tools" aria-label="Tool status">
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  const rows = data?.rows ?? [];
  const connected = rows.filter((r) => r.status === "connected").length;
  // One status per app, the same words as the Apps page (D-125).
  const statusOf = (r: (typeof rows)[number]) => {
    const [kind, label] = STATUS[r.status];
    return <StatusBadge kind={kind} label={label} />;
  };

  return (
    <section className="ask ask-card ask-tools" aria-label="App status">
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Apps</h2>
          <span className="ask-count">
            {connected.toLocaleString()} of {rows.length.toLocaleString()}{" "}
            connected
          </span>
        </div>
        <div className="ask-actions">
          {openApps ? (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={openApps}
            >
              <Icon name="arrowRight" size="sm" />
              <span>Open Apps</span>
            </button>
          ) : (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => void copy("setup", SETUP_COMMAND)}
            >
              <Icon name={copiedKey === "setup" ? "check" : "copy"} size="sm" />
              <span>{copiedKey === "setup" ? "Copied" : "Copy setup"}</span>
            </button>
          )}
          {data?.permissionsPath ? (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              aria-expanded={showPath}
              onClick={() => setShowPath((v) => !v)}
            >
              <Icon name="fileCog" size="sm" />
              <span>Permissions file</span>
            </button>
          ) : null}
        </div>
      </header>

      {copyError ? (
        <p className="ask-caption" role="status">
          {copyError}
        </p>
      ) : null}

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {data?.error ? (
        <div className="ask-error" role="alert">
          <StatusBadge kind="warn" label="Permissions error" />
          <p className="ask-error-text">{permissionsErrorText(data.error)}</p>
        </div>
      ) : null}

      {rows.length === 0 ? (
        <EmptyBlock
          title="No apps listed"
          body="Connect apps from the Apps page, or run memoir setup."
        />
      ) : (
        <ul className="ask-list" aria-label="Apps">
          {rows.map((row) => (
            <li key={row.id} className="ask-row-meta ask-app-row">
              <WriterBadge writer={row.id} />
              {statusOf(row)}
            </li>
          ))}
        </ul>
      )}

      {showPath && data?.permissionsPath ? (
        <div className="ask-path-panel">
          <div className="ask-section-head">
            <p className="ask-caption">
              Edit this file to change what each tool may read or write. Changes
              apply on the next call.
            </p>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => void copy("path", data.permissionsPath)}
            >
              <Icon name={copiedKey === "path" ? "check" : "copy"} size="sm" />
              <span>{copiedKey === "path" ? "Copied" : "Copy path"}</span>
            </button>
          </div>
          <pre className="ask-path-box" tabIndex={0}>
            {data.permissionsPath}
          </pre>
        </div>
      ) : null}
    </section>
  );
}
