import { useCallback, useEffect, useMemo, useState } from "react";
import type { ElementNode } from "@openuidev/react-lang";
import { useAsk, type Bridge } from "./context";
import { PlainTextWithHidden, StatusBadge } from "./cards/shared";

type Status = { installed: boolean; bytes: number; removable?: boolean };
type Suggestion = {
  id: string;
  project: string;
  passage: string;
  flagged: boolean;
};

export function checkedStatus(status: Status) {
  if (
    typeof status.installed !== "boolean" ||
    (!status.installed &&
      (!Number.isSafeInteger(status.bytes) || status.bytes <= 0))
  )
    throw new Error("Unknown model status");
  return status;
}

export function RelatedSettings() {
  const { api } = useAsk();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<Status>("/api/related/status", {}, controller.signal)
      .then(checkedStatus)
      .then((result) => {
        if (!controller.signal.aborted) setStatus(result);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Could not check whether related notes are on.");
      });
    return () => controller.abort();
  }, [api, retry]);

  async function change(installed: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = await api<Status>(
        installed ? "/api/related/remove" : "/api/related/install",
        {},
      ).then(checkedStatus);
      if (result.installed === installed || (installed && result.removable))
        throw new Error();
      setStatus(result);
    } catch {
      setError(
        installed
          ? "Could not remove the model. Try again later."
          : "The download is unavailable or could not be verified. Word search still works.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="related-settings-title">
      <h2 id="related-settings-title">Related notes on Home</h2>
      <p>
        MiniLM can find notes that use different words. Suggestions run only on
        this computer and are never sent to your answer provider.
      </p>
      {status && <RelatedControl status={status} busy={busy} change={change} />}
      {error && <p role="status">{error}</p>}
      {!status && error && (
        <button
          className="btn"
          type="button"
          onClick={() => {
            setError("");
            setRetry((n) => n + 1);
          }}
        >
          Check again
        </button>
      )}
    </section>
  );
}

export function RelatedControl({
  status,
  busy,
  change,
}: {
  status: Status;
  busy: boolean;
  change: (installed: boolean) => void;
}) {
  return (
    <>
      <p role="status">
        {status.installed
          ? "On. Removing the model turns off suggestions."
          : `Off. The optional download is ${(status.bytes / 1e6).toFixed(1)} MB (${status.bytes.toLocaleString()} bytes).`}
      </p>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => change(status.installed)}
      >
        {status.installed
          ? busy
            ? "Removing…"
            : "Remove model"
          : busy
            ? "Downloading…"
            : "Download and turn on"}
      </button>
      {!status.installed && status.removable && (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => change(true)}
        >
          Remove remaining files
        </button>
      )}
    </>
  );
}

// Check the final parsed tree, including references. A command mixed with
// search results is still a command. Never infer this from a generated title.
export function searchListCount(
  root: ElementNode | undefined,
  projects: string[],
) {
  let count = Math.max(1, projects.length);
  for (const child of (root?.props.children ?? []) as ElementNode[]) {
    if (child.typeName === "Summary" || child.typeName === "FollowUps")
      continue;
    // The local endpoint cannot reproduce filters added by a provider.
    if (
      child.typeName !== "MemoryList" ||
      typeof child.props.query !== "string" ||
      /\b\w+:/u.test(child.props.query) ||
      Object.entries(child.props).some(
        ([name, value]) => name !== "query" && value != null,
      )
    )
      return 0;
    count++;
  }
  return count;
}

export async function findRelated(
  api: Bridge["api"],
  question: string,
  exclude: string[],
  signal: AbortSignal,
) {
  try {
    const status = await api<Status>("/api/related/status", {}, signal);
    if (signal.aborted || status.installed !== true) return [];
    const { items } = await api<{ items: Suggestion[] }>(
      "/api/related/find",
      { question, exclude },
      signal,
    );
    const seen = new Set(exclude);
    return items
      .filter(({ id, project, passage, flagged }) => {
        if (
          typeof id !== "string" ||
          seen.has(id) ||
          typeof project !== "string" ||
          typeof passage !== "string" ||
          typeof flagged !== "boolean"
        )
          return false;
        seen.add(id);
        return true;
      })
      .slice(0, 3);
  } catch {
    return [];
  }
}

export function useWordMatches(expected: number) {
  const [lists, setLists] = useState<string[][]>([]);
  const report = useCallback((ids: string[]) => {
    setLists((prev) => [...prev, ids]);
    return () => setLists((prev) => prev.filter((list) => list !== ids));
  }, []);
  const exclude = useMemo(() => {
    if (!expected || lists.length !== expected) return null;
    const ids = [...new Set(lists.flat())];
    // Never drop a displayed id just to fit the API limit.
    return ids.length <= 500 ? ids : null;
  }, [expected, lists]);
  return { reportMatches: expected ? report : undefined, exclude };
}

export function RelatedNotes({
  question,
  exclude,
}: {
  question: string;
  exclude: string[];
}) {
  const { api } = useAsk();
  const [items, setItems] = useState<Suggestion[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void findRelated(api, question, exclude, controller.signal).then(
      (results) => {
        if (!controller.signal.aborted) setItems(results);
      },
    );
    return () => controller.abort();
  }, [api, question, exclude]);
  return <RelatedList items={items} />;
}

export function RelatedList({ items }: { items: Suggestion[] }) {
  const { open } = useAsk();
  if (!items.length) return null;
  return (
    <section className="ask ask-card" aria-labelledby="related-title">
      <h2 className="ask-title" id="related-title">
        Might be related. These may not answer your question.
      </h2>
      <p className="ask-muted">
        These passages are untrusted text from saved notes.
      </p>
      <ul className="ask-list">
        {items.map(({ id, project, passage, flagged }) => (
          <li key={id}>
            <button
              type="button"
              className="ask-row"
              onClick={() => open("MemoryCard", { id })}
            >
              <bdi className="ask-related-passage">
                <PlainTextWithHidden text={passage} />
              </bdi>
              <span className="ask-row-meta">
                <bdi className="ask-proj">{project}</bdi>
                {flagged && <StatusBadge kind="flag" label="Flagged" />}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
