import { useEffect, useState } from "react";
import type { FirstHandoffStep } from "../src/ui/first-handoff";
import { useCopyState } from "./cards/shared";
import { Icon } from "./cards/icons";

export interface FirstHandoffView {
  handoff: { project: string } | null;
  dismissed: boolean;
  steps: FirstHandoffStep[];
}
type Api = <T>(
  path: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;

export const POLL_MS = 5000;

/**
 * Asks until there is nothing left to show: a handoff exists, the guide was dismissed,
 * or no app can save. Shows the guide, and reports any handoff it finds, even one saved
 * before the guide showed, so Home can load it. The returned stop aborts the request in
 * flight and the next check.
 */
export function watchFirstHandoff(
  api: Api,
  show: (view: FirstHandoffView) => void,
  arrive: (project: string) => void,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    try {
      const next = await api<FirstHandoffView>(
        "/api/first-handoff",
        {},
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (next.handoff) {
        arrive(next.handoff.project);
        return;
      }
      if (next.dismissed || next.steps.length === 0) return;
      show(next);
    } catch {
      if (controller.signal.aborted) return;
    }
    timer = setTimeout(() => void check(), POLL_MS);
  };
  void check();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

/**
 * D-126: before the store holds any handoff, Home offers the same two prompts setup
 * printed. It checks again while shown, says so when the first handoff arrives (the
 * second prompt stays to copy), and asks Home to load it.
 */
export function FirstHandoffGuide({
  api,
  openProject,
  refresh,
}: {
  api: Api;
  openProject: (project: string) => void;
  refresh: () => void;
}) {
  const [view, setView] = useState<FirstHandoffView | null>(null);
  const [arrived, setArrived] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);
  const { copiedKey, copyError, copy } = useCopyState();

  useEffect(
    () =>
      hidden || arrived
        ? undefined
        : watchFirstHandoff(api, setView, (project) => {
            setArrived(project);
            refresh();
          }),
    // refresh is a new function each render; the watch must not restart for it.
    [api, hidden, arrived],
  );

  if (hidden) return null;
  const hide = (
    <button type="button" className="ask-link" onClick={() => setHidden(true)}>
      Hide
    </button>
  );
  if (!view) return null;
  return (
    <section className="ask-first-handoff" aria-labelledby="first-handoff">
      <h2 id="first-handoff">
        <span role="status">
          {arrived ? "Your first handoff arrived" : "Try your first handoff"}
        </span>
      </h2>
      {view.steps.map((step, i) =>
        arrived && i === 0 ? null : (
          <p key={i} className="ask-first-handoff-step">
            {step.lead}{" "}
            <span className="ask-first-handoff-prompt">{step.prompt}</span>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              aria-label={`Copy prompt ${i + 1}`}
              onClick={() => void copy(String(i), step.prompt)}
            >
              <Icon
                name={copiedKey === String(i) ? "check" : "copy"}
                size="sm"
              />
              <span>{copiedKey === String(i) ? "Copied" : "Copy"}</span>
            </button>
          </p>
        ),
      )}
      {copyError && <p role="alert">{copyError}</p>}
      {dismissError && <p role="alert">{dismissError}</p>}
      <div className="ask-first-handoff-actions">
        {arrived ? (
          <>
            <button
              type="button"
              className="ask-btn ask-btn-sm"
              onClick={() => openProject(arrived)}
            >
              Open {arrived}
            </button>
            {hide}
          </>
        ) : (
          <>
            <button
              type="button"
              className="ask-link"
              onClick={() => {
                setDismissError(null);
                api("/api/first-handoff/dismiss").then(
                  () => setHidden(true),
                  () =>
                    setDismissError(
                      "Memoir could not save this choice, so the guide will show again next time. Use Hide to close it for now.",
                    ),
                );
              }}
            >
              Don&apos;t show this again
            </button>
            {dismissError && hide}
          </>
        )}
      </div>
    </section>
  );
}
