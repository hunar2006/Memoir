import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";
import { useAsk } from "../context";
import { Icon, type IconName } from "./icons";
import { countCodePoints } from "./shared";
import type { ProposedNoteProps, ProposedRuleProps } from "./types";

const MAX_NOTE_CHARS = 8000;
const MAX_RULE_CHARS = 1500;

interface ProposalFormProps {
  project: string;
  text: string;
  actionKind: "add" | "instruct";
  maxChars: number;
  rows: number;
  className: string;
  title: string;
  caption: string;
  textareaLabel: string;
  placeholder: string;
  submitIcon: IconName;
  submitLabel: string;
  showScope?: boolean;
}

function ProposalForm({
  project,
  text,
  actionKind,
  maxChars,
  rows,
  className,
  title,
  caption,
  textareaLabel,
  placeholder,
  submitIcon,
  submitLabel,
  showScope = false,
}: ProposalFormProps) {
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
  const tooLong = length > maxChars;
  const isDirty = draft !== text;
  const canSubmit = Boolean(project) && draft.trim().length > 0 && !tooLong;

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!canSubmit) return;
      action(actionKind, { project, text: draft.trim() });
    },
    [action, actionKind, canSubmit, draft, project],
  );

  return (
    <form className={className} onSubmit={handleSubmit} aria-label={title}>
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">{title}</h2>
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
          {showScope ? (
            <span className="ask-count">
              {project === "global"
                ? "Applies to every project"
                : "Applies to this project"}
            </span>
          ) : null}
        </div>
      </header>

      <p className="ask-caption">{caption}</p>

      <label htmlFor={textareaId} className="ask-visually-hidden">
        {textareaLabel}
      </label>
      <textarea
        id={textareaId}
        className="ask-input ask-textarea ask-mono"
        rows={rows}
        value={draft}
        onChange={handleChange}
        placeholder={placeholder}
      />

      <div className="ask-editor-foot">
        <span
          className={
            tooLong ? "ask-char-count ask-char-over" : "ask-char-count"
          }
        >
          {length.toLocaleString()} / {maxChars.toLocaleString()} characters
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
            <Icon name={submitIcon} size="sm" />
            <span>{submitLabel}</span>
          </button>
        </div>
      </div>
    </form>
  );
}

export function ProposedNote({ project, text }: ProposedNoteProps) {
  return (
    <ProposalForm
      project={project}
      text={text}
      actionKind="add"
      maxChars={MAX_NOTE_CHARS}
      rows={5}
      className="ask ask-card ask-proposal"
      title="Proposed note"
      caption="Review and edit before saving. Nothing is written until you confirm."
      textareaLabel="Proposed note text"
      placeholder="Write the note to save"
      submitIcon="plus"
      submitLabel="Save note"
    />
  );
}

export function ProposedRule({ project, text }: ProposedRuleProps) {
  return (
    <ProposalForm
      project={project}
      text={text}
      actionKind="instruct"
      maxChars={MAX_RULE_CHARS}
      rows={3}
      className="ask ask-card ask-proposal ask-proposal-rule"
      title="Proposed rule"
      caption="Rules are given to every connected tool to follow. Check the wording before saving."
      textareaLabel="Proposed rule text"
      placeholder="Write the rule for your apps"
      submitIcon="check"
      submitLabel="Save rule"
      showScope
    />
  );
}
