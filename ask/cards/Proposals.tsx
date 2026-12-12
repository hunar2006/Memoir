import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import { countCodePoints } from "./shared";
import type { ProposedNoteProps, ProposedRuleProps } from "./types";

const MAX_NOTE_CHARS = 8000;
const MAX_RULE_CHARS = 1500;

export function ProposedNote({ project, text }: ProposedNoteProps) {
  const { action, open } = useAsk();
  const [draft, setDraft] = useState<string>(text);
  const textareaId = useId();

  useEffect(() => {
    setDraft(text);
  }, [text]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDraft(event.target.value);
    },
    [],
  );

  const length = countCodePoints(draft);
  const tooLong = length > MAX_NOTE_CHARS;
  const isDirty = draft !== text;
  const canSubmit = Boolean(project) && draft.trim().length > 0 && !tooLong;

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!canSubmit) return;
      action("add", { project, text: draft.trim() });
    },
    [action, canSubmit, draft, project],
  );

  return (
    <form
      className="ask ask-card ask-proposal"
      onSubmit={handleSubmit}
      aria-label="Proposed note"
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Proposed note</h2>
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
        </div>
      </header>

      <p className="ask-caption">
        Review and edit before saving. Nothing is written until you confirm.
      </p>

      <label htmlFor={textareaId} className="ask-visually-hidden">
        Proposed note text
      </label>
      <textarea
        id={textareaId}
        className="ask-input ask-textarea ask-mono"
        rows={5}
        value={draft}
        onChange={handleChange}
        placeholder="Write the note to save"
      />

      <div className="ask-editor-foot">
        <span
          className={
            tooLong ? "ask-char-count ask-char-over" : "ask-char-count"
          }
        >
          {length.toLocaleString()} / {MAX_NOTE_CHARS.toLocaleString()}{" "}
          characters
        </span>
        <div className="ask-actions">
          {isDirty ? (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => setDraft(text)}
            >
              Reset
            </button>
          ) : null}
          <button
            type="submit"
            className="ask-btn ask-btn-primary ask-btn-sm"
            disabled={!canSubmit}
          >
            <Icon name="plus" size="sm" />
            <span>Save note</span>
          </button>
        </div>
      </div>
    </form>
  );
}

export function ProposedRule({ project, text }: ProposedRuleProps) {
  const { action, open } = useAsk();
  const [draft, setDraft] = useState<string>(text);
  const textareaId = useId();

  useEffect(() => {
    setDraft(text);
  }, [text]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      setDraft(event.target.value);
    },
    [],
  );

  const length = countCodePoints(draft);
  const tooLong = length > MAX_RULE_CHARS;
  const isDirty = draft !== text;
  const canSubmit = Boolean(project) && draft.trim().length > 0 && !tooLong;

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!canSubmit) return;
      action("instruct", { project, text: draft.trim() });
    },
    [action, canSubmit, draft, project],
  );

  return (
    <form
      className="ask ask-card ask-proposal ask-proposal-rule"
      onSubmit={handleSubmit}
      aria-label="Proposed rule"
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Proposed rule</h2>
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
          <span className="ask-count">
            {project === "global"
              ? "Applies to every project"
              : "Applies to this project"}
          </span>
        </div>
      </header>

      <p className="ask-caption">
        Rules are given to every connected tool to follow. Check the wording
        before saving.
      </p>

      <label htmlFor={textareaId} className="ask-visually-hidden">
        Proposed rule text
      </label>
      <textarea
        id={textareaId}
        className="ask-input ask-textarea ask-mono"
        rows={3}
        value={draft}
        onChange={handleChange}
        placeholder="Write the rule for your tools"
      />

      <div className="ask-editor-foot">
        <span
          className={
            tooLong ? "ask-char-count ask-char-over" : "ask-char-count"
          }
        >
          {length.toLocaleString()} / {MAX_RULE_CHARS.toLocaleString()}{" "}
          characters
        </span>
        <div className="ask-actions">
          {isDirty ? (
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => setDraft(text)}
            >
              Reset
            </button>
          ) : null}
          <button
            type="submit"
            className="ask-btn ask-btn-primary ask-btn-sm"
            disabled={!canSubmit}
          >
            <Icon name="check" size="sm" />
            <span>Save rule</span>
          </button>
        </div>
      </div>
    </form>
  );
}
