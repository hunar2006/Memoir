import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  NotFoundBlock,
  parseHandoffContent,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  WriterBadge,
  When,
} from "./shared";
import type { HandoffCardProps, IndexState } from "./types";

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

interface HandoffResponse {
  readonly index?: IndexState;
  readonly handoff: {
    readonly id: string;
    readonly project: string;
    readonly writer: string;
    readonly created: string;
    readonly status: string;
    readonly content: string;
    readonly git_branch?: string;
    readonly git_commit?: string;
    readonly otherBranch: boolean;
  } | null;
}

export function HandoffCard({
  project,
  branch,
  hideWhenEmpty = false,
  copyOnly = false,
}: HandoffCardProps & { copyOnly?: boolean }) {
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

    // The server picks the handoff with the same lookup as get_project and memoir continue.
    api<HandoffResponse>("/api/handoff", {
      project,
      ...(branch ? { branch } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        setIndexState(res.index ?? "ready");
        const h = res.index === "ready" ? res.handoff : null;
        setHandoff(
          h
            ? {
                id: h.id,
                project: h.project,
                writer: h.writer,
                created: h.created,
                status: h.status,
                content: h.content,
                ...(h.git_branch ? { gitBranch: h.git_branch } : {}),
                ...(h.git_commit ? { gitCommit: h.git_commit } : {}),
                otherBranch: h.otherBranch,
              }
            : null,
        );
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
            <span className="ask-when">
              <When iso={handoff.created} />
            </span>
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
          {copyOnly ? (
            <div className="ask-actions ask-copy-only">
              <button
                type="button"
                className="ask-btn ask-btn-sm"
                onClick={() => void copy("handoff", handoff.content)}
              >
                <Icon
                  name={copiedKey === "handoff" ? "check" : "copy"}
                  size="sm"
                />
                <span>
                  {copiedKey === "handoff" ? "Copied" : "Copy for another app"}
                </span>
              </button>
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}
