import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useAsk } from "../context";
import {
  EmptyBlock,
  appName,
  ErrorBlock,
  errorMessage,
  formatCount,
  formatSinceLabel,
  plainReason,
  SegmentsText,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
  When,
} from "./shared";
import type {
  IndexState,
  MemoriesResponse,
  MemoryListProps,
  NoteSummary,
} from "./types";

export function MemoryList({
  query,
  project,
  tags,
  writer,
  status,
  since,
  limit,
  widen,
}: MemoryListProps) {
  const { api, open, version, reportMatches } = useAsk();
  const tagsKey = tags && tags.length > 0 ? tags.join("\u0000") : "";
  const normalizedTags = useMemo(
    () => (tagsKey ? tagsKey.split("\u0000").filter(Boolean) : []),
    [tagsKey],
  );

  const [items, setItems] = useState<readonly NoteSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [indexState, setIndexState] = useState<IndexState>("ready");
  const [total, setTotal] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [widened, setWidened] = useState<boolean>(false);
  const [anyTag, setAnyTag] = useState<boolean>(false);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  // Include widened results and every page, even for provider-rendered lists.
  useLayoutEffect(() => {
    if (reportMatches && items && !loading && indexState === "ready")
      return reportMatches(items.map((item) => item.id));
  }, [reportMatches, items, loading, indexState]);

  const buildRequest = useCallback(
    (cursor?: string, all = false, noTags = false): Record<string, unknown> => {
      const body: Record<string, unknown> = {};
      if (!all && query && query.trim() !== "") body.query = query.trim();
      if (project) body.project = project;
      if (!noTags && normalizedTags.length > 0) body.tags = normalizedTags;
      if (writer) body.writer = writer;
      if (status) body.status = status;
      if (since) body.since = since;
      if (limit !== undefined && limit > 0) body.limit = limit;
      if (cursor) body.cursor = cursor;
      return body;
    },
    [query, project, normalizedTags, writer, status, since, limit],
  );

  const filterKey = `${query ?? ""}|${project ?? ""}|${tagsKey}|${writer ?? ""}|${status ?? ""}|${since ?? ""}|${limit ?? ""}`;

  useEffect(() => {
    setItems(null);
    setNextCursor(null);
  }, [filterKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setWidened(false);
    setAnyTag(false);
    const searched = Boolean(query && query.trim() !== "");
    api<MemoriesResponse>("/api/memories", buildRequest())
      .then(async (res) => {
        if (cancelled) return;
        // Apps rarely tag a decision, so look for its words in every note before giving up.
        if (
          widen &&
          searched &&
          normalizedTags.length > 0 &&
          (res.items ?? []).length === 0
        ) {
          res = await api<MemoriesResponse>(
            "/api/memories",
            buildRequest(undefined, false, true),
          );
          if (cancelled) return;
          if ((res.items ?? []).length > 0) setAnyTag(true);
        }
        if (widen && searched && (res.items ?? []).length === 0) {
          res = await api<MemoriesResponse>(
            "/api/memories",
            buildRequest(undefined, true),
          );
          if (cancelled) return;
          setWidened(true);
        }
        const incoming = res.items ?? [];
        const capped =
          limit !== undefined && limit > 0
            ? incoming.slice(0, limit)
            : incoming;
        setItems(capped);
        setNextCursor(
          limit !== undefined && limit > 0 && incoming.length > limit
            ? null
            : (res.nextCursor ?? null),
        );
        setIndexState(res.index ?? "ready");
        setTotal(res.total ?? capped.length);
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
  }, [
    api,
    buildRequest,
    limit,
    version,
    retryTick,
    widen,
    query,
    normalizedTags,
  ]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api<MemoriesResponse>(
        "/api/memories",
        buildRequest(nextCursor, widened, anyTag),
      );
      setItems((prev) => [...(prev ?? []), ...(res.items ?? [])]);
      setNextCursor(res.nextCursor ?? null);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }, [api, buildRequest, loadingMore, nextCursor, widened, anyTag]);

  const activeFilters = useMemo(() => {
    const chips: { name: string; value: string }[] = [];
    if (query && query.trim() !== "")
      chips.push({ name: "Search", value: query.trim() });
    if (project) chips.push({ name: "Project", value: project });
    if (normalizedTags.length > 0 && !anyTag)
      chips.push({ name: "Tags", value: normalizedTags.join(", ") });
    if (writer) chips.push({ name: "Saved by", value: appName(writer) });
    if (status)
      chips.push({
        name: "Status",
        value: status === "flagged" ? "Flagged" : "Active",
      });
    if (since) chips.push({ name: "Since", value: formatSinceLabel(since) });
    return chips;
  }, [query, project, normalizedTags, anyTag, writer, status, since]);

  const isFiltered = activeFilters.length > 0;

  if (loading && items === null) {
    return (
      <section className="ask ask-card ask-memory-list" aria-label="Memories">
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && items === null) {
    return (
      <section className="ask ask-card ask-memory-list" aria-label="Memories">
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  const list = items ?? [];
  const countLabel = isFiltered
    ? formatCount(list.length, "match", "matches")
    : list.length === total
      ? formatCount(total, "note", "notes")
      : `${list.length.toLocaleString()} of ${formatCount(total, "note", "notes")}`;

  return (
    <section className="ask ask-card ask-memory-list" aria-label="Memories">
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Notes</h2>
          {indexState === "ready" ? (
            <span className="ask-count">{countLabel}</span>
          ) : null}
        </div>
        {loading ? (
          <span className="ask-refreshing" role="status">
            Refreshing
          </span>
        ) : null}
      </header>

      {activeFilters.length > 0 ? (
        <ul className="ask-filter-chips" aria-label="Active filters">
          {activeFilters.map((chip) => (
            <li key={`${chip.name}:${chip.value}`} className="ask-chip-item">
              <span className="ask-chip-name">{chip.name}:</span>{" "}
              <bdi>{chip.value}</bdi>
            </li>
          ))}
        </ul>
      ) : null}

      {widened ? (
        <p className="ask-muted">
          Nothing matched <bdi>{query}</bdi>, so here is everything else that
          fits.
        </p>
      ) : null}

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {indexState !== "ready" ? (
        <EmptyBlock
          title={
            indexState === "missing"
              ? "The search index is missing"
              : "The search index needs a rebuild"
          }
          body="Run memoir reindex so Memoir can list and search your notes."
        />
      ) : list.length === 0 ? (
        <EmptyBlock
          title={isFiltered ? "No matching notes" : "No notes yet"}
          body={
            isFiltered
              ? "No stored notes match these filters."
              : "Connect your apps with memoir setup to start saving notes."
          }
        />
      ) : (
        <>
          <ul className="ask-list" aria-label="Memory results">
            {list.map((note) => (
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
                    <bdi className="ask-proj">{note.project}</bdi>
                    <span className="ask-when">
                      <When iso={note.created} />
                    </span>
                    {note.status === "flagged" ? (
                      <StatusBadge kind="flag" label="Flagged" />
                    ) : null}
                  </span>
                  {note.reason ? (
                    <span className="ask-row-reason">
                      {plainReason(note.reason)}
                      {note.labels.length > 1
                        ? ` (+${note.labels.length - 1} more)`
                        : ""}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>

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
        </>
      )}
    </section>
  );
}
