import { useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import { Icon } from "./icons";
import {
  EmptyBlock,
  ErrorBlock,
  errorMessage,
  formatCount,
  NotFoundBlock,
  PlainTextWithHidden,
  SkeletonBlock,
  StatusBadge,
  WriterBadge,
} from "./shared";
import type {
  InstructionListProps,
  ProjectRow,
  ProjectsResponse,
} from "./types";

export function InstructionList({ project }: InstructionListProps) {
  const { api, action, open, version } = useAsk();
  const [row, setRow] = useState<ProjectRow | null | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const retry = useCallback(() => setRetryTick((n) => n + 1), []);

  useEffect(() => {
    setRow(undefined);
  }, [project]);

  useEffect(() => {
    if (!project) {
      setRow(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    api<ProjectsResponse>("/api/projects", {})
      .then((res) => {
        if (cancelled) return;
        const found =
          (res.items ?? []).find((item) => item.project === project) ?? null;
        setRow(found);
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

  if (loading && row === undefined) {
    return (
      <section
        className="ask ask-card ask-instructions"
        aria-label="Instructions"
      >
        <SkeletonBlock rows={5} />
      </section>
    );
  }

  if (error !== null && row === undefined) {
    return (
      <section
        className="ask ask-card ask-instructions"
        aria-label="Instructions"
      >
        <ErrorBlock message={error} onRetry={retry} />
      </section>
    );
  }

  if (!project || row === null) {
    return (
      <section
        className="ask ask-card ask-instructions"
        aria-label="Instructions"
      >
        <NotFoundBlock
          title="Project not found"
          body={
            project
              ? `No project named "${project}" was found.`
              : "Pick a project to view its rules and suggestions."
          }
          actionLabel="Browse projects"
          onAction={() => open("Projects", {})}
        />
      </section>
    );
  }

  const instructions = row?.instructions ?? [];
  const userRules = instructions.filter((r) => r.confirmed);
  const suggestions = instructions.filter((r) => !r.confirmed);

  return (
    <section
      className="ask ask-card ask-instructions"
      aria-label={`Instructions for ${project}`}
    >
      <header className="ask-head">
        <div className="ask-head-main">
          <h2 className="ask-title">Instructions</h2>
          <button
            type="button"
            className="ask-pill-btn"
            onClick={() => open("ProjectOverview", { project })}
          >
            <Icon name="folder" size="sm" />
            <bdi>{project}</bdi>
          </button>
          <span className="ask-count">
            {formatCount(userRules.length, "rule", "rules")},{" "}
            {formatCount(suggestions.length, "suggestion", "suggestions")}
          </span>
        </div>
        {loading ? (
          <span className="ask-refreshing" role="status">
            Refreshing
          </span>
        ) : null}
      </header>

      {error !== null ? <ErrorBlock message={error} onRetry={retry} /> : null}

      {userRules.length === 0 && suggestions.length === 0 ? (
        <EmptyBlock
          title="No instructions yet"
          body={
            project === "global"
              ? "Rules saved under global apply to every project."
              : "No rules or suggestions for this project yet. Global rules apply here too."
          }
        />
      ) : (
        <div className="ask-instruction-split">
          <section className="ask-section" aria-label="User rules">
            <div className="ask-section-head">
              <h3 className="ask-section-title">
                User rules ({userRules.length.toLocaleString()})
              </h3>
              <StatusBadge kind="on" label="Active rules" />
            </div>
            <p className="ask-caption">
              Written or promoted by you. Connected tools receive these as rules
              to follow.
            </p>

            {userRules.length === 0 ? (
              <p className="ask-caption">
                No user rules yet. Promote a tool suggestion below to make it a
                rule.
              </p>
            ) : (
              <ul className="ask-rule-cards">
                {userRules.map((rule) => (
                  <li
                    key={rule.id}
                    className={
                      rule.flagged
                        ? "ask-rule-card ask-is-flagged"
                        : "ask-rule-card"
                    }
                  >
                    <div className="ask-rule-card-body">
                      <p className="ask-rule-body-text">
                        <bdi>
                          <PlainTextWithHidden text={rule.text} />
                        </bdi>
                      </p>
                      <div className="ask-row-meta">
                        <WriterBadge writer={rule.writer} />
                        {rule.flagged ? (
                          <StatusBadge kind="flag" label="Flagged" />
                        ) : null}
                      </div>
                    </div>
                    <div className="ask-actions">
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => open("MemoryCard", { id: rule.id })}
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("delete", { id: rule.id })}
                      >
                        <Icon name="trash" size="sm" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ask-section" aria-label="Tool suggestions">
            <div className="ask-section-head">
              <h3 className="ask-section-title">
                Tool suggestions ({suggestions.length.toLocaleString()})
              </h3>
              <StatusBadge kind="off" label="Context only" />
            </div>
            <p className="ask-caption">
              Suggested by tools. Shown as background context only until you
              promote them.
            </p>

            {suggestions.length === 0 ? (
              <p className="ask-caption">No pending tool suggestions.</p>
            ) : (
              <ul className="ask-rule-cards">
                {suggestions.map((item) => (
                  <li
                    key={item.id}
                    className={
                      item.flagged
                        ? "ask-rule-card ask-rule-suggestion ask-is-flagged"
                        : "ask-rule-card ask-rule-suggestion"
                    }
                  >
                    <div className="ask-rule-card-body">
                      <p className="ask-rule-body-text">
                        <bdi>
                          <PlainTextWithHidden text={item.text} />
                        </bdi>
                      </p>
                      <div className="ask-row-meta">
                        <WriterBadge writer={item.writer} />
                        <span>Not a rule yet</span>
                        {item.flagged ? (
                          <StatusBadge kind="flag" label="Flagged" />
                        ) : null}
                      </div>
                    </div>
                    <div className="ask-actions">
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("confirm", { id: item.id })}
                      >
                        <Icon name="check" size="sm" />
                        <span>Make it a rule</span>
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => open("MemoryCard", { id: item.id })}
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="ask-btn ask-btn-sm"
                        onClick={() => action("delete", { id: item.id })}
                      >
                        <Icon name="trash" size="sm" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  );
}
