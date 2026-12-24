import { type ChangeEvent, useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  countCodePoints,
  ErrorBlock,
  errorMessage,
  formatCount,
  isNotFoundError,
  NotFoundBlock,
  plainReason,
  SegmentsText,
  SkeletonBlock,
  StatusBadge,
  useCopyState,
  WriterBadge,
  When,
} from "./shared";
import type { MemoryCardProps, NoteDetail } from "./types";

const MAX_NOTE_CODE_POINTS = 8000;

interface LoadedNote {
  readonly note: NoteDetail;
  readonly held: boolean;
}

export function MemoryCard({ id }: MemoryCardProps) {
  const { api, action, open, version } = useAsk();
  const [loaded, setLoaded] = useState<LoadedNote | null>(null);
  const [notFound, setNotFound] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [modelView, setModelView] = useState<boolean>(false);
  const [editing, setEditing] = useState<boolean>(false);
  const [draft, setDraft] = useState<string>("");
  const { copiedKey, copyError, copy } = useCopyState();

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setLoaded(null);
    setNotFound(false);
    setModelView(false);
    setEditing(false);
    setDraft("");
  }, [id]);

  useEffect(() => {
    if (!id) {
      setLoaded(null);
      setNotFound(true);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotFound(false);

    api<NoteDetail>("/api/memories/get", { id })
      .then((note) => {
        if (cancelled) return;
        setLoaded({ note, held: false });
        setLoading(false);
      })
      .catch(async (err: unknown) => {
        if (cancelled) return;
        if (isNotFoundError(err)) {
          try {
            const heldNote = await api<NoteDetail>("/api/held/get", { id });
            if (cancelled) return;
            setLoaded({ note: heldNote, held: true });
            setLoading(false);
            return;
          } catch (heldErr: unknown) {
            if (cancelled) return;
            if (isNotFoundError(heldErr)) {
              setLoaded(null);
              setNotFound(true);
              setLoading(false);
              return;
            }
            setError(errorMessage(heldErr));
            setLoading(false);
            return;
          }
        }
        setError(errorMessage(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, id, version, retryTick]);

  const startEdit = useCallback(() => {
    if (!loaded) return;
    setDraft(loaded.note.body.map((part) => part.text).join(""));
    setEditing(true);
    setModelView(false);
  }, [loaded]);

  const handleDraftChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDraft(event.target.value);
    },
    [],
  );

  useEffect(() => {
    setEditing(false);
  }, [version]);

  const submitEdit = useCallback(() => {
    if (!loaded) return;
    const trimmed = draft.trim();
    if (!trimmed || countCodePoints(draft) > MAX_NOTE_CODE_POINTS) return;
    action("edit", { id: loaded.note.id, text: draft });
  }, [action, draft, loaded]);

  if (loading && loaded === null) {
    return (
      <article className="ask ask-card ask-memory-card" aria-label="Memory">
        <SkeletonBlock rows={6} />
      </article>
    );
  }

  if (notFound) {
    return (
      <article className="ask ask-card ask-memory-card" aria-label="Memory">
        <NotFoundBlock
          title="Memory not found"
          body="This note may have been deleted, superseded, or moved."
          actionLabel="Browse notes"
          onAction={() => open("MemoryList", {})}
        />
      </article>
    );
  }

  if (error !== null && loaded === null) {
    return (
      <article className="ask ask-card ask-memory-card" aria-label="Memory">
        <ErrorBlock message={error} onRetry={retry} />
      </article>
    );
  }

  if (loaded === null) return null;

  const { note, held } = loaded;
  const flagged = note.status === "flagged";
  const plainBody = note.body.map((part) => part.text).join("");
  const draftLength = countCodePoints(draft);
  const draftTooLong = draftLength > MAX_NOTE_CODE_POINTS;

  return (
    <article
      className={
        flagged
          ? "ask ask-card ask-memory-card ask-is-flagged"
          : "ask ask-card ask-memory-card"
      }
      aria-label={held ? "Held note" : "Memory"}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-detail-title">{held ? "Held note" : "Memory"}</h2>
          {held ? (
            <StatusBadge kind="held" label="Held" />
          ) : flagged ? (
            <StatusBadge kind="flag" label="Flagged" />
          ) : (
            <StatusBadge kind="on" label="Active" />
          )}
          {loading ? (
            <span className="ask-refreshing" role="status">
              Refreshing
            </span>
          ) : null}
        </div>

        <div className="ask-actions">
          {held ? (
            <>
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
            </>
          ) : (
            <>
              {flagged ? (
                <button
                  type="button"
                  className="ask-btn ask-btn-sm"
                  onClick={() => action("fine", { id: note.id })}
                >
                  <Icon name="check" size="sm" />
                  <span>Mark as fine</span>
                </button>
              ) : null}
              <button
                type="button"
                className="ask-btn ask-btn-sm"
                onClick={startEdit}
              >
                <Icon name="pencil" size="sm" />
                <span>Edit</span>
              </button>
              <button
                type="button"
                className="ask-btn ask-btn-sm"
                onClick={() => action("pin", { id: note.id })}
              >
                <Icon name="pin" size="sm" />
                <span>Pin as brief</span>
              </button>
              <button
                type="button"
                className="ask-btn ask-btn-sm"
                onClick={() => action("delete", { id: note.id })}
              >
                <Icon name="trash" size="sm" />
                <span>Delete</span>
              </button>
            </>
          )}
        </div>
      </header>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      <div className="ask-detail-grid">
        <div className="ask-detail-main">
          {(held || flagged) && note.why.length > 0 ? (
            <section className="ask-why" aria-label="Safety reasons">
              <h3 className="ask-section-title">
                {held ? "Why it was held" : "Why it is flagged"}
              </h3>
              <ul className="ask-why-list">
                {note.why.map((w) => (
                  <li key={w.label}>{plainReason(w.sentence)}</li>
                ))}
              </ul>
            </section>
          ) : null}

          {editing ? (
            <section className="ask-section" aria-label="Edit note">
              <h3 className="ask-section-title">Edit note</h3>
              <p className="ask-caption">
                Saving creates a new note by you and keeps the older version in
                history.
              </p>
              <textarea
                className="ask-input ask-textarea ask-mono"
                rows={8}
                aria-label="Edited note text"
                value={draft}
                onChange={handleDraftChange}
              />
              <div className="ask-editor-foot">
                <span
                  className={
                    draftTooLong
                      ? "ask-char-count ask-char-over"
                      : "ask-char-count"
                  }
                >
                  {draftLength.toLocaleString()} /{" "}
                  {MAX_NOTE_CODE_POINTS.toLocaleString()} characters
                </span>
                <div className="ask-actions">
                  <button
                    type="button"
                    className="ask-btn ask-btn-sm"
                    onClick={() => setEditing(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="ask-btn ask-btn-primary ask-btn-sm"
                    disabled={draft.trim().length === 0 || draftTooLong}
                    onClick={submitEdit}
                  >
                    Save edit
                  </button>
                </div>
              </div>
            </section>
          ) : (
            <section className="ask-section" aria-label="Note body">
              <div className="ask-section-head">
                <h3 className="ask-section-title">Note</h3>
                <div className="ask-actions">
                  <button
                    type="button"
                    className="ask-btn ask-btn-sm"
                    aria-pressed={modelView}
                    onClick={() => setModelView((v) => !v)}
                  >
                    <Icon name="eye" size="sm" />
                    <span>As a model sees it</span>
                  </button>
                  <button
                    type="button"
                    className="ask-btn ask-btn-sm"
                    onClick={() =>
                      void copy(
                        "note",
                        modelView && note.model ? note.model : plainBody,
                      )
                    }
                  >
                    <Icon
                      name={copiedKey === "note" ? "check" : "copy"}
                      size="sm"
                    />
                    <span>{copiedKey === "note" ? "Copied" : "Copy"}</span>
                  </button>
                </div>
              </div>

              {copyError ? (
                <p className="ask-caption" role="status">
                  {copyError}
                </p>
              ) : null}

              {!modelView ? (
                <pre
                  className="ask-note-body"
                  tabIndex={0}
                  aria-label="Note text"
                >
                  <SegmentsText parts={note.body} />
                </pre>
              ) : note.model === null ? (
                <p className="ask-caption">
                  Not in the index, so no tool can recall it.
                </p>
              ) : (
                <>
                  <p className="ask-caption">
                    {held
                      ? "Held notes are never recalled. If approved, a search returns:"
                      : "A search returns:"}
                  </p>
                  <pre
                    className="ask-note-body"
                    tabIndex={0}
                    aria-label="Recalled form"
                  >
                    {note.model}
                  </pre>
                </>
              )}
            </section>
          )}
        </div>

        <aside className="ask-detail-side" aria-label="Provenance">
          <dl className="ask-provenance">
            <div className="ask-prov-row">
              <dt>Saved by</dt>
              <dd>
                <WriterBadge writer={note.writer} />
              </dd>
            </div>
            <div className="ask-prov-row">
              <dt>{held ? "Would go to" : "Project"}</dt>
              <dd>
                <button
                  type="button"
                  className="ask-link-btn"
                  onClick={() =>
                    open("ProjectOverview", { project: note.project })
                  }
                >
                  <bdi>{note.project}</bdi>
                </button>
              </dd>
            </div>
            <div className="ask-prov-row">
              <dt>Created</dt>
              <dd>
                <When iso={note.created} />
              </dd>
            </div>
            <div className="ask-prov-row">
              <dt>Size</dt>
              <dd>
                {formatCount(note.lines, "line", "lines")},{" "}
                {formatCount(note.bytes, "byte", "bytes")}
              </dd>
            </div>
            {note.git_branch && (
              <div className="ask-prov-row">
                <dt>Branch</dt>
                <dd>
                  <bdi>{note.git_branch}</bdi>
                </dd>
              </div>
            )}
            {note.t3?.thread && (
              <div className="ask-prov-row">
                <dt>Saved from</dt>
                <dd>
                  <a href={note.t3.thread}>T3 Code thread</a>
                </dd>
              </div>
            )}
            {note.tags.length > 0 ? (
              <div className="ask-prov-row">
                <dt>Tags</dt>
                <dd className="ask-tags">
                  {note.tags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="ask-tag-btn"
                      onClick={() =>
                        open("MemoryList", {
                          project: note.project,
                          tags: [tag],
                        })
                      }
                    >
                      <bdi>#{tag}</bdi>
                    </button>
                  ))}
                </dd>
              </div>
            ) : null}
            <div className="ask-prov-row">
              <dt>Id</dt>
              <dd className="ask-id">{note.id}</dd>
            </div>
            <div className="ask-prov-row">
              <dt>File</dt>
              <dd className="ask-path">
                <bdi>{note.path}</bdi>
              </dd>
            </div>
          </dl>
        </aside>
      </div>
    </article>
  );
}
