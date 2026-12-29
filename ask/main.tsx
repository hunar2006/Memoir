import "./zod-config";
import {
  Component,
  createElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { Renderer } from "@openuidev/react-lang";
import { Context, type Bridge, type Props } from "./context";
import { library, Missing, parseScreen } from "./library";
import {
  answersLocally,
  detectProject,
  isFreeQuestion,
  intent,
  type Destination,
} from "./intents";
import type { HandoffResponse } from "./cards/types";
import {
  Connect,
  Disclosure,
  names,
  SettingsPanel,
  type Settings,
} from "./settings";
import * as Cards from "./components";
import { FirstHandoffGuide } from "./first-handoff";
import { Icon, type IconName } from "./cards/icons";
import { LatestHandoff } from "./LatestHandoff";
import {
  RelatedNotes,
  RelatedSettings,
  searchListCount,
  useWordMatches,
} from "./related";
import "./ask.css";

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <Missing /> : this.props.children;
  }
}

type Project = { project: string; lastWrite: string | null };
const choices = [
  "What changed this week?",
  "What needs review?",
  "Find duplicate notes",
  "Show my apps",
];
const chipIcon = (q: string): IconName =>
  q.startsWith("What changed")
    ? "clock"
    : q.startsWith("What needs")
      ? "inbox"
      : q.startsWith("Decisions")
        ? "branch"
        : q.startsWith("Find duplicate")
          ? "copy"
          : "plug";
function Chips({ items, run }: { items: string[]; run: (q: string) => void }) {
  return (
    <div className="ask-chips">
      {items.map((q, i) => (
        <button key={i} onClick={() => run(q)}>
          <Icon name={chipIcon(q)} size="sm" />
          {q}
        </button>
      ))}
    </div>
  );
}
type Preview = { text: string; query: string; projects: string[] };
type Matches = Pick<Preview, "query" | "projects">;

// This request only reads the local index. A slow or absent provider must never
// hold up these results. Reuse the very same preview for remote confirmation.
export function startQuestion(
  bridge: Bridge,
  question: string,
  revision: string,
  signal: AbortSignal,
  show: (matches: Matches) => void,
  mode: "local" | "confirm" | "stream",
) {
  const body = { question, revision };
  const preview = bridge
    .api<Preview>("/api/ask/preview", body, signal)
    .then(({ text, query, projects }) => {
      if (!signal.aborted && (query || projects.length > 0))
        show({ query, projects });
      return text;
    })
    .catch(() => null);
  return {
    preview,
    result: mode === "stream" ? bridge.stream(body, signal) : null,
  };
}

export function MatchingNotes({
  query,
  projects,
  supplemental = false,
}: Matches & { supplemental?: boolean }) {
  // A request for a project's notes can leave only the word "notes" after
  // project detection. Keep the search first, then list only that project.
  const browse = /^(?:notes?|memories)$/iu.test(query);
  return (
    <section
      className={supplemental ? "ask-screen ask-supplemental" : "ask-screen"}
    >
      <h1>{query ? "Notes that match" : "Project notes"}</h1>
      {projects.length ? (
        projects.map((project) => (
          <Cards.MemoryList
            key={project}
            query={query}
            project={project}
            widen={browse}
          />
        ))
      ) : (
        <Cards.MemoryList query={query} />
      )}
    </section>
  );
}

