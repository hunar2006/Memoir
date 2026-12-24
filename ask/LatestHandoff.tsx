import { useEffect, useState, type ReactNode } from "react";
import { useAsk } from "./context";
import { Icon } from "./cards/icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  When,
  WriterBadge,
} from "./cards/shared";
import type { HandoffNote, HandoffResponse } from "./cards/types";

export function LatestHandoffCard({ handoff }: { handoff: HandoffNote }) {
  const { open } = useAsk();
  const { copiedKey, copyError, copy } = useCopyState();
  const copied = copiedKey === handoff.id;

  return (
    <div className="ask-latest-handoff">
      <div className="ask-row-meta">
        <strong>
          <bdi>{handoff.project}</bdi>
        </strong>
        <span className="ask-branch">
          <Icon name="branch" size="sm" />
          <bdi>{handoff.git_branch ?? "No branch recorded"}</bdi>
        </span>
        <When iso={handoff.created} relative />
        <WriterBadge writer={handoff.writer} />
        {handoff.status === "flagged" && (
          <StatusBadge kind="flag" label="Flagged" />
        )}
      </div>
      {handoff.status === "flagged" && (
        <p className="ask-notice">
          This handoff matched a safety check. Inspect it before acting on it.
        </p>
      )}
      <div
        className="ask-note-body ask-handoff-preview"
        role="region"
        aria-label="Handoff text"
        tabIndex={0}
      >
        <PlainTextWithHidden text={handoff.content} />
      </div>
      <div className="ask-actions">
        <button
          type="button"
          className="btn primary"
          onClick={() => void copy(handoff.id, handoff.content)}
        >
          <Icon name={copied ? "check" : "copy"} size="sm" />
          {copied ? "Copied" : "Copy for another app"}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => open("MemoryCard", { id: handoff.id })}
        >
          Open note
        </button>
        {handoff.t3?.continue && (
          <a className="btn" href={handoff.t3.continue}>
            Continue in T3 Code
          </a>
        )}
        {handoff.t3?.thread && (
          <a className="btn" href={handoff.t3.thread}>
            Open thread
          </a>
        )}
      </div>
      {handoff.t3?.continue && (
        <p className="ask-caption">
          {handoff.t3.repo
            ? `Continue in T3 Code starts a new chat in your project for ${handoff.t3.repo.replace("https://", "")}.`
            : "Continue in T3 Code starts a new chat without a project, because Memoir has no GitHub, GitLab, Bitbucket or Codeberg link for this one."}
          {handoff.t3.thread && " Open thread goes back to the original chat."}
        </p>
      )}
      {copyError && (
        <p className="ask-caption" role="status">
          {copyError}
        </p>
      )}
    </div>
  );
}

/**
 * `empty` renders when the store has no handoff yet. It gets a refresh to call when one
 * arrives, and stays mounted after the handoff shows, so its state (such as a prompt
 * still to copy) survives.
 */
export function LatestHandoff({
  empty,
}: {
  empty?: (refresh: () => void) => ReactNode;
}) {
  const { api } = useAsk();
  const [result, setResult] = useState<HandoffResponse>();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [wasEmpty, setWasEmpty] = useState(false);
  useEffect(() => {
    let alive = true;
    setResult(undefined);
    setError(null);
    void api<HandoffResponse>("/api/handoff/latest")
      .then((data) => {
        if (alive) setResult(data);
      })
      .catch((err: unknown) => {
        if (alive) setError(errorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, [api, attempt]);

  const none = result?.index === "ready" && !result.handoff;
  if (none && !wasEmpty) setWasEmpty(true);
  // Same position whether or not the section shows, so the guide keeps its state.
  return (
    <>
      {!none && (
        <section
          className="ask-home-section"
          aria-labelledby="ask-latest-heading"
        >
          <h2 id="ask-latest-heading">Latest handoff</h2>
          {error ? (
            <ErrorBlock
              message={error}
              onRetry={() => setAttempt((n) => n + 1)}
            />
          ) : !result ? (
            <SkeletonBlock rows={2} />
          ) : result.handoff ? (
            <LatestHandoffCard
              key={result.handoff.id}
              handoff={result.handoff}
            />
          ) : (
            <EmptyBlock
              title="The search index is not ready"
              body="Run memoir reindex to load handoffs."
            />
          )}
        </section>
      )}
      {(wasEmpty || none) && empty?.(() => setAttempt((n) => n + 1))}
    </>
  );
}
