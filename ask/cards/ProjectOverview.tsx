import { useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  NotFoundBlock,
  PlainTextWithHidden,
  SegmentsText,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  WriterBadge,
  When,
} from "./shared";
import type {
  MemoriesResponse,
  NoteSummary,
  ProjectContextResponse,
  ProjectOverviewProps,
  ProjectRow,
  ProjectsResponse,
  TimelineEntry,
  TimelineResponse,
} from "./types";

interface OverviewData {
  readonly row: ProjectRow | null;
  readonly recent: readonly NoteSummary[];
  readonly totalNotes: number;
  readonly indexState: string;
  readonly latestHandoff: TimelineEntry | null;
  readonly decisionCount: number;
}

export function ProjectOverview({ project }: ProjectOverviewProps) {
  const { api, action, open, version } = useAsk();
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [copyBusy, setCopyBusy] = useState<string | null>(null);
  const { copiedKey, copyError, copy } = useCopyState();

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setData(null);
  }, [project]);

  useEffect(() => {
    if (!project) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    Promise.all([
      api<ProjectsResponse>("/api/projects", {}),
      api<MemoriesResponse>("/api/memories", { project }),
      api<TimelineResponse>("/api/timeline", { project, limit: 30 }).catch(
        () => null,
      ),
    ])
      .then(([projRes, memRes, tlRes]) => {
        if (cancelled) return;
        const row =
          (projRes.items ?? []).find((item) => item.project === project) ??
          null;
        const entries = tlRes?.entries ?? [];
        const latestHandoff =
          entries.find(
            (e) => e.kind === "handoff" || e.tags.includes("handoff"),
          ) ?? null;
        const decisionCount = entries.filter(
          (e) => e.kind === "decision" || e.tags.includes("decision"),
        ).length;

        setData({
          row,
          recent: (memRes.items ?? []).slice(0, 5),
          totalNotes: row
            ? row.active + row.flagged
            : (memRes.items ?? []).length,
          indexState: memRes.index ?? "ready",
          latestHandoff,
          decisionCount,
        });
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
  }, [api, project, version, retryTick]);

  const handleCopyContext = useCallback(
    async (which: "full" | "short") => {
      if (!project) return;
      setCopyBusy(which);
      try {
        const res = await api<ProjectContextResponse>("/api/projects/context", {
          project,
        });
        await copy(which, res[which]);
      } catch {
        // Handled quietly via clipboard/copy state.
      } finally {
        setCopyBusy(null);
      }
    },
    [api, copy, project],
  );

  if (!project) {
    return (
      <section
        className="ask ask-card ask-project-overview"
        aria-label="Project overview"
      >
        <NotFoundBlock
          title="No project specified"
          body="Pick a project to inspect its brief, rules, and recent notes."
          actionLabel="All projects"
          onAction={() => open("Projects", {})}
        />
      </section>
    );
  }

  if (loading && data === null) {
    return (
      <section
        className="ask ask-card ask-project-overview"
        aria-label={`Project ${project}`}
      >
        <SkeletonBlock rows={6} />
      </section>
    );
  }

  if (error !== null && data === null) {
    return (
      <section
        className="ask ask-card ask-project-overview"
        aria-label={`Project ${project}`}
      >
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  if (data === null || (data.row === null && data.recent.length === 0)) {
    return (
      <section
        className="ask ask-card ask-project-overview"
        aria-label={`Project ${project}`}
      >
        <NotFoundBlock
          title="Project not found"
          body={`No stored project named "${project}" was found.`}
          actionLabel="Browse projects"
          onAction={() => open("Projects", {})}
        />
      </section>
    );
  }

  const row = data.row;
  const rules = (row?.instructions ?? []).filter((r) => r.confirmed);
  const suggestions = (row?.instructions ?? []).filter((r) => !r.confirmed);
  const activeCount = row?.active ?? data.recent.length;
  const flaggedCount = row?.flagged ?? 0;

  return (
    <article
      className="ask ask-card ask-project-overview"
      aria-label={`Project ${project}`}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-detail-title">
            <bdi>
              {project === "global" ? "Rules for every project" : project}
            </bdi>
          </h2>
          {flaggedCount > 0 ? (
            <StatusBadge
              kind="flag"
              label={formatCount(flaggedCount, "flagged note", "flagged notes")}
            />
          ) : row?.briefFlagged ? (
            <StatusBadge kind="flag" label="Flagged brief" />
          ) : null}
          {loading ? (
            <span className="ask-refreshing" role="status">
              Refreshing
            </span>
          ) : null}
        </div>
        <div className="ask-actions">
          <button
            type="button"
            className="ask-btn ask-btn-sm"
            disabled={copyBusy !== null}
            onClick={() => void handleCopyContext("full")}
          >
            <Icon name={copiedKey === "full" ? "check" : "copy"} size="sm" />
            <span>{copiedKey === "full" ? "Copied" : "Copy context"}</span>
          </button>
          <button
            type="button"
            className="ask-btn ask-btn-sm"
            disabled={copyBusy !== null}
            onClick={() => void handleCopyContext("short")}
          >
            <Icon name={copiedKey === "short" ? "check" : "copy"} size="sm" />
            <span>{copiedKey === "short" ? "Copied" : "Copy for ChatGPT"}</span>
          </button>
        </div>
      </header>

      {copyError ? (
        <p className="ask-notice" role="status">
          {copyError}
        </p>
      ) : null}

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      <dl className="ask-facts-strip" aria-label="Project summary">
        <div className="ask-fact">
          <dt>Active notes</dt>
          <dd className="ask-num">{activeCount.toLocaleString()}</dd>
        </div>
        <div className="ask-fact">
          <dt>Flagged</dt>
          <dd className="ask-num">
            {flaggedCount > 0 ? (
              <button
                type="button"
                className="ask-link-btn ask-num"
                onClick={() => open("ReviewQueue", { project })}
              >
                {flaggedCount.toLocaleString()}
              </button>
            ) : (
              "0"
            )}
          </dd>
        </div>
        <div className="ask-fact">
          <dt>Rules</dt>
          <dd className="ask-num">{rules.length.toLocaleString()}</dd>
        </div>
        {suggestions.length > 0 ? (
          <div className="ask-fact">
            <dt>Suggestions</dt>
            <dd className="ask-num">{suggestions.length.toLocaleString()}</dd>
          </div>
        ) : null}
        {row?.lastWrite ? (
          <div className="ask-fact">
            <dt>Last write</dt>
            <dd>
              <When iso={row.lastWrite} />
            </dd>
          </div>
        ) : null}
        <div className="ask-fact ask-fact-wide">
          <dt>Saved by</dt>
          <dd className="ask-writer-list">
            {row && row.writers.length > 0 ? (
              row.writers.map((w) => <WriterBadge key={w} writer={w} />)
            ) : (
              <span className="ask-muted">None yet</span>
            )}
          </dd>
        </div>
      </dl>

      <section className="ask-section" aria-label="Brief">
        <div className="ask-section-head">
          <h3 className="ask-section-title">Brief</h3>
          {row?.briefFlagged ? (
            <StatusBadge kind="flag" label="Flagged" />
          ) : null}
        </div>
        {row?.brief ? (
          <pre className="ask-note-body" tabIndex={0}>
            <PlainTextWithHidden text={row.brief} />
          </pre>
        ) : (
          <p className="ask-caption">
            No brief yet. Pin a memory to set this project brief.
          </p>
        )}
      </section>

      {data.latestHandoff ? (
        <section className="ask-section" aria-label="Latest handoff">
          <div className="ask-section-head">
            <h3 className="ask-section-title">Latest handoff</h3>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() =>
                open("HandoffCard", {
                  project,
                  ...(data.latestHandoff?.git_branch
                    ? { branch: data.latestHandoff.git_branch }
                    : {}),
                })
              }
            >
              <Icon name="arrowRight" size="sm" />
              <span>Open handoff</span>
            </button>
          </div>
          <div className="ask-handoff-preview">
            <div className="ask-row-meta">
              <WriterBadge writer={data.latestHandoff.writer} />
              {data.latestHandoff.git_branch ? (
                <span className="ask-pill">
                  <Icon name="branch" size="sm" />
                  <bdi>{data.latestHandoff.git_branch}</bdi>
                </span>
              ) : null}
              <span className="ask-when">
                <When iso={data.latestHandoff.created} />
              </span>
              {data.latestHandoff.status === "flagged" ? (
                <StatusBadge kind="flag" label="Flagged" />
              ) : null}
            </div>
            <p className="ask-preview-text">
              <bdi>
                <PlainTextWithHidden text={data.latestHandoff.summary} />
              </bdi>
            </p>
          </div>
        </section>
      ) : null}

      <section className="ask-section" aria-label="Instructions">
        <div className="ask-section-head">
          <h3 className="ask-section-title">Rules</h3>
          <div className="ask-actions">
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => action("instruct", { project })}
            >
              <Icon name="plus" size="sm" />
              <span>Add rule</span>
            </button>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => open("InstructionList", { project })}
            >
              <span>All rules</span>
            </button>
          </div>
        </div>

        {rules.length === 0 && suggestions.length === 0 ? (
          <p className="ask-caption">
            {project === "global"
              ? "No rules for every project yet."
              : "No rules yet. Rules for every project apply here too."}
          </p>
        ) : (
          <div className="ask-stack-sm">
            {rules.length > 0 ? (
              <ul className="ask-rule-list">
                {rules.slice(0, 4).map((r) => (
                  <li key={r.id} className="ask-rule-item">
                    <span className="ask-rule-text">
                      <bdi>
                        <PlainTextWithHidden text={r.text} />
                      </bdi>
                    </span>
                    <span className="ask-row-meta">
                      <WriterBadge writer={r.writer} />
                      {r.flagged ? (
                        <StatusBadge kind="flag" label="Flagged" />
                      ) : null}
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("edit", { id: r.id })}
                      >
                        <Icon name="pencil" size="sm" />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("delete", { id: r.id })}
                      >
                        <Icon name="trash" size="sm" />
                        <span>Delete</span>
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}

            {suggestions.length > 0 ? (
              <div className="ask-suggestions-callout">
                <p className="ask-caption">
                  {formatCount(
                    suggestions.length,
                    "suggested rule",
                    "suggested rules",
                  )}
                  , from your apps.
                </p>
                <ul className="ask-rule-list">
                  {suggestions.slice(0, 2).map((s) => (
                    <li key={s.id} className="ask-rule-item">
                      <span className="ask-rule-text">
                        <bdi>
                          <PlainTextWithHidden text={s.text} />
                        </bdi>
                      </span>
                      <span className="ask-row-meta">
                        <WriterBadge writer={s.writer} />
                        {s.flagged ? (
                          <StatusBadge kind="flag" label="Flagged" />
                        ) : null}
                        <button
                          type="button"
                          className="ask-btn ask-btn-sm"
                          onClick={() => action("confirm", { id: s.id })}
                        >
                          <Icon name="check" size="sm" />
                          <span>Make it a rule</span>
                        </button>
                        <button
                          type="button"
                          className="ask-btn ask-btn-sm"
                          onClick={() => action("delete", { id: s.id })}
                        >
                          <Icon name="x" size="sm" />
                          <span>Dismiss</span>
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="ask-section" aria-label="Recent notes">
        <div className="ask-section-head">
          <h3 className="ask-section-title">Recent notes</h3>
          <div className="ask-actions">
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => action("add", { project })}
            >
              <Icon name="plus" size="sm" />
              <span>Add note</span>
            </button>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => open("MemoryList", { project })}
            >
              <span>All notes</span>
            </button>
          </div>
        </div>

        {data.indexState !== "ready" ? (
          <p className="ask-notice">
            Search index is not ready. Run <code>memoir reindex</code> to load
            recent notes.
          </p>
        ) : data.recent.length === 0 ? (
          <EmptyBlock
            title="No notes yet"
            body="Notes saved under this project appear here."
          />
        ) : (
          <ul className="ask-list" aria-label="Recent project notes">
            {data.recent.map((note) => (
              <li key={note.id}>
                <button
                  type="button"
                  className="ask-row"
                  onClick={() => open("MemoryCard", { id: note.id })}
                >
                  <bdi className="ask-row-line">
                    <SegmentsText parts={note.firstLine} />
                  </bdi>
                  <span className="ask-row-meta">
                    <WriterBadge writer={note.writer} />
                    <span className="ask-when">
                      <When iso={note.created} />
                    </span>
                    {note.status === "flagged" ? (
                      <StatusBadge kind="flag" label="Flagged" />
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <nav className="ask-nav-strip" aria-label="Project views">
        <button
          type="button"
          className="ask-btn ask-btn-sm"
          onClick={() => open("MemoryList", { project })}
        >
          <Icon name="library" size="sm" />
          <span>Notes</span>
        </button>
        <button
          type="button"
          className="ask-btn ask-btn-sm"
          onClick={() => open("DecisionTimeline", { project })}
        >
          <Icon name="git" size="sm" />
          <span>
            Decisions
            {data.decisionCount > 0 ? ` (${data.decisionCount})` : ""}
          </span>
        </button>
        <button
          type="button"
          className="ask-btn ask-btn-sm"
          onClick={() => open("InstructionList", { project })}
        >
          <Icon name="check" size="sm" />
          <span>Rules</span>
        </button>
        <button
          type="button"
          className="ask-btn ask-btn-sm"
          onClick={() => open("HandoffCard", { project })}
        >
          <Icon name="branch" size="sm" />
          <span>Handoff</span>
        </button>
        <button
          type="button"
          className="ask-btn ask-btn-sm"
          onClick={() => open("DuplicatePairs", { project })}
        >
          <Icon name="merge" size="sm" />
          <span>Duplicates</span>
        </button>
        {flaggedCount > 0 ? (
          <button
            type="button"
            className="ask-btn ask-btn-sm"
            onClick={() => open("ReviewQueue", { project })}
          >
            <Icon name="inbox" size="sm" />
            <span>Review queue</span>
          </button>
        ) : null}
      </nav>
    </article>
  );
}
