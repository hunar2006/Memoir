import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  formatDateTime,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
} from "./shared";
import type { ProjectRow, ProjectsProps, ProjectsResponse } from "./types";

function sortProjects(items: readonly ProjectRow[]): ProjectRow[] {
  return [...items].sort((a, b) => {
    if (a.lastWrite && b.lastWrite) {
      return b.lastWrite.localeCompare(a.lastWrite);
    }
    if (a.lastWrite) return -1;
    if (b.lastWrite) return 1;
    return a.project.localeCompare(b.project);
  });
}

export function Projects(props: ProjectsProps = {}) {
  void props;
  const { api, open, version } = useAsk();
  const [items, setItems] = useState<readonly ProjectRow[] | null>(null);
  const [total, setTotal] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<ProjectsResponse>("/api/projects", {})
      .then((res) => {
        if (cancelled) return;
        // global always shows, so the first rule for every project has a place to go.
        const list = res.items ?? [];
        setItems(list);
        setTotal(list.filter((p) => p.project !== "global").length);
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

  const sorted = useMemo(
    () =>
      items ? sortProjects(items.filter((p) => p.project !== "global")) : [],
    [items],
  );
  const global = items?.find((p) => p.project === "global");

  if (loading && items === null) {
    return (
      <section className="ask ask-card ask-projects" aria-label="Projects">
        <SkeletonBlock rows={4} />
      </section>
    );
  }

  if (error !== null && items === null) {
    return (
      <section className="ask ask-card ask-projects" aria-label="Projects">
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  return (
    <section className="ask ask-card ask-projects" aria-label="Projects">
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Projects</h2>
          <span className="ask-count">
            {formatCount(total, "project", "projects")}
          </span>
        </div>
        {loading ? (
          <span className="ask-refreshing" role="status">
            Refreshing
          </span>
        ) : null}
      </header>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {global ? (
        <button
          type="button"
          className="ask-global-rules"
          onClick={() => open("ProjectOverview", { project: "global" })}
        >
          <Icon name="folder" size="sm" />
          <span>Rules for every project</span>
          <span className="ask-muted">
            {formatCount(
              global.instructions.filter((r) => r.confirmed).length,
              "rule",
              "rules",
            )}
          </span>
        </button>
      ) : null}

      {sorted.length === 0 ? (
        <EmptyBlock
          title="No projects yet"
          body="Projects appear when a tool saves its first note."
        />
      ) : (
        <ul className="ask-project-grid" aria-label="Project list">
          {sorted.map((p) => {
            const noteCount = p.active + p.flagged;
            const ruleCount = p.instructions.filter((r) => r.confirmed).length;
            const hasFlag =
              p.flagged > 0 ||
              p.briefFlagged ||
              p.instructions.some((r) => r.flagged);
            const shownWriters = p.writers.slice(0, 3);
            const extraWriters = p.writers.length - shownWriters.length;

            return (
              <li key={p.project} className="ask-project-cell">
                <button
                  type="button"
                  className="ask-project-tile"
                  onClick={() =>
                    open("ProjectOverview", { project: p.project })
                  }
                >
                  <div className="ask-project-tile-top">
                    <span className="ask-project-name">
                      <Icon name="folder" size="sm" />
                      <bdi>{p.project}</bdi>
                    </span>
                    <span className="ask-project-notes">
                      {formatCount(noteCount, "note", "notes")}
                    </span>
                  </div>

                  {p.brief ? (
                    <p className="ask-project-brief">
                      <bdi>
                        <PlainTextWithHidden text={p.brief} />
                      </bdi>
                    </p>
                  ) : (
                    <p className="ask-project-brief ask-muted">No brief yet.</p>
                  )}

                  <div className="ask-project-tile-meta">
                    {hasFlag ? (
                      <StatusBadge kind="flag" label="Flagged" />
                    ) : null}
                    {ruleCount > 0 ? (
                      <span>{formatCount(ruleCount, "rule", "rules")}</span>
                    ) : null}
                    {shownWriters.map((w) => (
                      <WriterBadge key={w} writer={w} />
                    ))}
                    {extraWriters > 0 ? (
                      <span className="ask-muted">+{extraWriters}</span>
                    ) : null}
                    {p.lastWrite ? (
                      <span className="ask-when">
                        {formatDateTime(p.lastWrite)}
                      </span>
                    ) : null}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
