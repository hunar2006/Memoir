import { useCallback, useEffect, useMemo, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  formatDateTime,
  formatSinceLabel,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
  appName,
} from "./shared";
import type {
  ChangesSinceProps,
  IndexState,
  TimelineEntry,
  TimelineResponse,
} from "./types";

interface ToolBucket {
  readonly writer: string;
  readonly entries: TimelineEntry[];
}

interface ProjectBucket {
  readonly project: string;
  readonly total: number;
  readonly tools: ToolBucket[];
}

function groupByProjectAndTool(
  entries: readonly TimelineEntry[],
): ProjectBucket[] {
  const projectOrder: string[] = [];
  const projectMap = new Map<
    string,
    { toolOrder: string[]; tools: Map<string, TimelineEntry[]>; total: number }
  >();

  for (const entry of entries) {
    let proj = projectMap.get(entry.project);
    if (!proj) {
      proj = { toolOrder: [], tools: new Map(), total: 0 };
      projectMap.set(entry.project, proj);
      projectOrder.push(entry.project);
    }
    proj.total += 1;
    let list = proj.tools.get(entry.writer);
    if (!list) {
      list = [];
      proj.tools.set(entry.writer, list);
      proj.toolOrder.push(entry.writer);
    }
    list.push(entry);
  }

  return projectOrder.map((project) => {
    const bucket = projectMap.get(project)!;
    return {
      project,
      total: bucket.total,
      tools: bucket.toolOrder.map((writer) => ({
        writer,
        entries: bucket.tools.get(writer)!,
      })),
    };
  });
}

/** "from 4 apps and you": who saved, without a list that reads like fractions. */
function fromWho(writers: readonly string[]): string {
  const apps = writers.filter((w) => w !== "user");
  const you = writers.length > apps.length;
  const appPart =
    apps.length === 1
      ? appName(apps[0]!)
      : apps.length > 1
        ? formatCount(apps.length, "app", "apps")
        : "";
  return "from " + [appPart, you ? "you" : ""].filter(Boolean).join(" and ");
}

export function ChangesSince({
  since,
  project,
  compact,
}: ChangesSinceProps & { compact?: boolean }) {
  const { api, open, version } = useAsk();
  const [entries, setEntries] = useState<readonly TimelineEntry[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [indexState, setIndexState] = useState<IndexState>("ready");
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  const buildRequest = useCallback(
    (cursor?: string): Record<string, unknown> => {
      const body: Record<string, unknown> = { limit: 200 };
      if (since) body.since = since;
      if (project) body.project = project;
      if (cursor) body.cursor = cursor;
      return body;
    },
    [since, project],
  );

  useEffect(() => {
    setEntries(null);
    setNextCursor(null);
  }, [since, project]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<TimelineResponse>("/api/timeline", buildRequest())
      .then((res) => {
        if (cancelled) return;
        setEntries(res.entries ?? []);
        setNextCursor(res.nextCursor ?? null);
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
  }, [api, buildRequest, version, retryTick]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api<TimelineResponse>(
        "/api/timeline",
        buildRequest(nextCursor),
      );
      setEntries((prev) => [...(prev ?? []), ...(res.entries ?? [])]);
      setNextCursor(res.nextCursor ?? null);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }, [api, buildRequest, loadingMore, nextCursor]);

  const grouped = useMemo(
    () => groupByProjectAndTool(entries ?? []),
    [entries],
  );

  const toolCount = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries ?? []) set.add(entry.writer);
    return set.size;
  }, [entries]);

  const sinceText = since ? formatSinceLabel(since) : "recent";

  if (loading && entries === null) {
    return (
      <section className="ask ask-card ask-changes" aria-label="Changes">
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && entries === null) {
    return (
      <section className="ask ask-card ask-changes" aria-label="Changes">
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  const totalSaves = (entries ?? []).length;

  return (
    <section
      className="ask ask-card ask-changes"
      aria-label={`Changes since ${sinceText}`}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Changes</h2>
          <span className="ask-pill">
            <Icon name="clock" size="sm" />
            <span>Since {sinceText}</span>
          </span>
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
          {indexState === "ready" && totalSaves > 0 ? (
            <span className="ask-count">
              {formatCount(totalSaves, "save", "saves")} across{" "}
              {formatCount(grouped.length, "project", "projects")} and{" "}
              {formatCount(toolCount, "tool", "tools")}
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

      {indexState !== "ready" ? (
        <EmptyBlock
          title="The search index is not ready"
          body="Run memoir reindex to see recent saves."
        />
      ) : grouped.length === 0 ? (
        <EmptyBlock
          title="No recent changes"
          body={
            project
              ? `No tools saved notes to ${project} since ${sinceText}.`
              : "New saves will appear here."
          }
        />
      ) : compact ? (
        <div className="ask-digest">
          {grouped.slice(0, 4).map((group) => (
            <button
              key={group.project}
              onClick={() =>
                open("ChangesSince", { since, project: group.project })
              }
            >
              <strong>{group.project}</strong>
              <span>{formatCount(group.total, "note", "notes")}</span>
              <small>{fromWho(group.tools.map((tool) => tool.writer))}</small>
              <Icon name="folder" size="sm" />
            </button>
          ))}
          <button
            className="ask-link"
            onClick={() => open("ChangesSince", { since })}
          >
            See all changes →
          </button>
        </div>
      ) : (
        <div className="ask-change-groups">
          {grouped.map((projGroup) => (
            <section
              key={projGroup.project}
              className="ask-change-project"
              aria-label={`Project ${projGroup.project}`}
            >
              <div className="ask-change-project-head">
                <button
                  type="button"
                  className="ask-project-heading-btn"
                  onClick={() =>
                    open("ProjectOverview", { project: projGroup.project })
                  }
                >
                  <Icon name="folder" size="sm" />
                  <bdi>{projGroup.project}</bdi>
                </button>
                <span className="ask-count">
                  {formatCount(projGroup.total, "save", "saves")}
                </span>
              </div>

              <div className="ask-change-tools">
                {projGroup.tools.map((toolBucket) => (
                  <div key={toolBucket.writer} className="ask-change-tool">
                    <div className="ask-change-tool-head">
                      <WriterBadge writer={toolBucket.writer} />
                      <span className="ask-count">
                        {formatCount(
                          toolBucket.entries.length,
                          "note",
                          "notes",
                        )}
                      </span>
                    </div>

                    <ul className="ask-list">
                      {toolBucket.entries.map((entry) => (
                        <li key={entry.id}>
                          <button
                            type="button"
                            className="ask-row ask-row-compact"
                            onClick={() => open("MemoryCard", { id: entry.id })}
                          >
                            <bdi className="ask-row-line">
                              <PlainTextWithHidden text={entry.summary} />
                            </bdi>
                            <span className="ask-row-meta">
                              <span className="ask-kind">{entry.kind}</span>
                              {entry.git_branch ? (
                                <span className="ask-pill ask-pill-quiet">
                                  <Icon name="branch" size="sm" />
                                  <bdi>{entry.git_branch}</bdi>
                                </span>
                              ) : null}
                              <span className="ask-when">
                                {formatDateTime(entry.created)}
                              </span>
                              {entry.status === "flagged" ? (
                                <StatusBadge kind="flag" label="Flagged" />
                              ) : null}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          ))}

          {nextCursor !== null ? (
            <button
              type="button"
              className="ask-btn ask-btn-more"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? "Loading" : "Show more"}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
