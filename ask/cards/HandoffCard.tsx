import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatDateTime,
  NotFoundBlock,
  parseHandoffContent,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  WriterBadge,
} from "./shared";
import type {
  HandoffCardProps,
  IndexState,
  MemoriesResponse,
  NoteDetail,
  TimelineEntry,
  TimelineResponse,
} from "./types";

interface SelectedHandoff {
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: string;
  readonly content: string;
  readonly gitBranch?: string;
  readonly gitCommit?: string;
  readonly otherBranch: boolean;
}

function selectHandoffFromEntries(
  entries: readonly TimelineEntry[],
  branch: string | undefined,
): SelectedHandoff | null {
  const handoffs = entries.filter(
    (e) => e.kind === "handoff" || e.tags.includes("handoff"),
  );
  if (handoffs.length === 0) return null;

  const ordered = [
    ...handoffs.filter((n) => n.status === "active"),
    ...handoffs.filter((n) => n.status !== "active"),
  ];

  const toSelected = (
    entry: TimelineEntry,
    otherBranch: boolean,
  ): SelectedHandoff => ({
    id: entry.id,
    project: entry.project,
    writer: entry.writer,
    created: entry.created,
    status: entry.status,
    content: entry.content,
    ...(entry.git_branch ? { gitBranch: entry.git_branch } : {}),
    ...(entry.git_commit ? { gitCommit: entry.git_commit } : {}),
    otherBranch,
  });

  if (branch) {
    const exact = ordered.find((n) => n.git_branch === branch);
    if (exact) return toSelected(exact, false);
    const legacy = ordered.find((n) => !n.git_branch);
    if (legacy) return toSelected(legacy, false);
    return toSelected(handoffs[0]!, true);
  }

  return toSelected(ordered[0]!, false);
}