export function App({ bridge, version }: { bridge: Bridge; version: number }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [config, setConfig] = useState(false);
  const openSettings = () =>
    bridge.openSettings ? bridge.openSettings() : setConfig(true);
  const [projects, setProjects] = useState<Project[] | null>(null);
  // The week is always the last seven days.
  const [weekAgo] = useState(() =>
    new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
  );
  const [question, setQuestion] = useState("");
  const [destination, setDestination] = useState<Destination | null>(null);
  const [matches, setMatches] = useState<Matches | null>(null);
  const [response, setResponse] =
    useState<ReturnType<typeof parseScreen>>(null);
  const [freeQuestion, setFreeQuestion] = useState("");
  const [status, setStatus] = useState<
    | "home"
    | "loading"
    | "done"
    | "offline"
    | "error"
    | "changed"
    | "invalid"
    | "stopped"
    | "confirm"
  >("home");
  // What a remote question would send, shown before it is sent.
  const [pending, setPending] = useState<{ q: string; text: string } | null>(
    null,
  );
  const [trusted, setTrusted] = useState(false);
  const [sequence, setSequence] = useState(0);
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLDivElement>(null);

  // Share reads within one screen. New screens and confirmed actions invalidate
  // the map. Settings and mutations are deliberately never memoized.
  const api = useMemo(() => {
    const cache = new Map<string, Promise<unknown>>();
    return function read<T>(
      path: string,
      body?: Props,
      signal?: AbortSignal,
    ): Promise<T> {
      if (
        ![
          "/api/projects",
          "/api/overview",
          "/api/held",
          "/api/memories",
          "/api/tools",
          "/api/timeline",
          "/api/memories/get",
        ].includes(path)
      )
        return bridge.api<T>(path, body, signal);
      const key = path + JSON.stringify(body ?? {});
      if (!cache.has(key))
        cache.set(
          key,
          bridge.api(path, body).catch((e) => {
            cache.delete(key);
            throw e;
          }),
        );
      return cache.get(key) as Promise<T>;
    };
  }, [bridge, version, sequence]);
  useEffect(() => {
    let alive = true;
    void bridge
      .api<Settings>("/api/ask/settings")
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch(() => {
        if (alive) setConfig(true);
      });
    return () => {
      alive = false;
      request.current?.abort();
    };
  }, [bridge]);
  useEffect(() => {
    let alive = true;
    void api<{ items: Project[] }>("/api/projects")
      .then((data) => {
        if (alive)
          setProjects(
            data.items.filter((p) => p.project !== "global" || p.lastWrite),
          );
      })
      .catch(() => {
        if (alive) setProjects([]);
      });
    return () => {
      alive = false;
    };
  }, [api]);

  function reset() {
    request.current?.abort();
    request.current = null;
    setSequence((n) => n + 1);
    setDestination(null);
    setMatches(null);
    setPending(null);
    setResponse(null);
    setFreeQuestion("");
    setConfig(false);
    area.current?.scrollTo(0, 0);
  }
  function home(remember = true) {
    if (remember && bridge.screen !== "settings" && destination)
      history.pushState?.(
        null,
        "",
        bridge.screen === "projects" ? "#projects" : "#home",
      );
    reset();
    setStatus("home");
    setQuestion("");
    input.current?.focus();
  }
  function stop() {
    request.current?.abort();
    request.current = null;
    setStatus("stopped");
    input.current?.focus();
  }
  function open(name: string, props: Props, remember = true) {
    // A project always opens on the Projects page, so the sidebar shows where you are.
    if (
      name === "ProjectOverview" &&
      bridge.screen !== "projects" &&
      bridge.openProject &&
      typeof props.project === "string"
    )
      return bridge.openProject(props.project);
    // A card opened on Home gets its own history entry, so Back returns to Home.
    if (remember)
      history.pushState?.(
        { ask: { name, props } },
        "",
        bridge.screen === "projects" ? "#projects" : "#home",
      );
    reset();
    setQuestion("");
    setDestination({
      name,
      props,
      title: typeof props.project === "string" ? props.project : "Your memory",
    });
    setStatus("done");
  }
  useEffect(() => {
    if (bridge.initial) open(bridge.initial.name, bridge.initial.props, false);
    // Only on mount: the page passes a card to open once.
  }, []);
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      if (
        location.hash !== (bridge.screen === "projects" ? "#projects" : "#home")
      )
        return;
      const card = (event.state as { ask?: { name: string; props: Props } })
        ?.ask;
      if (card) open(card.name, card.props, false);
      else home(false);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  });
  // The project written to most recently, not the shared global scope.
  const recentProject = projects
    ?.filter((p) => p.project !== "global" && p.lastWrite)
    .sort((a, b) =>
      (b.lastWrite ?? "").localeCompare(a.lastWrite ?? ""),
    )[0]?.project;
  async function ask(q: string, local = false, confirmed = false) {
    if (config) return;
    const text = q.trim();
    if (!text || text.length > 500) return;
    reset();
    setQuestion(text);
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const names = projects?.map((p) => p.project) ?? [];
    let fallback = intent(text, names, recentProject);
    // "Where did I leave off?" means the handoff Home shows, whichever project it is in.
    if (fallback?.name === "HandoffCard" && !detectProject(text, names)) {
      const latest = await bridge
        .api<HandoffResponse>("/api/handoff/latest")
        .catch(() => null);
      if (signal.aborted) return;
      if (latest?.handoff) {
        const { project, git_branch: branch } = latest.handoff;
        fallback = {
          ...fallback,
          title: "Continue " + project,
          props: { project, ...(branch ? { branch } : {}) },
        };
      }
    }
    // Shortcuts, and typed questions whose screen is unambiguous, never need a model.
    if (local && fallback) {
      setStatus("done");
      setDestination(fallback);
      return;
    }
    // Keep the submitted text separate from the editable search field.
    if (!local && !bridge.screen && isFreeQuestion(text, fallback))
      setFreeQuestion(text);
    const mode =
      !settings || answersLocally(fallback)
        ? "local"
        : settings.provider !== "ollama" && !confirmed && !trusted
          ? "confirm"
          : "stream";
    const lookup = startQuestion(
      bridge,
      text,
      settings?.revision ?? "local",
      signal,
      setMatches,
      mode,
    );
    if (mode === "local" || !settings) {
      setStatus(answersLocally(fallback) ? "done" : "offline");
      setDestination(fallback);
      return;
    }
    setStatus("loading");
    if (mode === "confirm") {
      const sent = await lookup.preview;
      if (signal.aborted) return;
      if (sent === null) {
        setStatus("error");
      } else {
        setPending({ q: text, text: sent });
        setStatus("confirm");
      }
      return;
    }
    let source = "";
    const started = performance.now();
    let painted = false;
    try {
      const result = await lookup.result;
      if (!result?.body) throw new Error();
      const reader = result.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        source += value;
        if (source.length > 12000) {
          await reader.cancel();
          if (signal.aborted) return;
          setResponse(null);
          setStatus("invalid");
          return;
        }
        if (!/[)\n]/u.test(value)) continue;
        const part = parseScreen(source, true);
        if (!part) continue;
        setResponse(part);
        if (!painted) {
          painted = true;
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (!signal.aborted)
                performance.measure("memoir.ask.firstPaint", {
                  start: started,
                });
            }),
          );
        }
      }
      if (signal.aborted) return;
      const parsed = parseScreen(source);
      setResponse(parsed);
      setStatus(parsed ? "done" : "invalid");
    } catch (error) {
      if (signal.aborted) return;
      setResponse(null);
      setDestination(fallback);
      if ((error as { code?: string }).code === "SETTINGS_CHANGED") {
        setStatus("changed");
        setSettings(null);
        void bridge
          .api<Settings>("/api/ask/settings")
          .then(setSettings)
          .catch(() => openSettings());
      } else setStatus(settings.provider === "ollama" ? "offline" : "error");
    }
  }
  const renderCard = (name: string, props: Props) => {
    if (name === "Summary")
      return <p className="ask-summary">{String(props.text)}</p>;
    if (name === "FollowUps")
      return config ? null : (
        <Chips items={props.questions as string[]} run={(q) => void ask(q)} />
      );
    if (!Object.hasOwn(Cards, name)) return <Missing />;
    return createElement(
      Cards[name as keyof typeof Cards] as ComponentType<Props>,
      props,
    );
  };
  const loading = status === "loading";
  const atHome = status === "home";
  const suggestions = projects?.length
    ? [
        choices[0],
        choices[1],
        "Decisions in " + projects[0].project,
        choices[2],
      ]
    : choices;
  const onProjects = bridge.screen === "projects";
  const showHome = atHome && !onProjects;
  // Wait for the final screen so a slow or streaming command cannot briefly
  // show suggestions. Neither preview nor provider waits for related search.
  const { reportMatches, exclude } = useWordMatches(
    freeQuestion &&
      matches &&
      !destination &&
      (!detectProject(freeQuestion, projects?.map((p) => p.project) ?? []) ||
        matches.projects.length > 0) &&
      (status === "done" ||
        status === "offline" ||
        status === "error" ||
        status === "invalid")
      ? searchListCount(response?.root, matches.projects)
      : 0,
  );
  if (bridge.screen === "settings")
    return (
      <Context.Provider
        value={{ ...bridge, api, version, open, follow: ask, renderCard }}
      >
        <SettingsPanel
          key={settings ? "loaded" : "empty"}
          current={settings}
          save={setSettings}
        />
        <RelatedSettings />
      </Context.Provider>
    );
  return (
    <Context.Provider
      value={{
        ...bridge,
        api,
        version,
        open,
        follow: ask,
        renderCard,
        reportMatches,
      }}
    >
      <div
        className={showHome ? "ask-workspace ask-home" : "ask-workspace"}
        ref={area}
        onKeyDown={(event) => {
          if (event.key === "Escape" && config) {
            event.preventDefault();
            setConfig(false);
            input.current?.focus();
            return;
          }
          if (
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLTextAreaElement ||
            event.target instanceof HTMLSelectElement
          )
            return;
          if (event.key === "/") {
            event.preventDefault();
            input.current?.focus();
          }
          if (event.key === "j" || event.key === "k") {
            const buttons = [
              ...event.currentTarget.querySelectorAll<HTMLElement>(
                ".ask-home-section button:enabled,.ask-home-section summary,.ask-results button:enabled,.ask-results summary",
              ),
            ].filter((b) => b.getClientRects().length);
            const i = buttons.indexOf(document.activeElement as HTMLElement);
            buttons[
              Math.min(
                buttons.length - 1,
                Math.max(0, i + (event.key === "j" ? 1 : -1)),
              )
            ]?.focus();
          }
        }}
      >
        <div className="ask-intro">
          <header className="ask-heading">
            {atHome ? (
              <h1>{onProjects ? "Projects" : "Home"}</h1>
            ) : (
              <button type="button" className="ask-link" onClick={() => home()}>
                {onProjects ? "← Back to projects" : "← Back to home"}
              </button>
            )}
            {bridge.demo && <span className="ask-demo">Fictional demo</span>}
          </header>
          {config && (
            <SettingsPanel
              current={settings}
              save={(s) => {
                setSettings(s);
                home();
              }}
              close={() => setConfig(false)}
            />
          )}
          {showHome && (
            <Boundary>
              <LatestHandoff
                empty={(refresh) => (
                  <FirstHandoffGuide
                    api={api}
                    refresh={refresh}
                    openProject={(project) =>
                      open("ProjectOverview", { project })
                    }
                  />
                )}
              />
              <section className="ask-home-section">
                <h2>Needs your attention</h2>
                <Cards.ReviewQueue />
              </section>
            </Boundary>
          )}
          {!onProjects && (
            <form
              className="ask-search"
              aria-busy={loading}
              onSubmit={(e) => {
                e.preventDefault();
                if (!loading) void ask(question);
              }}
            >
              <input
                ref={input}
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                autoComplete="off"
                maxLength={500}
                aria-label="Ask your memory"
                placeholder="Where did I leave off?"
                readOnly={loading}
              />
              {loading ? (
                <button
                  key="stop"
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    stop();
                  }}
                >
                  Stop
                </button>
              ) : (
                <button
                  key="ask"
                  type="submit"
                  disabled={!question.trim() || config}
                >
                  Ask <span aria-hidden="true">↗</span>
                </button>
              )}
            </form>
          )}
          {!onProjects && settings && !config && <Disclosure {...settings} />}
          {!onProjects && atHome && !config && (
            <Chips items={suggestions} run={(q) => void ask(q, true)} />
          )}
        </div>
        <div className="ask-results" key={sequence}>
          <Boundary>
            {atHome && onProjects && (
              <div className="ask-projects-page">
                <Cards.Projects />
              </div>
            )}
            {showHome && (
              <>
                <section className="ask-home-section">
                  <h2>This week</h2>
                  <Cards.ChangesSince since={weekAgo} compact />
                </section>
                <section className="ask-home-section">
                  <h2>Your projects</h2>
                  <Cards.Projects />
                </section>
              </>
            )}
            {loading && (
              <div className="ask-progress" role="status" hidden={!!response}>
                Looking through your memory…
              </div>
            )}
            {response && (
              <Renderer
                response={response.text}
                library={library}
                isStreaming={loading}
              />
            )}
            {status === "confirm" && pending && settings && (
              <section
                className="ask-confirm"
                aria-label="Review before sending"
              >
                <h2>
                  Send this to{" "}
                  <bdi>
                    {settings.provider === "custom"
                      ? settings.baseUrl
                      : names[settings.provider]}
                  </bdi>
                  ?
                </h2>
                <p>
                  This is everything about your question and your notes that
                  leaves this computer, plus Memoir&apos;s fixed instructions
                  for drawing the answer.
                </p>
                <pre>{pending.text}</pre>
                <label>
                  <input
                    type="checkbox"
                    checked={trusted}
                    onChange={(e) => setTrusted(e.target.checked)}
                  />{" "}
                  Don&apos;t ask again until I close Memoir
                </label>
                <div className="ask-confirm-actions">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void ask(pending.q, false, true)}
                  >
                    Send
                  </button>
                  <button type="button" className="btn" onClick={() => home()}>
                    Cancel
                  </button>
                </div>
              </section>
            )}
            {status === "stopped" && (
              <p role="status" className="ask-stopped">
                Stopped. You can edit your question and try again.
              </p>
            )}
            {(status === "error" || status === "changed") && (
              <div role="alert" className="ask-connect ask-provider-alert">
                <div>
                  <h2>
                    {status === "changed"
                      ? "Provider changed"
                      : "Could not reach your provider"}
                  </h2>
                  <p>
                    {destination || matches
                      ? "Showing a local result."
                      : "Check your settings before asking again."}
                  </p>
                </div>
                <button className="btn" onClick={openSettings}>
                  Open settings
                </button>
              </div>
            )}
            {destination && (
              <section className="ask-screen">
                {/* The project card already shows its name as its title. */}
                {destination.name !== "ProjectOverview" && (
                  <h1>{destination.title}</h1>
                )}
                {renderCard(destination.name, destination.props)}
              </section>
            )}
            {matches && (
              <MatchingNotes
                {...matches}
                supplemental={loading || !!response || !!destination}
              />
            )}
            {exclude && (
              <RelatedNotes
                key={JSON.stringify([version, freeQuestion, exclude])}
                question={freeQuestion}
                exclude={exclude}
              />
            )}
            {status === "invalid" && <Missing />}
            {status === "offline" && (
              <Connect
                compact={destination !== null || matches !== null}
                model={settings?.model}
                retry={() => void ask(question)}
                settings={() => {
                  openSettings();
                  area.current?.scrollTo(0, 0);
                }}
              />
            )}
          </Boundary>
        </div>
      </div>
    </Context.Provider>
  );
}

Object.assign(globalThis, {
  MemoirAsk: {
    mount(element: HTMLElement, bridge: Bridge) {
      const root = createRoot(element);
      let version = 0;
      const render = () =>
        root.render(<App bridge={bridge} version={++version} />);
      render();
      return { refresh: render, unmount: () => root.unmount() };
    },
  },
});
