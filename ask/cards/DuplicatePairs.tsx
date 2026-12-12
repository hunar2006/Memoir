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
  SegmentsText,
  shortId,
  SkeletonBlock,
  WriterBadge,
} from "./shared";
import type {
  DuplicatePairsProps,
  IndexState,
  NoteDetail,
  QualityReport,
  QualityResponse,
} from "./types";

interface DuplicatePairItem {
  readonly key: string;
  readonly project: string;
  readonly similarity: number;
  readonly keepId: string;
  readonly otherId: string;
  readonly keepPreview: string;
  readonly otherPreview: string;
  readonly keepMeta?: { readonly writer: string; readonly created: string };
  readonly otherMeta?: { readonly writer: string; readonly created: string };
}

function buildPairs(reports: readonly QualityReport[]): DuplicatePairItem[] {
  const pairs: DuplicatePairItem[] = [];
  for (const report of reports) {
    for (const cluster of report.duplicates) {
      const keepId = cluster.suggestedKeepId;
      for (const otherId of cluster.suggestedSupersedeIds) {
        pairs.push({
          key: `${report.project}:${keepId}:${otherId}`,
          project: report.project,
          similarity: cluster.similarity,
          keepId,
          otherId,
          keepPreview: cluster.previews[keepId] ?? "",
          otherPreview: cluster.previews[otherId] ?? "",
          keepMeta: report.notes[keepId],
          otherMeta: report.notes[otherId],
        });
      }
    }
  }
  return pairs;
}