export function HandoffCard({
  project,
  branch,
  hideWhenEmpty = false,
}: HandoffCardProps) {
  const { api, open, version } = useAsk();
  const [handoff, setHandoff] = useState<SelectedHandoff | null | undefined>(
    undefined,
  );
  const [indexState, setIndexState] = useState<IndexState>("ready");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [rawMode, setRawMode] = useState<boolean>(false);
  const [retryTick, setRetryTick] = useState<number>(0);
  const { copiedKey, copyError, copy } = useCopyState();

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setHandoff(undefined);
    setRawMode(false);
  }, [project, branch]);

  useEffect(() => {
    if (!project) {
      setHandoff(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    api<TimelineResponse>("/api/timeline", { project, limit: 100 })
      .then(async (tlRes) => {
        if (cancelled) return;
        setIndexState(tlRes.index ?? "ready");
        if (tlRes.index !== "ready") {
          setHandoff(null);
          setLoading(false);
          return;
        }
        const picked = selectHandoffFromEntries(tlRes.entries ?? [], branch);
        if (picked !== null) {
          setHandoff(picked);
          setLoading(false);
          return;
        }

        // Fall back to tagged search when a project has over 100 newer non handoff notes.
        const memRes = await api<MemoriesResponse>("/api/memories", {
          project,
          tag: "handoff",
          tags: ["handoff"],
        });
        if (cancelled) return;
        const first = (memRes.items ?? [])[0];
        if (!first) {
          setHandoff(null);
          setLoading(false);
          return;
        }
        const detail = await api<NoteDetail>("/api/memories/get", {
          id: first.id,
        });
        if (cancelled) return;
        setHandoff({
          id: detail.id,
          project: detail.project,
          writer: detail.writer,
          created: detail.created,
          status: detail.status,
          content: detail.body.map((p) => p.text).join(""),
          otherBranch: false,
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
  }, [api, project, branch, version, retryTick]);

  const parsed = useMemo(
    () => (handoff ? parseHandoffContent(handoff.content) : null),
    [handoff],
  );

  if (!project) {
    return (
      <section className="ask ask-card ask-handoff" aria-label="Handoff">
        <NotFoundBlock
          title="No project specified"
          body="Pick a project to view its latest handoff."
          actionLabel="Browse projects"
          onAction={() => open("Projects", {})}
        />
      </section>
    );
  }

  if (loading && handoff === undefined) {
    return (
      <section
        className="ask ask-card ask-handoff"
        aria-label={`Handoff for ${project}`}
      >
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && handoff === undefined) {
    return (
      <section
        className="ask ask-card ask-handoff"
        aria-label={`Handoff for ${project}`}
      >
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  if (hideWhenEmpty && !loading && indexState === "ready" && handoff === null)
    return null;

  return (
    <article
      className={
        handoff?.status === "flagged"
          ? "ask ask-card ask-handoff ask-is-flagged"
          : "ask ask-card ask-handoff"
      }
      aria-label={`Handoff for ${project}`}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Handoff</h2>
          <button
            type="button"
            className="ask-pill-btn"
            onClick={() => open("ProjectOverview", { project })}
          >
            <Icon name="folder" size="sm" />
            <bdi>{project}</bdi>
          </button>
          {handoff?.gitBranch ? (
            <span className="ask-pill">
              <Icon name="branch" size="sm" />
              <bdi>{handoff.gitBranch}</bdi>
            </span>
          ) : branch ? (
            <span className="ask-pill">
              <Icon name="branch" size="sm" />
              <bdi>{branch}</bdi>
            </span>
          ) : null}
          {handoff?.gitCommit ? (
            <span className="ask-id">{handoff.gitCommit.slice(0, 10)}</span>
          ) : null}
          {handoff?.status === "flagged" ? (
            <StatusBadge kind="flag" label="Flagged" />
          ) : null}
        </div>

        {handoff ? (
          <div className="ask-actions">
            {parsed?.structured ? (
              <button
                type="button"
                className="ask-btn ask-btn-sm"
                aria-pressed={rawMode}
                onClick={() => setRawMode((v) => !v)}
              >
                {rawMode ? "Structured" : "Raw text"}
              </button>
            ) : null}
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => void copy("handoff", handoff.content)}
            >
              <Icon
                name={copiedKey === "handoff" ? "check" : "copy"}
                size="sm"
              />
              <span>{copiedKey === "handoff" ? "Copied" : "Copy"}</span>
            </button>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => open("MemoryCard", { id: handoff.id })}
            >
              Open note
            </button>
          </div>
        ) : null}
      </header>

      {copyError ? (
        <p className="ask-caption" role="status">
          {copyError}
        </p>
      ) : null}

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {indexState !== "ready" ? (
        <EmptyBlock
          title="The search index is not ready"
          body="Run memoir reindex to load project handoffs."
        />
      ) : handoff === null || handoff === undefined ? (
        <EmptyBlock
          title="No handoff yet"
          body={`No handoff note has been saved for ${project} yet.`}
        />
      ) : (
        <>
          <div className="ask-row-meta">
            <WriterBadge writer={handoff.writer} />
            <span className="ask-when">{formatDateTime(handoff.created)}</span>
            {loading ? (
              <span className="ask-refreshing" role="status">
                Refreshing
              </span>
            ) : null}
          </div>

          {handoff.otherBranch && branch ? (
            <p className="ask-notice">
              No handoff for branch <bdi>{branch}</bdi>. Showing latest from{" "}
              <bdi>{handoff.gitBranch ?? "another branch"}</bdi>.
            </p>
          ) : null}

          {handoff.status === "flagged" ? (
            <p className="ask-notice">
              This handoff matched a safety check. Inspect it before acting on
              it.
            </p>
          ) : null}

          {parsed?.structured && !rawMode ? (
            <div className="ask-handoff-surface">
              {parsed.goal ? (
                <section className="ask-handoff-block" aria-label="Goal">
                  <h3 className="ask-section-title">Goal</h3>
                  <p className="ask-handoff-goal">
                    <PlainTextWithHidden text={parsed.goal} />
                  </p>
                </section>
              ) : null}

              {parsed.next.length > 0 ? (
                <section className="ask-handoff-block" aria-label="Next">
                  <h3 className="ask-section-title ask-accent-text">Next</h3>
                  <ul className="ask-handoff-list">
                    {parsed.next.map((item, idx) => (
                      <li key={idx}>
                        <PlainTextWithHidden text={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {parsed.done.length > 0 ? (
                <section className="ask-handoff-block" aria-label="Done">
                  <h3 className="ask-section-title">Done</h3>
                  <ul className="ask-handoff-list">
                    {parsed.done.map((item, idx) => (
                      <li key={idx}>
                        <PlainTextWithHidden text={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {parsed.decisions.length > 0 ? (
                <section className="ask-handoff-block" aria-label="Decisions">
                  <h3 className="ask-section-title">Decisions</h3>
                  <ul className="ask-handoff-list">
                    {parsed.decisions.map((item, idx) => (
                      <li key={idx}>
                        <PlainTextWithHidden text={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {parsed.openQuestions.length > 0 ? (
                <section
                  className="ask-handoff-block"
                  aria-label="Open questions"
                >
                  <h3 className="ask-section-title">Open questions</h3>
                  <ul className="ask-handoff-list">
                    {parsed.openQuestions.map((item, idx) => (
                      <li key={idx}>
                        <PlainTextWithHidden text={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {parsed.files.length > 0 ? (
                <section className="ask-handoff-block" aria-label="Files">
                  <h3 className="ask-section-title">Files</h3>
                  <ul className="ask-handoff-files">
                    {parsed.files.map((file, idx) => (
                      <li key={idx} className="ask-path">
                        <bdi>
                          <PlainTextWithHidden text={file} />
                        </bdi>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          ) : (
            <pre className="ask-note-body" tabIndex={0}>
              <PlainTextWithHidden text={handoff.content} />
            </pre>
          )}
        </>
      )}
    </article>
  );
}
