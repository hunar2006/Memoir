import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  formatDateHeading,
  formatSinceLabel,
  formatTimeShort,
  isNotFoundError,
  NotFoundBlock,
  PlainTextWithHidden,
  shortId,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
} from "./shared";
import type {
  DecisionItem,
  DecisionsResponse,
  DecisionTimelineProps,
} from "./types";

function firstPreviewLine(content: string): string {
  const line =
    content
      .split(/\r\n|\n|\r/u)
      .find((part) => part.trim() !== "")
      ?.trim() ?? "";
  const chars = Array.from(line);
  return chars.length > 110 ? `${chars.slice(0, 110).join("")}…` : line;
}

export function DecisionTimeline({ project, since }: DecisionTimelineProps) {
  const { api, open, version } = useAsk();
  const [items, setItems] = useState<readonly DecisionItem[] | null>(null);
  const [notFound, setNotFound] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [activeOnly, setActiveOnly] = useState<boolean>(false);
  const [retryTick, setRetryTick] = useState<number>(0);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setItems(null);
    setNotFound(false);
  }, [project, since]);

  useEffect(() => {
    if (!project) {
      setItems(null);
      setNotFound(true);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotFound(false);

    const body: Record<string, unknown> = { project };
    if (since) body.since = since;

    api<DecisionsResponse>("/api/decisions", body)
      .then((res) => {
        if (cancelled) return;
        const sorted = [...(res.items ?? [])].sort(
          (a, b) =>
            b.created.localeCompare(a.created) || b.id.localeCompare(a.id),
        );
        setItems(sorted);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isNotFoundError(err)) {
          setItems(null);
          setNotFound(true);
          setLoading(false);
          return;
        }
        setError(errorMessage(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, project, since, version, retryTick]);

  const byId = useMemo(() => {
    const map = new Map<string, DecisionItem>();
    for (const item of items ?? []) map.set(item.id, item);
    return map;
  }, [items]);

  const counts = useMemo(() => {
    let active = 0;
    let superseded = 0;
    for (const item of items ?? []) {
      if (item.supersededBy) superseded += 1;
      else active += 1;
    }
    return { active, superseded };
  }, [items]);

  const visible = useMemo(() => {
    const all = items ?? [];
    return activeOnly ? all.filter((item) => !item.supersededBy) : all;
  }, [items, activeOnly]);

  const groupedByDay = useMemo(() => {
    const groups: { day: string; entries: DecisionItem[] }[] = [];
    for (const item of visible) {
      // Group by the viewer's own day, not the UTC day.
      const day = new Date(item.created).toLocaleDateString("en-CA");
      const last = groups[groups.length - 1];
      if (!last || last.day !== day) {
        groups.push({ day, entries: [item] });
      } else {
        last.entries.push(item);
      }
    }
    return groups;
  }, [visible]);

  if (loading && items === null) {
    return (
      <section
        className="ask ask-card ask-decisions"
        aria-label="Decision timeline"
      >
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (notFound) {
    return (
      <section
        className="ask ask-card ask-decisions"
        aria-label="Decision timeline"
      >
        <NotFoundBlock
          title="Project not found"
          body={
            project
              ? `No decisions could be loaded for "${project}".`
              : "Pick a project to inspect its decisions."
          }
          actionLabel="Browse projects"
          onAction={() => open("Projects", {})}
        />
      </section>
    );
  }

  if (error !== null && items === null) {
    return (
      <section
        className="ask ask-card ask-decisions"
        aria-label="Decision timeline"
      >
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  return (
    <section
      className="ask ask-card ask-decisions"
      aria-label={`Decisions for ${project}`}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Decisions</h2>
          <button
            type="button"
            className="ask-pill-btn"
            onClick={() => open("ProjectOverview", { project })}
          >
            <Icon name="folder" size="sm" />
            <bdi>{project}</bdi>
          </button>
          {since ? (
            <span className="ask-pill">
              <Icon name="clock" size="sm" />
              <span>Since {formatSinceLabel(since)}</span>
            </span>
          ) : null}
          <span className="ask-count">
            {formatCount(counts.active, "active", "active")}
            {counts.superseded > 0
              ? `, ${counts.superseded.toLocaleString()} superseded`
              : ""}
          </span>
          {loading ? (
            <span className="ask-refreshing" role="status">
              Refreshing
            </span>
          ) : null}
        </div>

        {counts.superseded > 0 ? (
          <div className="ask-actions">
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              aria-pressed={activeOnly}
              onClick={() => setActiveOnly((v) => !v)}
            >
              {activeOnly ? "Showing active only" : "Hide superseded"}
            </button>
          </div>
        ) : null}
      </header>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {groupedByDay.length === 0 ? (
        <EmptyBlock
          title="No decisions recorded"
          body={
            since
              ? `No decisions were saved in ${project} since ${formatSinceLabel(since)}.`
              : `No decisions tagged decision exist in ${project} yet.`
          }
        />
      ) : (
        <div className="ask-timeline-days">
          {groupedByDay.map((group) => (
            <section
              key={group.day}
              className="ask-timeline-day"
              aria-label={formatDateHeading(group.day)}
            >
              <h3 className="ask-day-heading">
                {formatDateHeading(group.day)}
              </h3>
              <ol className="ask-decision-rail">
                {group.entries.map((item) => {
                  const superseded = Boolean(item.supersededBy);
                  const replacement = item.supersededBy
                    ? byId.get(item.supersededBy)
                    : undefined;

                  return (
                    <li
                      key={item.id}
                      className={
                        superseded
                          ? "ask-decision-node ask-decision-superseded"
                          : "ask-decision-node"
                      }
                    >
                      <div className="ask-decision-head">
                        <span className="ask-when">
                          {formatTimeShort(item.created)}
                        </span>
                        <WriterBadge writer={item.writer} />
                        {item.flagged && (
                          <StatusBadge kind="flag" label="Flagged" />
                        )}
                        {superseded ? (
                          <StatusBadge kind="off" label="Superseded" />
                        ) : item.flagged ? null : (
                          <StatusBadge kind="on" label="Active" />
                        )}
                        <button
                          type="button"
                          className="ask-btn ask-btn-sm ask-decision-open"
                          onClick={() => open("MemoryCard", { id: item.id })}
                        >
                          Inspect
                        </button>
                      </div>

                      <div
                        className={
                          superseded
                            ? "ask-note-body ask-note-compact ask-struck"
                            : "ask-note-body ask-note-compact"
                        }
                      >
                        <PlainTextWithHidden text={item.content} />
                      </div>

                      {item.supersededBy ? (
                        <div className="ask-replacement">
                          <Icon name="arrowRight" size="sm" />
                          <span className="ask-replacement-label">
                            Replaced by
                          </span>
                          {replacement ? (
                            <bdi className="ask-replacement-preview">
                              <PlainTextWithHidden
                                text={firstPreviewLine(replacement.content)}
                              />
                            </bdi>
                          ) : (
                            <span className="ask-id">
                              {shortId(item.supersededBy)}
                            </span>
                          )}
                          <button
                            type="button"
                            className="ask-link-btn"
                            onClick={() =>
                              open("MemoryCard", { id: item.supersededBy })
                            }
                          >
                            Open replacement
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
