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

function permissionsErrorText(
  err: NonNullable<ToolsResponse["error"]>,
): string {
  const refused = "Until it is fixed, every tool is refused.";
  if (err.code === "MISSING") {
    return "There is no permissions.yaml yet, so every tool is refused. Run memoir init to create it.";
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
  const { api, open, version } = useAsk();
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
  const configuredCount = rows.filter((r) => r.configFound).length;

  return (
    <section className="ask ask-card ask-tools" aria-label="Tool status">
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Tools</h2>
          <span className="ask-count">
            {configuredCount.toLocaleString()} of {rows.length.toLocaleString()}{" "}
            configured
          </span>
        </div>
        <div className="ask-actions">
          <button
            type="button"
            className="ask-btn ask-btn-sm"
            onClick={() => void copy("setup", SETUP_COMMAND)}
          >
            <Icon name={copiedKey === "setup" ? "check" : "copy"} size="sm" />
            <span>{copiedKey === "setup" ? "Copied" : "Copy setup"}</span>
          </button>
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

      <div className="ask-setup-bar">
        <span className="ask-caption">
          Run in your terminal to connect detected AI tools:
        </span>
        <code className="ask-cmd">{SETUP_COMMAND}</code>
      </div>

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
          title="No tools listed"
          body="Run memoir setup to detect and configure your tools."
        />
      ) : (
        <div className="ask-table-wrap">
          <table className="ask-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Config</th>
                <th scope="col">Read</th>
                <th scope="col">Write</th>
                <th scope="col">Projects</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row">
                    <span className="ask-tool-name">
                      <WriterBadge writer={row.id} />
                      {row.name !== row.id ? (
                        <span className="ask-tool-label">
                          <bdi>{row.name}</bdi>
                        </span>
                      ) : null}
                      {!row.listed && !data?.error ? (
                        <span className="ask-muted ask-small"> (defaults)</span>
                      ) : null}
                    </span>
                  </th>
                  <td>
                    {row.configFound ? (
                      <StatusBadge kind="on" label="Found" />
                    ) : (
                      <StatusBadge kind="off" label="Not found" />
                    )}
                  </td>
                  <td>
                    {row.read ? (
                      <StatusBadge kind="on" label="Yes" />
                    ) : (
                      <StatusBadge kind="off" label="No" />
                    )}
                  </td>
                  <td>
                    {row.write ? (
                      <StatusBadge kind="on" label="Yes" />
                    ) : (
                      <StatusBadge kind="off" label="No" />
                    )}
                  </td>
                  <td>
                    {row.projects.length === 0 ? (
                      <span className="ask-muted">None</span>
                    ) : row.projects[0] === "*" ? (
                      <span>All projects</span>
                    ) : (
                      <span className="ask-tags">
                        {row.projects.map((proj) => (
                          <button
                            key={proj}
                            type="button"
                            className="ask-tag-btn"
                            onClick={() =>
                              open("ProjectOverview", { project: proj })
                            }
                          >
                            <bdi>{proj}</bdi>
                          </button>
                        ))}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
