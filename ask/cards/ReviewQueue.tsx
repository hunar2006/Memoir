import { useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  plainReason,
  SegmentsText,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
  When,
} from "./shared";
import type {
  HeldResponse,
  IndexState,
  MemoriesResponse,
  NoteSummary,
  ReviewQueueProps,
} from "./types";

interface QualityCounts {
  readonly reports: readonly {
    readonly contradictions: readonly unknown[];
    readonly stale: readonly unknown[];
  }[];
}

interface QueueState {
  readonly held: readonly NoteSummary[];
  readonly heldNextOffset: number | null;
  readonly flagged: readonly NoteSummary[];
  readonly flaggedNextCursor: string | null;
  readonly indexState: IndexState;
  /** Suggested rules and new apps, which only the Review page lists. */
  readonly other: number;
}

export function ReviewQueue({ project }: ReviewQueueProps) {
  const { api, action, open, openReview, version } = useAsk();
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMoreHeld, setLoadingMoreHeld] = useState<boolean>(false);
  const [loadingMoreFlagged, setLoadingMoreFlagged] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [tidy, setTidy] = useState<number>(0);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setQueue(null);
  }, [project]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const flaggedBody: Record<string, unknown> = { status: "flagged" };
    if (project) flaggedBody.project = project;

    Promise.all([
      api<HeldResponse>("/api/held", { limit: 50, offset: 0 }),
      api<MemoriesResponse>("/api/memories", flaggedBody),
      project ? null : api<{ other: number }>("/api/waiting"),
    ])
      .then(([heldRes, flaggedRes, waiting]) => {
        if (cancelled) return;
        const rawHeld = heldRes.items ?? [];
        const held = project
          ? rawHeld.filter((item) => item.project === project)
          : rawHeld;
        setQueue({
          held,
          heldNextOffset: heldRes.nextOffset ?? null,
          flagged: flaggedRes.items ?? [],
          flaggedNextCursor: flaggedRes.nextCursor ?? null,
          indexState: flaggedRes.index ?? "ready",
          other: waiting?.other ?? 0,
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

  // Scans every note, so it loads on its own and never holds up or fails the queue.
  useEffect(() => {
    if (project) return;
    let cancelled = false;
    api<QualityCounts>("/api/quality")
      .then((data) => {
        if (!cancelled)
          setTidy(
            data.reports.reduce(
              (n, r) => n + r.contradictions.length + r.stale.length,
              0,
            ),
          );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, project, version]);

  const loadMoreHeld = useCallback(async () => {
    if (!queue || queue.heldNextOffset === null || loadingMoreHeld) return;
    setLoadingMoreHeld(true);
    setError(null);
    try {
      const res = await api<HeldResponse>("/api/held", {
        limit: 50,
        offset: queue.heldNextOffset,
      });
      const incoming = project
        ? (res.items ?? []).filter((item) => item.project === project)
        : (res.items ?? []);
      setQueue((prev) =>
        prev
          ? {
              ...prev,
              held: [...prev.held, ...incoming],
              heldNextOffset: res.nextOffset ?? null,
            }
          : prev,
      );
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setLoadingMoreHeld(false);
    }
  }, [api, loadingMoreHeld, project, queue]);

  const loadMoreFlagged = useCallback(async () => {
    if (!queue || queue.flaggedNextCursor === null || loadingMoreFlagged)
      return;
    setLoadingMoreFlagged(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        status: "flagged",
        cursor: queue.flaggedNextCursor,
      };
      if (project) body.project = project;
      const res = await api<MemoriesResponse>("/api/memories", body);
      setQueue((prev) =>
        prev
          ? {
              ...prev,
              flagged: [...prev.flagged, ...(res.items ?? [])],
              flaggedNextCursor: res.nextCursor ?? null,
            }
          : prev,
      );
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setLoadingMoreFlagged(false);
    }
  }, [api, loadingMoreFlagged, project, queue]);

  if (loading && queue === null) {
    return (
      <section className="ask ask-card ask-review" aria-label="Review queue">
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && queue === null) {
    return (
      <section className="ask ask-card ask-review" aria-label="Review queue">
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  const held = queue?.held ?? [];
  const flagged = queue?.flagged ?? [];
  const totalCount = held.length + flagged.length;
  const other = queue?.other ?? 0;

  return (
    <section
      className="ask ask-card ask-review"
      aria-label={project ? `Review queue for ${project}` : "Review queue"}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Review queue</h2>
          {project ? (
            <button
              type="button"
              className="ask-pill-btn"
              onClick={() => open("ProjectOverview", { project })}
            >
              <Icon name="folder" size="sm" />
              <bdi>{project}</bdi>
            </button>
          ) : null}
          {totalCount > 0 ? (
            <span className="ask-count">
              {formatCount(held.length, "held", "held")},{" "}
              {formatCount(flagged.length, "flagged", "flagged")}
            </span>
          ) : null}
        </div>
        {loading ? (
          <span className="ask-refreshing" role="status">
            Refreshing
          </span>
        ) : null}
      </header>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {queue && queue.indexState !== "ready" ? (
        <p className="ask-notice">
          Search index is not ready, so flagged notes cannot be listed yet. Run{" "}
          <code>memoir reindex</code>.
        </p>
      ) : null}

      {other > 0 ? (
        <p className="ask-notice">
          {formatCount(
            other,
            "suggested rule or new app needs",
            "suggested rules or new apps need",
          )}{" "}
          your OK.{" "}
          <button type="button" className="ask-link-btn" onClick={openReview}>
            Open Review
          </button>
        </p>
      ) : null}

      {tidy > 0 && !project ? (
        <p className="ask-muted">
          {formatCount(
            tidy,
            "old note or possible conflict is",
            "old notes or possible conflicts are",
          )}{" "}
          worth a look when you have time.{" "}
          <button type="button" className="ask-link-btn" onClick={openReview}>
            Open Review
          </button>
        </p>
      ) : null}

      {totalCount === 0 &&
      (other > 0 || (tidy > 0 && !project)) ? null : totalCount === 0 ? (
        <EmptyBlock
          title="Nothing to review"
          body={
            project
              ? `No held or flagged notes in ${project} right now.`
              : "No held or flagged notes right now."
          }
        />
      ) : (
        <div className="ask-review-sections">
          {held.length > 0 ? (
            <section className="ask-section" aria-label="Held notes">
              <div className="ask-section-head">
                <h3 className="ask-section-title ask-accent-text">
                  Held for review ({held.length.toLocaleString()})
                </h3>
                <StatusBadge kind="held" label="Held" />
              </div>
              <p className="ask-caption">
                Outside your projects. No tool can recall these until you
                approve them.
              </p>

              <ul className="ask-review-list">
                {held.map((note) => (
                  <li key={note.id} className="ask-review-item ask-review-held">
                    <div className="ask-review-body">
                      <button
                        type="button"
                        className="ask-review-open"
                        onClick={() => open("MemoryCard", { id: note.id })}
                      >
                        <bdi className="ask-row-line">
                          <SegmentsText parts={note.firstLine} />
                        </bdi>
                      </button>
                      <div className="ask-row-meta">
                        <WriterBadge writer={note.writer} />
                        <button
                          type="button"
                          className="ask-link-btn"
                          onClick={() =>
                            open("ProjectOverview", { project: note.project })
                          }
                        >
                          <bdi>{note.project}</bdi>
                        </button>
                        <span className="ask-when">
                          <When iso={note.created} />
                        </span>
                      </div>
                      {note.reason ? (
                        <p className="ask-review-reason ask-accent-text">
                          {plainReason(note.reason)}
                          {note.labels.length > 1
                            ? ` (+${note.labels.length - 1} more)`
                            : ""}
                        </p>
                      ) : null}
                    </div>

                    <div className="ask-actions">
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => open("MemoryCard", { id: note.id })}
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("approve", { id: note.id })}
                      >
                        <Icon name="check" size="sm" />
                        <span>Approve</span>
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("reject", { id: note.id })}
                      >
                        <Icon name="x" size="sm" />
                        <span>Reject</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>

              {queue?.heldNextOffset !== null &&
              queue?.heldNextOffset !== undefined ? (
                <button
                  type="button"
                  className="ask-btn ask-btn-more"
                  disabled={loadingMoreHeld}
                  onClick={() => void loadMoreHeld()}
                >
                  {loadingMoreHeld ? "Loading" : "Load more held notes"}
                </button>
              ) : null}
            </section>
          ) : null}

          {flagged.length > 0 ? (
            <section className="ask-section" aria-label="Flagged notes">
              <div className="ask-section-head">
                <h3 className="ask-section-title">
                  Flagged notes ({flagged.length.toLocaleString()})
                </h3>
                <StatusBadge kind="flag" label="Flagged" />
              </div>
              <p className="ask-caption">
                Saved in your projects with a visible safety flag.
              </p>

              <ul className="ask-review-list">
                {flagged.map((note) => (
                  <li key={note.id} className="ask-review-item">
                    <div className="ask-review-body">
                      {/* The reason leads; the note's own words stay in a box, never as the title. */}
                      <button
                        type="button"
                        className="ask-review-open ask-review-reason-title"
                        onClick={() => open("MemoryCard", { id: note.id })}
                      >
                        <Icon name="flag" size="sm" />
                        <span>
                          {note.reason ? plainReason(note.reason) : "Flagged"}
                          {note.labels.length > 1
                            ? ` (+${note.labels.length - 1} more)`
                            : ""}
                        </span>
                      </button>
                      <div className="ask-row-meta">
                        <WriterBadge writer={note.writer} />
                        <button
                          type="button"
                          className="ask-link-btn"
                          onClick={() =>
                            open("ProjectOverview", { project: note.project })
                          }
                        >
                          <bdi>{note.project}</bdi>
                        </button>
                        <span className="ask-when">
                          <When iso={note.created} />
                        </span>
                      </div>
                      <bdi className="ask-note-body ask-review-text">
                        <SegmentsText parts={note.firstLine} />
                      </bdi>
                    </div>

                    <div className="ask-actions">
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => open("MemoryCard", { id: note.id })}
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("fine", { id: note.id })}
                      >
                        <Icon name="check" size="sm" />
                        <span>Mark as fine</span>
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("edit", { id: note.id })}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("delete", { id: note.id })}
                      >
                        <Icon name="trash" size="sm" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>

              {queue?.flaggedNextCursor !== null &&
              queue?.flaggedNextCursor !== undefined ? (
                <button
                  type="button"
                  className="ask-btn ask-btn-more"
                  disabled={loadingMoreFlagged}
                  onClick={() => void loadMoreFlagged()}
                >
                  {loadingMoreFlagged ? "Loading" : "Load more flagged notes"}
                </button>
              ) : null}
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
}