export function DuplicatePairs({ project }: DuplicatePairsProps) {
  const { api, action, open, version } = useAsk();
  const [reports, setReports] = useState<readonly QualityReport[] | null>(null);
  const [indexState, setIndexState] = useState<IndexState>("ready");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [swapped, setSwapped] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [details, setDetails] = useState<Readonly<Record<string, NoteDetail>>>(
    {},
  );
  const [loadingPairKey, setLoadingPairKey] = useState<string | null>(null);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setReports(null);
  }, [project]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const body: Record<string, unknown> = project ? { project } : {};
    api<QualityResponse>("/api/quality", body)
      .then((res) => {
        if (cancelled) return;
        setReports(res.reports ?? []);
        setIndexState(res.index ?? "ready");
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

  const allPairs = useMemo(
    () => (reports ? buildPairs(reports) : []),
    [reports],
  );

  const visiblePairs = useMemo(
    () => allPairs.filter((pair) => !dismissed.has(pair.key)),
    [allPairs, dismissed],
  );

  const dismissedCount = allPairs.length - visiblePairs.length;

  const dismissPair = useCallback((key: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const restoreDismissed = useCallback(() => {
    setDismissed(new Set());
  }, []);

  const toggleSwap = useCallback((key: string) => {
    setSwapped((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleExpand = useCallback(
    async (pair: DuplicatePairItem) => {
      if (expanded.has(pair.key)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(pair.key);
          return next;
        });
        return;
      }
      setExpanded((prev) => {
        const next = new Set(prev);
        next.add(pair.key);
        return next;
      });
      const needed = [pair.keepId, pair.otherId].filter(
        (noteId) => !(noteId in details),
      );
      if (needed.length === 0) return;
      setLoadingPairKey(pair.key);
      try {
        const loaded = await Promise.all(
          needed.map((noteId) =>
            api<NoteDetail>("/api/memories/get", { id: noteId }).catch(
              () => null,
            ),
          ),
        );
        setDetails((prev) => {
          const next = { ...prev };
          for (const item of loaded) {
            if (item) next[item.id] = item;
          }
          return next;
        });
      } finally {
        setLoadingPairKey((cur) => (cur === pair.key ? null : cur));
      }
    },
    [api, details, expanded],
  );

  if (loading && reports === null) {
    return (
      <section
        className="ask ask-card ask-duplicates"
        aria-label="Near duplicates"
      >
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && reports === null) {
    return (
      <section
        className="ask ask-card ask-duplicates"
        aria-label="Near duplicates"
      >
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  return (
    <section
      className="ask ask-card ask-duplicates"
      aria-label={
        project ? `Near duplicates in ${project}` : "Near duplicate pairs"
      }
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Near duplicates</h2>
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
          {indexState === "ready" ? (
            <span className="ask-count">
              {formatCount(visiblePairs.length, "pair", "pairs")}
            </span>
          ) : null}
        </div>
        <div className="ask-actions">
          {dismissedCount > 0 ? (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={restoreDismissed}
            >
              Show {formatCount(dismissedCount, "dismissed", "dismissed")}
            </button>
          ) : null}
          {loading ? (
            <span className="ask-refreshing" role="status">
              Refreshing
            </span>
          ) : null}
        </div>
      </header>

      <p className="ask-caption">
        Suggestions only. Merging keeps one note and supersedes the other in
        history.
      </p>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {indexState !== "ready" ? (
        <EmptyBlock
          title="The search index is not ready"
          body="Run memoir reindex to check for duplicate notes."
        />
      ) : visiblePairs.length === 0 ? (
        <EmptyBlock
          title={
            dismissedCount > 0
              ? "All duplicate pairs dismissed"
              : "No duplicate pairs found"
          }
          body={
            dismissedCount > 0
              ? "Show dismissed pairs above if you want to look at them again."
              : project
                ? `No similar notes were found in ${project}.`
                : "No similar notes were found across your projects."
          }
          actionLabel={dismissedCount > 0 ? "Show dismissed" : undefined}
          onAction={dismissedCount > 0 ? restoreDismissed : undefined}
        />
      ) : (
        <ul className="ask-pair-list">
          {visiblePairs.map((pair) => {
            const isSwapped = swapped.has(pair.key);
            const leftId = isSwapped ? pair.otherId : pair.keepId;
            const rightId = isSwapped ? pair.keepId : pair.otherId;
            const leftPreview = isSwapped
              ? pair.otherPreview
              : pair.keepPreview;
            const rightPreview = isSwapped
              ? pair.keepPreview
              : pair.otherPreview;
            const leftMeta = isSwapped ? pair.otherMeta : pair.keepMeta;
            const rightMeta = isSwapped ? pair.keepMeta : pair.otherMeta;
            const isExpanded = expanded.has(pair.key);
            const leftDetail = details[leftId];
            const rightDetail = details[rightId];
            const similarityPct = Math.round(pair.similarity * 100);

            return (
              <li key={pair.key} className="ask-pair-card">
                <div className="ask-pair-head">
                  <div className="ask-pair-meta">
                    <button
                      type="button"
                      className="ask-pill-btn"
                      onClick={() =>
                        open("ProjectOverview", { project: pair.project })
                      }
                    >
                      <Icon name="folder" size="sm" />
                      <bdi>{pair.project}</bdi>
                    </button>
                    <span className="ask-count">{similarityPct}% similar</span>
                  </div>

                  <div className="ask-actions">
                    <button
                      type="button"
                      className="ask-btn ask-btn-sm"
                      onClick={() => toggleSwap(pair.key)}
                    >
                      <Icon name="swap" size="sm" />
                      <span>Swap keep</span>
                    </button>
                    <button
                      type="button"
                      className="ask-btn ask-btn-sm"
                      aria-expanded={isExpanded}
                      onClick={() => void toggleExpand(pair)}
                    >
                      {loadingPairKey === pair.key
                        ? "Loading"
                        : isExpanded
                          ? "Preview"
                          : "Full text"}
                    </button>
                    <button
                      type="button"
                      className="ask-btn ask-btn-primary ask-btn-sm"
                      onClick={() =>
                        action("merge", { id: leftId, otherId: rightId })
                      }
                    >
                      <Icon name="merge" size="sm" />
                      <span>Merge</span>
                    </button>
                    <button
                      type="button"
                      className="ask-btn ask-btn-sm"
                      onClick={() => dismissPair(pair.key)}
                    >
                      <Icon name="x" size="sm" />
                      <span>Dismiss</span>
                    </button>
                  </div>
                </div>

                <div className="ask-pair-grid">
                  <div className="ask-pair-col ask-pair-keep">
                    <div className="ask-pair-col-head">
                      <span className="ask-pair-role ask-accent-text">
                        Keep
                      </span>
                      <span className="ask-id">{shortId(leftId)}</span>
                      <button
                        type="button"
                        className="ask-link-btn ask-pair-inspect"
                        onClick={() => open("MemoryCard", { id: leftId })}
                      >
                        Inspect
                      </button>
                    </div>
                    <div className="ask-row-meta">
                      {leftMeta ? (
                        <WriterBadge writer={leftMeta.writer} />
                      ) : null}
                      {leftMeta ? (
                        <span className="ask-when">
                          {formatDateTime(leftMeta.created)}
                        </span>
                      ) : null}
                    </div>
                    <pre className="ask-note-body ask-note-compact">
                      {isExpanded && leftDetail ? (
                        <SegmentsText parts={leftDetail.body} />
                      ) : (
                        <PlainTextWithHidden text={leftPreview} />
                      )}
                    </pre>
                  </div>

                  <div className="ask-pair-col ask-pair-drop">
                    <div className="ask-pair-col-head">
                      <span className="ask-pair-role ask-muted">
                        Will be superseded
                      </span>
                      <span className="ask-id">{shortId(rightId)}</span>
                      <button
                        type="button"
                        className="ask-link-btn ask-pair-inspect"
                        onClick={() => open("MemoryCard", { id: rightId })}
                      >
                        Inspect
                      </button>
                    </div>
                    <div className="ask-row-meta">
                      {rightMeta ? (
                        <WriterBadge writer={rightMeta.writer} />
                      ) : null}
                      {rightMeta ? (
                        <span className="ask-when">
                          {formatDateTime(rightMeta.created)}
                        </span>
                      ) : null}
                    </div>
                    <pre className="ask-note-body ask-note-compact">
                      {isExpanded && rightDetail ? (
                        <SegmentsText parts={rightDetail.body} />
                      ) : (
                        <PlainTextWithHidden text={rightPreview} />
                      )}
                    </pre>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
