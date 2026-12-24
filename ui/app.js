// memoir ui. Everything that comes from the store is attacker text: bodies,
// projects, writers, tags, ids and paths. It is drawn with createElement and textContent
// only. No HTML parsing, no markdown, no links made from memory text.
"use strict";

(() => {
  const SESSION_KEY = "memoir-session";
  const NARROW = "(max-width: 720px)";
  let session = null;
  let busy = false;
  let closed = false;

  // ---------- DOM helpers ----------

  /** createElement with text, classes, attributes and listeners. Children may be strings. */
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child !== null && child !== undefined && child !== false)
        node.append(child);
    }
    return node;
  }

  /** replaceChildren, skipping null and false the way h() does (a bare null would print "null"). */
  function fill(node, ...children) {
    node.replaceChildren(
      ...children
        .flat(Infinity)
        .filter((c) => c !== null && c !== undefined && c !== false),
    );
  }

  /** Text from the server split into plain runs and hidden code points drawn as chips. */
  function segments(parts) {
    return parts.map((part) =>
      part.hidden
        ? h("span", { class: "chip", title: "Hidden character" }, part.text)
        : part.text,
    );
  }

  // Line icons from Lucide (ISC license, ui/LICENSE-lucide.txt), copied as shapes so
  // nothing loads at runtime. Drawn in currentColor; always decorative.
  const ICONS = {
    pencil: [
      [
        "path",
        {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        },
      ],
      ["path", { d: "m15 5 4 4" }],
    ],
    pin: [
      ["path", { d: "M12 17v5" }],
      [
        "path",
        {
          d: "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
        },
      ],
    ],
    copy: [
      ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }],
      [
        "path",
        { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" },
      ],
    ],
    plus: [
      ["path", { d: "M5 12h14" }],
      ["path", { d: "M12 5v14" }],
    ],
    history: [
      ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }],
      ["path", { d: "M3 3v5h5" }],
      ["path", { d: "M12 7v5l4 2" }],
    ],
    window: [
      ["rect", { x: "2", y: "4", width: "20", height: "16", rx: "2" }],
      ["path", { d: "M14 4v4" }],
      ["path", { d: "M18 4v4" }],
      ["path", { d: "M2 8h20" }],
    ],
    terminal: [
      ["path", { d: "m7 11 2-2-2-2" }],
      ["path", { d: "M11 13h4" }],
      ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }],
    ],
    pointer: [
      [
        "path",
        {
          d: "M13.97 15.76a3 3 0 0 1 1.8-1.8l5.71-2.08a1 1 0 0 0-.1-1.8l-17-7a1 1 0 0 0-1.3 1.3l7 17a1 1 0 0 0 1.86-.04z",
        },
      ],
    ],
    code: [
      ["path", { d: "m18 16 4-4-4-4" }],
      ["path", { d: "m6 8-4 4 4 4" }],
      ["path", { d: "m14.5 4-5 16" }],
    ],
    user: [
      ["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" }],
      ["circle", { cx: "12", cy: "7", r: "4" }],
    ],
    download: [
      ["path", { d: "M12 15V3" }],
      ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
      ["path", { d: "m7 10 5 5 5-5" }],
    ],
    plug: [
      ["path", { d: "M12 22v-5" }],
      ["path", { d: "M15 8V2" }],
      [
        "path",
        {
          d: "M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z",
        },
      ],
      ["path", { d: "M9 8V2" }],
    ],
    house: [
      ["path", { d: "M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" }],
      [
        "path",
        {
          d: "M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
        },
      ],
    ],
    sliders: [
      ["path", { d: "M3 7h5m4 0h9M3 17h10m4 0h4" }],
      ["circle", { cx: "10", cy: "7", r: "2.5" }],
      ["circle", { cx: "15", cy: "17", r: "2.5" }],
    ],
    inbox: [
      ["polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }],
      [
        "path",
        {
          d: "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11",
        },
      ],
    ],
    library: [
      ["path", { d: "m16 6 4 14" }],
      ["path", { d: "M12 6v14" }],
      ["path", { d: "M8 8v12" }],
      ["path", { d: "M4 4v16" }],
    ],
    check: [["path", { d: "M20 6 9 17l-5-5" }]],
    x: [
      ["path", { d: "M18 6 6 18" }],
      ["path", { d: "m6 6 12 12" }],
    ],
    trash: [
      ["path", { d: "M10 11v6" }],
      ["path", { d: "M14 11v6" }],
      ["path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" }],
      ["path", { d: "M3 6h18" }],
      ["path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" }],
    ],
    "file-cog": [
      [
        "path",
        {
          d: "M15 8a1 1 0 0 1-1-1V2a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8z",
        },
      ],
      ["path", { d: "M20 8v12a2 2 0 0 1-2 2h-4.182" }],
      ["path", { d: "m3.305 19.53.923-.382" }],
      ["path", { d: "M4 10.592V4a2 2 0 0 1 2-2h8" }],
      ["path", { d: "m4.228 16.852-.924-.383" }],
      ["path", { d: "m5.852 15.228-.383-.923" }],
      ["path", { d: "m5.852 20.772-.383.924" }],
      ["path", { d: "m8.148 15.228.383-.923" }],
      ["path", { d: "m8.53 21.696-.382-.924" }],
      ["path", { d: "m9.773 16.852.922-.383" }],
      ["path", { d: "m9.773 19.148.922.383" }],
      ["circle", { cx: "7", cy: "18", r: "3" }],
    ],
    eye: [
      ["path", { d: "M3 7V5a2 2 0 0 1 2-2h2" }],
      ["path", { d: "M17 3h2a2 2 0 0 1 2 2v2" }],
      ["path", { d: "M21 17v2a2 2 0 0 1-2 2h-2" }],
      ["path", { d: "M7 21H5a2 2 0 0 1-2-2v-2" }],
      ["circle", { cx: "12", cy: "12", r: "1" }],
      [
        "path",
        {
          d: "M18.944 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.888 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.888 0",
        },
      ],
    ],
    folder: [
      [
        "path",
        {
          d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
        },
      ],
    ],
    database: [
      ["ellipse", { cx: "12", cy: "5", rx: "9", ry: "3" }],
      ["path", { d: "M3 5v14a9 3 0 0 0 18 0V5" }],
      ["path", { d: "M3 12a9 3 0 0 0 18 0" }],
    ],
    git: [
      ["circle", { cx: "12", cy: "12", r: "3" }],
      ["line", { x1: "3", x2: "9", y1: "12", y2: "12" }],
      ["line", { x1: "15", x2: "21", y1: "12", y2: "12" }],
    ],
    alert: [
      [
        "path",
        {
          d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        },
      ],
      ["path", { d: "M12 8v4" }],
      ["path", { d: "M12 16h.01" }],
    ],
    flag: [
      [
        "path",
        {
          d: "M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528",
        },
      ],
    ],
    search: [
      ["path", { d: "m21 21-4.34-4.34" }],
      ["circle", { cx: "11", cy: "11", r: "8" }],
    ],
    minus: [["path", { d: "M5 12h14" }]],
    warn: [
      [
        "path",
        {
          d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
        },
      ],
      ["path", { d: "M12 9v4" }],
      ["path", { d: "M12 17h.01" }],
    ],
  };

  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const attrs = {
      class: "icon",
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      focusable: "false",
    };
    for (const [key, value] of Object.entries(attrs))
      svg.setAttribute(key, value);
    for (const [tag, shape] of ICONS[name] ?? []) {
      const node = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(shape))
        node.setAttribute(key, value);
      svg.append(node);
    }
    return svg;
  }

  const STATUS_ICONS = {
    on: "check",
    off: "minus",
    warn: "warn",
    held: "alert",
    flag: "flag",
    done: "check",
  };

  function status(kind, word) {
    return h(
      "span",
      { class: `status st-${kind}` },
      STATUS_ICONS[kind] ? icon(STATUS_ICONS[kind]) : null,
      word,
    );
  }

  function count(n, one, many) {
    return `${n.toLocaleString()} ${n === 1 ? one : many}`;
  }

  // "Today, 10:29 AM", "Yesterday, 10:29 PM" or "Dec 13, 10:29 PM"; the full date on hover.
  function when(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return h(
      "time",
      {
        datetime: iso,
        title: date.toLocaleString(undefined, {
          dateStyle: "full",
          timeStyle: "short",
        }),
      },
      shortWhen(date),
    );
  }

  function shortWhen(date) {
    const time = date.toLocaleTimeString(undefined, { timeStyle: "short" });
    const day = (d) => d.toLocaleDateString("en-CA");
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (day(date) === day(now)) return `Today, ${time}`;
    if (day(date) === day(yesterday)) return `Yesterday, ${time}`;
    return `${date.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    })}, ${time}`;
  }

  function localTime(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : date.toLocaleTimeString(undefined, { timeStyle: "short" });
  }

  function localDay(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso.slice(0, 10)
      : date.toLocaleDateString(undefined, { dateStyle: "medium" });
  }

  function isNarrow() {
    return typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW).matches
      : false;
  }

  // ---------- server ----------

  class ApiError extends Error {
    constructor(code, detail) {
      super(code);
      this.code = code;
      this.detail = detail;
    }
  }

  async function call(path, body, signal) {
    const passive = path === "/api/update/version";
    let response;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(session ? { "X-Memoir-Session": session } : {}),
        },
        body: JSON.stringify(body ?? {}),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal,
      });
    } catch {
      if (signal?.aborted) throw new ApiError("CANCELLED");
      if (path === "/api/ask") throw new ApiError("PROVIDER_UNAVAILABLE");
      if (!passive) stop("Memoir has stopped, so this page can't reach it.");
      throw new ApiError("OFFLINE");
    }
    if (path === "/api/ask" && response.ok) return response;
    const data = await response.json().catch(() => null);
    if (response.ok) return data;
    const code = data?.error?.code ?? `HTTP_${response.status}`;
    if (response.status === 401 && !passive)
      stop("This page's session has ended.");
    throw new ApiError(code, data?.error?.message);
  }

  const ERRORS = {
    REFUSED: "Check the length and remove any secrets before saving.",
    TOO_LARGE: "That text is far too long. A note holds 8,000 characters.",
    TOO_LONG: "Shorten the note before pinning it.",
    CHANGED: "The note changed. Open it again.",
    BODY_CHANGED:
      "This note changed since you opened it, so nothing was done. Look at it again.",
    NOT_FOUND: "That note is no longer there. The list was refreshed.",
    ALREADY_EXISTS:
      "A note with this id is already in that project, so nothing was done.",
    GIT_UNAVAILABLE:
      "Git is not available, so the note could not be restored later. Nothing was removed.",
    NOT_IN_HISTORY:
      "This note is not in git history yet, so git could not restore it. Nothing was removed.",
    GIT_FAILED: "The commit failed, so nothing changed.",
    HISTORY_UNCERTAIN:
      "Check Git history before trying again. The change may already be saved.",
    LOCK_TIMEOUT:
      "Another app is saving, or one closed during a save. Wait a minute and try again.",
    INVALID_RECORD:
      "This file is not a valid note. Fix or remove it in a text editor.",
  };

  function errorText(error) {
    const code = error instanceof ApiError ? error.code : "INTERNAL";
    // The server names the reason (too long, or a key) without quoting the text.
    if (code === "REFUSED" && error.detail) return error.detail;
    return ERRORS[code] ?? `Memoir could not do that (${code}).`;
  }

  // ---------- page frame ----------

  const live = h("div", {
    class: "visually-hidden",
    role: "status",
    "aria-live": "polite",
  });
  const notice = h("div", { class: "notice", hidden: true });
  const badge = h("span", { class: "badge", hidden: true });
  const tab = (name, iconName, label, ...extra) =>
    h(
      "button",
      {
        type: "button",
        class: "tab",
        onclick: () => {
          backTo = null;
          void show(name);
        },
      },
      icon(iconName),
      label,
      ...extra,
    );
  // Five tabs (D-119); Settings sits apart at the bottom of the sidebar.
  const tabs = {
    ask: tab("ask", "house", "Home"),
    review: tab("review", "inbox", "Review", badge),
    memories: tab("memories", "library", "Notes"),
    projects: tab("projects", "folder", "Projects"),
    tools: tab("tools", "plug", "Apps"),
  };
  const settingsTab = tab("settings", "sliders", "Settings");
  // Each page has its own address, so reload and Back keep your place.
  const HASH_FOR = {
    ask: "#home",
    review: "#review",
    memories: "#notes",
    timeline: "#notes-by-date",
    projects: "#projects",
    tools: "#apps",
    quality: "#quality",
    settings: "#settings",
  };
  const viewForHash = (hash) =>
    Object.keys(HASH_FOR).find((key) => HASH_FOR[key] === hash) ?? null;
  // Where a note was opened from, for its "Back to …" link.
  let backTo = null;
  // A project to open when the Projects tab mounts.
  let pendingProject = null;
  const PAGE_NAMES = {
    review: "Review",
    projects: "Projects",
    quality: "Quality",
    timeline: "Notes",
  };

  async function openNoteFrom(id) {
    const from = view;
    await show("memories");
    backTo = PAGE_NAMES[from] ? from : null;
    await openMemory({ id });
  }

  globalThis.addEventListener?.("popstate", (event) => {
    // Home handles its own cards; only a change of page reaches here.
    if (event.state?.ask && view === "ask") return;
    const next = viewForHash(location.hash);
    if (next && next !== view) void show(next, false);
  });

  // Pages without a tab of their own light up the tab they belong to.
  const TAB_FOR = {
    timeline: "memories",
    quality: "review",
    settings: "settings",
  };
  const facts = h("p", { class: "facts" });
  // D-122: show an available release or a pending reopen in the sidebar.
  const updateLine = h("button", {
    type: "button",
    class: "update-line",
    hidden: true,
    onclick: () => void show("settings"),
  });
  let updateInfo = null;
  let installedUpdate = null;
  let updateBusy = false;
  let versionTimer;
  let versionPending = false;
  let pageActive = true;

  async function refreshUpdate() {
    try {
      applyUpdateInfo(await call("/api/update"));
    } catch (error) {
      updateFeedback.textContent = errorText(error);
    }
  }

  function scheduleVersionCheck() {
    clearTimeout(versionTimer);
    if (
      closed ||
      !pageActive ||
      document.visibilityState !== "visible" ||
      !lastOverview ||
      lastOverview.demo ||
      versionPending
    )
      return;
    versionTimer = setTimeout(async () => {
      versionPending = true;
      const previous = installedUpdate;
      let status;
      try {
        status = await call("/api/update/version");
      } catch {
        // A transient failure should not disable checks for the rest of the session.
        status = null;
      } finally {
        versionPending = false;
      }
      if (
        status &&
        !closed &&
        pageActive &&
        !updateBusy &&
        installedUpdate === previous
      )
        noteInstalledVersion(status.installedVersion);
      scheduleVersionCheck();
    }, 10_000);
  }
  globalThis.addEventListener?.("pagehide", () => {
    pageActive = false;
    clearTimeout(versionTimer);
  });
  globalThis.addEventListener?.("pageshow", () => {
    pageActive = true;
    scheduleVersionCheck();
  });
  document.addEventListener?.("visibilitychange", scheduleVersionCheck);
  const main = h("main", { class: "main", tabindex: "-1" });
  const dialog = buildDialog();
  let view = null;
  let island = null;

  function announce(text) {
    live.textContent = "";
    setTimeout(() => {
      live.textContent = text;
    }, 50);
  }

  function say(text, kind) {
    notice.className = `notice notice-${kind}`;
    fill(
      notice,
      h("span", { class: `status st-${kind === "error" ? "warn" : "done"}` }),
      h("span", null, text),
    );
    notice.hidden = false;
    if (notice.parentNode !== main) main.prepend(notice);
    announce(text);
  }

  function clearNotice() {
    notice.hidden = true;
    fill(notice);
  }

  function stop(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(versionTimer);
    island?.unmount();
    island = null;
    dialog.close();
    for (const tab of [...Object.values(tabs), settingsTab])
      tab.disabled = true;
    fill(
      main,
      h(
        "section",
        { class: "empty" },
        h("h1", null, "This page is closed"),
        h("p", null, reason),
        h(
          "p",
          null,
          "Run ",
          h("code", null, "memoir ui"),
          " again to open a new page.",
        ),
      ),
    );
    announce(reason);
  }

  const INDEX_WORDS = {
    ready: ["on", "Ready"],
    missing: ["warn", "Missing"],
    "needs rebuild": ["warn", "Needs rebuild"],
  };
  const GIT_WORDS = {
    on: ["on", "On"],
    "no repository yet": ["warn", "No repository yet"],
    "git not found": ["warn", "Not found"],
  };

  let lastOverview = null;

  async function refreshOverview(refreshBadge = true) {
    const o = await call("/api/overview");
    lastOverview = o;
    const [indexKind, indexWord] = INDEX_WORDS[o.index] ?? ["warn", o.index];
    const [gitKind, gitWord] = GIT_WORDS[o.git] ?? ["warn", o.git];
    // One line: where notes live, or the one problem worth knowing about.
    const problem =
      indexKind !== "on"
        ? `Search index: ${indexWord.toLowerCase()}`
        : gitKind !== "on"
          ? `History: git ${gitWord.toLowerCase()}`
          : null;
    facts.title = o.demo ? "Temporary demo store" : o.store;
    fill(
      facts,
      icon(problem ? "flag" : "folder"),
      h(
        "span",
        null,
        problem ?? (o.demo ? "Fictional demo store" : "Saved on this computer"),
      ),
    );
    if (refreshBadge) void refreshWaiting();
    if (updateInfo === null) void refreshUpdate();
    return o;
  }

  async function show(name, remember = true) {
    if (closed) return;
    if (remember && view !== null && HASH_FOR[name] !== location.hash)
      history.pushState?.(null, "", HASH_FOR[name]);
    island?.unmount();
    island = null;
    view = name;
    const current = TAB_FOR[name] ?? name;
    for (const [key, tab] of [
      ...Object.entries(tabs),
      ["settings", settingsTab],
    ]) {
      if (key === current) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    clearNotice();
    try {
      if (name === "ask" || name === "projects") {
        const root = h("div", { class: "ask" });
        fill(main, notice, root);
        const initial = pendingProject;
        pendingProject = null;
        // Home and Projects share the React cards, so a project looks the same everywhere.
        island = globalThis.MemoirAsk.mount(root, {
          api: call,
          demo: lastOverview.demo === true,
          ...(name === "projects" ? { screen: "projects" } : {}),
          ...(initial
            ? {
                initial: {
                  name: "ProjectOverview",
                  props: { project: initial },
                },
              }
            : {}),
          openSettings: () => void show("settings"),
          openApps: () => void show("tools"),
          openReview: () => void show("review"),
          openProject: (project) => {
            pendingProject = project;
            void show("projects");
          },
          stream: (body, signal) => call("/api/ask", body, signal),
          action: (kind, args) =>
            void askAction(kind, args).catch((error) =>
              say(errorText(error), "error"),
            ),
        });
      } else if (name === "review") {
        review.flaggedPages = 1;
        await loadReview();
      } else if (name === "memories") await loadMemories(false);
      else if (name === "timeline") await loadTimeline(false);
      else if (name === "quality") await loadQuality();
      else if (name === "settings") await loadActivity();
      else await loadTools();
    } catch (error) {
      if (!closed) say(errorText(error), "error");
    }
  }

  // ---------- confirmation dialog ----------

  function buildDialog() {
    const title = h("h2", { id: "dialog-title" });
    const text = h("p", { id: "dialog-text" });
    const preview = h("div", { class: "dialog-preview" });
    const problem = h("p", { class: "dialog-problem", role: "alert" });
    const cancel = h("button", { type: "button", class: "btn" }, "Cancel");
    const confirm = h("button", { type: "button", class: "btn primary" });
    const node = h(
      "dialog",
      {
        class: "dialog",
        "aria-labelledby": "dialog-title",
        "aria-describedby": "dialog-text",
      },
      title,
      text,
      preview,
      problem,
      h("div", { class: "dialog-actions" }, cancel, confirm),
    );
    let pending = null;
    let keepOpen = false;
    let returnFocus = null;
    function close() {
      pending = null;
      if (node.open) node.close();
    }
    cancel.addEventListener("click", close);
    confirm.addEventListener("click", () => {
      const run = pending;
      if (!keepOpen) {
        close();
        if (run) void run();
        return;
      }
      // The user typed this text: the dialog closes only once it is saved.
      if (!run || confirm.disabled) return;
      confirm.disabled = cancel.disabled = true;
      problem.textContent = "";
      void run().then((failure) => {
        confirm.disabled = cancel.disabled = false;
        if (failure) problem.textContent = failure;
        else close();
      });
    });
    node.addEventListener("cancel", (event) => {
      if (confirm.disabled) event.preventDefault();
    });
    node.addEventListener("close", () => {
      pending = null;
      returnFocus?.focus?.();
    });
    return {
      node,
      close,
      /** With `keep`, `run` resolves to an error to show here, and nothing typed is lost. */
      ask(heading, message, action, run, content = null, keep = false) {
        if (node.open || busy || closed) return;
        title.textContent = heading;
        text.textContent = message;
        fill(preview, content);
        confirm.textContent = action;
        problem.textContent = "";
        keepOpen = keep;
        pending = run;
        returnFocus = document.activeElement;
        node.showModal();
        // A single key never completes an action: Enter here means Cancel.
        cancel.focus();
      },
    };
  }

  // ---------- shared pieces ----------

  /** Deleting a note that replaced others would bring them back, so the user chooses. */
  function olderChoice(d) {
    if (!d?.older) return null;
    const box = h("input", { type: "checkbox" });
    box.checked = true;
    const node = h(
      "label",
      { class: "check-row" },
      box,
      d.older === 1
        ? "Also delete the older version it replaced. Otherwise that one shows again."
        : `Also delete the ${d.older} older versions it replaced. Otherwise the last one shows again.`,
    );
    return { node, older: () => (box.checked ? { older: true } : {}) };
  }

  // Only these handlers can request a write. Resolve the target afresh and
  // show that exact version in the same modal used by the other tabs.
  async function askAction(kind, args) {
    const labels = {
      approve: "Approve",
      reject: "Reject",
      edit: "Save edit",
      delete: "Delete",
      confirm: "Make it a rule",
      fine: "Mark as fine",
      merge: "Merge",
      add: "Save note",
      instruct: "Save rule",
      pin: "Pin as brief",
    };
    if (!Object.hasOwn(labels, kind) || closed || busy) return;
    const origin = view;
    const route = kind === "confirm" ? "confirm-instruction" : kind;
    const proposed = kind === "add" || kind === "instruct";
    const held = kind === "approve" || kind === "reject";
    const note = proposed
      ? null
      : await call(held ? "/api/held/get" : "/api/memories/get", {
          id: args.id,
        });
    const other =
      kind === "merge"
        ? await call("/api/memories/get", { id: args.otherId })
        : null;
    if (origin !== view || closed) return;
    if (
      (args.bodySha256 && note?.bodySha256 !== args.bodySha256) ||
      (args.otherSha256 && other?.bodySha256 !== args.otherSha256)
    )
      throw new ApiError("CHANGED");
    const project = note?.project ?? args.project;
    const payload = note
      ? { id: note.id, bodySha256: note.bodySha256 }
      : { project };
    if (kind === "fine") {
      if (!note.reviewHash) {
        island?.refresh();
        return say("This warning changed. Check the note again.", "error");
      }
      payload.reviewHash = note.reviewHash;
    }
    const preview = h("div");
    const body = (d) => d.body.map((part) => part.text).join("");
    const editor = proposed || kind === "merge" || kind === "edit";
    const field = h("textarea", {
      "aria-label": "Text to save",
      rows: 6,
    });
    const versions = kind === "delete" ? olderChoice(note) : null;
    if (other) {
      payload.otherId = other.id;
      payload.otherSha256 = other.bodySha256;
    }
    for (const item of [note, other]) {
      if (item)
        preview.append(
          h(
            "div",
            { class: "dialog-source" },
            h("bdi", { title: item.id }, nameOf(item.writer)),
            h("p", null, segments(item.body)),
            ...(item.why ?? []).map((warning) =>
              h("p", { class: "is-flagged" }, warning.sentence),
            ),
          ),
        );
    }
    if (editor) {
      field.value = proposed
        ? (args.text ?? "")
        : other
          ? [body(note), body(other)].join("\n\n")
          : (args.text ?? body(note));
      preview.append(
        h(
          "label",
          null,
          kind === "merge" ? "Replace both notes with" : "Text to save",
          field,
        ),
      );
    }
    if (versions) preview.append(versions.node);
    const info = {
      approve: "This makes the note searchable with a warning.",
      reject: "This removes the held note. Git keeps its history.",
      delete: "This removes the note. Git keeps its history.",
      fine: "Hide this warning here. Apps still see the original safety labels.",
      pin: "This replaces the current project brief.",
      confirm: "This suggested rule becomes a rule for your apps.",
      instruct: "This becomes a rule for your apps.",
      merge: "A new note replaces both originals in search.",
    };
    dialog.ask(
      labels[kind] + " in " + project + "?",
      info[kind] ?? "Check the text before saving.",
      labels[kind],
      async () => {
        if (closed || origin !== view) return;
        if (busy) return "Memoir is still finishing something. Try again.";
        if (editor) payload.text = field.value.trim();
        if (editor && !payload.text) return "Enter some text to save.";
        if (versions) Object.assign(payload, versions.older());
        busy = true;
        let saved = false;
        try {
          const result = await call("/api/" + route, payload);
          saved = true;
          await refreshOverview(false).catch(() => {});
          if (view === "ask" || view === "projects") island?.refresh();
          if (view === "review") await loadReview();
          else void refreshWaiting();
          if (view === "memories") {
            memories.detail = null;
            memories.selectedId = null;
            await loadMemories(false);
          }
          say(
            result.indexStale
              ? "Saved. Rebuild the index in Notes."
              : (OUTCOMES[result.outcome] ?? "Done."),
            "done",
          );
        } catch (error) {
          if (closed) return;
          // Once saved, a failed refresh is not a reason to keep the text open.
          if (editor && !saved) return errorText(error);
          say(errorText(error), "error");
        } finally {
          busy = false;
        }
      },
      preview,
      editor,
    );
  }

  /**
   * A list with one focus stop: j, k and the arrows move, Enter or a click opens, and
   * `keys` (a, r, d) open a dialog for the focused row. None of them acts by itself.
   */
  function list(label, items, selectedId, row, open, keys, preview) {
    const ul = h("ul", { class: "list", "aria-label": label });
    const start = Math.max(
      0,
      items.findIndex((item) => item.id === selectedId),
    );
    const buttons = items.map((item, i) => {
      const button = h(
        "button",
        {
          type: "button",
          class: "row",
          tabindex: i === start ? "0" : "-1",
          "aria-current": item.id === selectedId ? "true" : undefined,
          onclick: () => void open(item),
        },
        row(item),
      );
      ul.append(h("li", null, button));
      return button;
    });
    ul.addEventListener("keydown", (event) => {
      const i = buttons.indexOf(document.activeElement);
      if (i < 0 || event.ctrlKey || event.metaKey || event.altKey) return;
      let next = null;
      if (event.key === "j" || event.key === "ArrowDown")
        next = Math.min(i + 1, buttons.length - 1);
      else if (event.key === "k" || event.key === "ArrowUp")
        next = Math.max(i - 1, 0);
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else if (keys && keys[event.key] && !event.repeat) {
        event.preventDefault();
        void keys[event.key](items[i]);
        return;
      }
      if (next === null) return;
      event.preventDefault();
      buttons[i].tabIndex = -1;
      buttons[next].tabIndex = 0;
      buttons[next].focus();
      // Stepping shows the note beside the list without moving focus out of it.
      if (preview && next !== i) {
        buttons[i].removeAttribute("aria-current");
        buttons[next].setAttribute("aria-current", "true");
        void preview(items[next]);
      }
    });
    return ul;
  }

  function firstLine(parts) {
    return parts.length === 0
      ? h("span", { class: "row-line muted" }, "(empty note)")
      : h("bdi", { class: "row-line" }, segments(parts));
  }

  // A plain icon for the kind of app each tool is (no brand logos); others get a plug.
  const WRITER_ICONS = {
    "claude-desktop": "window",
    "claude-code": "terminal",
    cursor: "pointer",
    codex: "code",
    user: "user",
    "import-claude": "download",
    "import-chatgpt": "download",
  };

  // Each connected app shows its own logo and current name; the writer id stays as stored.
  const APPS = {
    "claude-desktop": ["Claude Desktop", "claude"],
    "claude-code": ["Claude Code", "claude"],
    cursor: ["Grok Build", "grok-build"],
    codex: ["Codex", "chatgpt"],
    antigravity: ["Antigravity", "antigravity"],
  };

  // Writers that are not apps get a plain name too; ids never show as names.
  const OTHER_NAMES = {
    user: "You",
    "import-claude": "Claude import",
    "import-chatgpt": "ChatGPT import",
    external: "Outside Memoir",
  };
  const nameOf = (writer) => APPS[writer]?.[0] ?? OTHER_NAMES[writer] ?? writer;

  // Black logos; dark mode inverts them so they stay visible.
  const MONO_LOGOS = new Set(["grok-build", "chatgpt"]);

  function appMark(writer) {
    const app = APPS[writer];
    return app
      ? h("img", {
          class: MONO_LOGOS.has(app[1]) ? "app-logo mono" : "app-logo",
          src: `/apps/${app[1]}.png`,
          alt: "",
        })
      : icon(WRITER_ICONS[writer] ?? "plug");
  }

  function who(writer) {
    return h(
      "span",
      { class: writer === "user" ? "who who-user" : "who", title: writer },
      appMark(writer),
      h("bdi", null, nameOf(writer)),
    );
  }

  /** The facts column beside the note: who, where, when, how big, which file. */
  function provenance(d, held) {
    const row = (term, ...value) =>
      h("div", null, h("dt", null, term), h("dd", null, value));
    return h(
      "aside",
      { class: "side", "aria-label": "Details" },
      h(
        "dl",
        null,
        row("Saved by", who(d.writer)),
        row(held ? "Would go to" : "Project", h("bdi", null, d.project)),
        row("Created", when(d.created)),
        row(
          "Size",
          `${count(d.lines, "line", "lines")}, ${count(d.bytes, "byte", "bytes")}`,
        ),
        d.tags.length > 0
          ? row(
              "Tags",
              d.tags.map((tag) => h("bdi", { class: "tag" }, tag)),
            )
          : null,
        row("Id", h("span", { class: "id" }, d.id)),
        row("File", h("bdi", { class: "path" }, d.path)),
      ),
    );
  }

  function plain(sentence) {
    return sentence.replace(/^It (\w)/u, (_, c) => c.toUpperCase());
  }

  /** The framed note text. Memoir's own words stay outside the frame. */
  function bodyBlock(d, held) {
    let model = false;
    const caption = h("p", { class: "caption" });
    const box = h("pre", {
      class: "body",
      tabindex: "0",
    });
    const toggle = h(
      "button",
      {
        type: "button",
        class: "btn small",
        "aria-pressed": "false",
        onclick: () => {
          model = !model;
          draw();
        },
      },
      icon("eye"),
      "As a model sees it",
    );
    function draw() {
      toggle.setAttribute("aria-pressed", String(model));
      if (!model) {
        caption.textContent = "";
        box.setAttribute("aria-label", "Note text");
        fill(box, ...segments(d.body));
        box.hidden = false;
      } else if (d.model === null) {
        caption.textContent =
          "Not in the index, so no app can recall it. Rebuild the index from Notes.";
        box.hidden = true;
      } else {
        caption.textContent = held
          ? "Held notes are never recalled. If approved, a search returns:"
          : "A search returns:";
        box.setAttribute("aria-label", "Recalled form");
        fill(box, d.model);
        box.hidden = false;
      }
    }
    draw();
    return h(
      "section",
      { class: "body-section", "aria-label": "Note" },
      h("div", { class: "body-meta" }, h("h3", null, "Note"), toggle),
      caption,
      box,
    );
  }

  function emptyState(heading, ...lines) {
    return h(
      "section",
      { class: "empty" },
      h("h2", null, heading),
      lines.map((line) => h("p", null, line)),
    );
  }

  /** The detail pane on screen now, so stepping can swap its content in place. */
  let detailPaneNode = null;

  function split(listPane, detailPane, detailOpen = false) {
    detailPaneNode = h(
      "section",
      { class: "detail-pane", "aria-live": "off" },
      detailPane,
    );
    return h(
      "div",
      { class: detailOpen ? "split detail-open" : "split" },
      h("section", { class: "list-pane" }, listPane),
      detailPaneNode,
    );
  }

  function focusDetail() {
    const title = main.querySelector?.(".detail-title");
    if (title && isNarrow()) {
      const back = main.querySelector(".detail-pane .back-link");
      (back ?? title).scrollIntoView?.({ block: "start" });
      title.focus?.({ preventScroll: true });
    }
  }

  async function write(kind, d, after, extra) {
    if (busy) return;
    busy = true;
    try {
      const result = await call(`/api/${kind}`, {
        id: d.id,
        bodySha256: d.bodySha256,
        ...extra,
      });
      const commit = result.commit
        ? ` Commit ${result.commit.slice(0, 12)}.`
        : "";
      const done =
        kind === "approve"
          ? `Approved ${d.id} into ${result.project} as flagged.${commit}`
          : kind === "reject"
            ? `Rejected ${d.id}.${commit}`
            : `Deleted ${d.id} from ${result.project}.${commit}`;
      busy = false;
      await refreshOverview(kind === "delete").catch(() => {});
      await after();
      say(
        result.indexStale
          ? `${done} The index could not be updated; rebuild it from Memories.`
          : done,
        "done",
      );
    } catch (error) {
      busy = false;
      if (closed) return;
      await after().catch(() => {});
      say(errorText(error), "error");
    }
  }

  // ---------- Review ----------

  // `left` stays null until the user asks for the scan: it reads every note in the store.
  const review = {
    items: [],
    total: 0,
    next: null,
    left: null,
    selectedId: null,
    detail: null,
    flagged: [],
    flaggedNext: null,
    flaggedPages: 1,
    rules: [],
    pairs: [],
    looks: [],
  };

  /** A "Load more" button; errors land in the notice. */
  function moreButton(load) {
    return h(
      "button",
      {
        type: "button",
        class: "btn more",
        onclick: () => void load().catch((e) => say(errorText(e), "error")),
      },
      "Load more",
    );
  }

  async function loadFlagged(pages) {
    // Actions can change cursor boundaries. Replay only the pages already opened.
    const items = [];
    let cursor,
      loaded = 0;
    while (loaded < pages) {
      const page = await call("/api/memories", {
        status: "flagged",
        cursor,
      }).catch((error) => {
        if (!cursor) throw error;
        // Keep the last good cursor so Load more can retry a failed page.
        return null;
      });
      if (!page) break;
      items.push(...page.items);
      loaded++;
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return { items, nextCursor: cursor, loaded };
  }

  async function loadReview({ more = false, refreshBadge = true } = {}) {
    if (refreshBadge) void refreshWaiting();
    const data = await call("/api/held", {
      limit: 50,
      offset: more && review.next !== null ? review.next : 0,
    });
    review.items = more ? [...review.items, ...data.items] : data.items;
    review.total = data.total;
    review.next = data.nextOffset;
    if (!review.items.some((item) => item.id === review.selectedId))
      review.selectedId = review.items[0]?.id ?? null;
    const [detail, tools, flagged, projects, quality] = await Promise.all([
      review.selectedId
        ? call("/api/held/get", { id: review.selectedId }).catch(() => null)
        : null,
      call("/api/tools").catch(() => null),
      loadFlagged(review.flaggedPages),
      call("/api/projects").catch(() => ({ items: [] })),
      call("/api/quality", { includeDuplicateNotes: true }).catch(() => ({
        reports: [],
      })),
    ]);
    review.detail = detail;
    review.tools = tools;
    review.flagged = flagged.items;
    review.flaggedPages = flagged.loaded;
    review.flaggedNext = flagged.nextCursor ?? null;
    review.rules = projects.items.flatMap((p) =>
      p.instructions.map((rule) => ({ ...rule, project: p.project })),
    );
    review.looks = (quality.reports ?? []).flatMap(worthALook);
    review.pairs = (quality.reports ?? []).flatMap((r) =>
      r.duplicates.flatMap((c) =>
        c.suggestedSupersedeIds.flatMap((other) => {
          const a = quality.duplicateNotes?.[c.suggestedKeepId];
          const b = quality.duplicateNotes?.[other];
          return a && b ? [{ project: r.project, a, b }] : [];
        }),
      ),
    );
    if (view === "review") drawReview();
  }

  /** Findings that never need you but may be worth opening. */
  function worthALook(report) {
    const looks = report.contradictions.map((c) => ({
      id: c.idA,
      title: "These two notes may disagree",
      text: c.previewA + " / " + c.previewB,
    }));
    for (const stale of report.stale)
      looks.push({
        id: stale.id,
        handoff: stale.reason === "stale_handoff",
        title:
          stale.reason === "stale_handoff"
            ? "An old handoff"
            : "A note names files that are gone",
        text: stale.preview,
      });
    if (report.briefSuggestion?.reason === "no_brief")
      looks.push({
        project: report.project,
        title: `${report.project} has no brief`,
        text: "Open the project to add a brief.",
      });
    else if (report.briefSuggestion?.reason === "brief_outdated")
      looks.push({
        project: report.project,
        title: `The brief for ${report.project} is behind`,
        text: count(
          report.briefSuggestion.notesSinceBrief,
          "note since it was written",
          "notes since it was written",
        ),
      });
    return looks;
  }

  async function refreshWaiting() {
    const result = await call("/api/waiting").catch(() => null);
    if (!result) return;
    const n = result.count;
    badge.textContent = String(n);
    badge.hidden = n === 0;
    tabs.review.setAttribute(
      "aria-label",
      n === 0
        ? "Review"
        : `Review, ${count(n, "item waiting", "items waiting")}`,
    );
  }

  function scanButton() {
    const button = h(
      "button",
      {
        type: "button",
        class: "btn",
        onclick: () => void scanLeftInPlace(button),
      },
      "Scan for skipped files",
    );
    return button;
  }

  async function scanLeftInPlace(button) {
    button.disabled = true;
    button.textContent = "Scanning…";
    try {
      review.left = (await call("/api/left-in-place")).items;
    } catch (error) {
      if (!closed) say(errorText(error), "error");
    }
    if (view === "settings") await loadActivity(false);
  }

  async function openHeld(item) {
    review.selectedId = item.id;
    review.detail = await call("/api/held/get", { id: item.id });
    drawReview();
    focusDetail();
  }

  /** Swaps only the detail pane; a slower earlier answer never replaces a newer one. */
  async function showInPane(state, item, path, view) {
    state.selectedId = item.id;
    const d = await call(path, { id: item.id }).catch(() => null);
    if (state.selectedId !== item.id || d === null) return;
    state.detail = d;
    if (detailPaneNode) fill(detailPaneNode, view(d));
  }

  function keyHints(...pairs) {
    return h(
      "p",
      { class: "keys", "aria-hidden": "true" },
      pairs.map(([keys, what]) =>
        h(
          "span",
          null,
          keys.map((k) => h("kbd", null, k)),
          h("span", null, what),
        ),
      ),
    );
  }

  async function withHeld(item) {
    if (review.detail?.id !== item.id) await openHeld(item);
    return review.detail;
  }

  function nextAfter(id) {
    const i = review.items.findIndex((item) => item.id === id);
    const rest = review.items.filter((item) => item.id !== id);
    review.selectedId =
      rest[Math.min(Math.max(i, 0), rest.length - 1)]?.id ?? null;
  }

  function askApprove(d) {
    dialog.ask(
      "Approve this note?",
      `Move this note into ${d.project}. It stays marked flagged. Creates commit approve(user): ${d.id}.`,
      "Approve",
      () =>
        write("approve", d, async () => {
          nextAfter(d.id);
          await loadReview();
        }),
    );
  }

  function askReject(d) {
    dialog.ask(
      "Reject this note?",
      `Delete this held note. Creates commit reject(user): ${d.id}. Git can restore it.`,
      "Reject",
      () =>
        write("reject", d, async () => {
          nextAfter(d.id);
          await loadReview();
        }),
    );
  }

  function heldRow(n) {
    return [
      firstLine(n.firstLine),
      h(
        "span",
        { class: "row-meta" },
        who(n.writer),
        h("bdi", { class: "proj" }, n.project),
        h("span", { class: "when" }, when(n.created)),
      ),
      n.reason
        ? h(
            "span",
            { class: "row-labels" },
            plain(n.reason),
            n.labels.length > 1 ? ` +${n.labels.length - 1} more` : "",
          )
        : null,
    ];
  }

  function heldDetailView(d) {
    return h(
      "article",
      { class: "detail", "aria-labelledby": "detail-title" },
      h(
        "header",
        { class: "detail-head" },
        h(
          "div",
          { class: "head-row" },
          h(
            "h2",
            { class: "detail-title", id: "detail-title", tabindex: "-1" },
            "Held note",
          ),
          h(
            "div",
            { class: "actions" },
            h(
              "button",
              // Same weight as Reject: a held note may be an attack, so neither choice is nudged.
              { type: "button", class: "btn", onclick: () => askApprove(d) },
              icon("check"),
              "Approve…",
            ),
            h(
              "button",
              { type: "button", class: "btn", onclick: () => askReject(d) },
              icon("x"),
              "Reject…",
            ),
          ),
        ),
      ),
      provenance(d, true),
      h(
        "section",
        { class: "why", "aria-labelledby": "why-title" },
        h("h3", { id: "why-title" }, "Why it was held"),
        d.why.length > 0
          ? h(
              "ul",
              null,
              d.why.map((w) => h("li", null, plain(w.sentence))),
            )
          : h("p", null, "Memoir's checks held it without saving a label."),
      ),
      bodyBlock(d, true),
    );
  }

  function leftItem(x) {
    return h(
      "li",
      { class: "left-item" },
      h(
        "div",
        { class: "left-head" },
        x.reason === "secret"
          ? status("warn", "Secret found")
          : status("held", "Would be held"),
        h("bdi", { class: "path" }, x.path),
      ),
      x.why.length > 0
        ? h(
            "ul",
            { class: "left-why" },
            x.why.map((line) => h("li", null, line)),
          )
        : null,
      h("p", { class: "fix" }, x.fix),
    );
  }

  /**
   * Flagged notes are saved and visible to tools; held notes are not. Review is the one
   * place that answers "does anything need me?", so it shows both.
   */
  /** Apps setup found that permissions.yaml does not list: they stay blocked until allowed here. */
  function waitingApps(t) {
    if (!t || t.error) return [];
    return t.rows.filter((r) => r.configFound && !r.listed);
  }

  async function savePlugin() {
    const { path } = await call("/api/claude-plugin");
    say(
      `Saved ${path}. In Claude, open Settings > Plugins > Add > Upload plugin and pick it.`,
      "done",
    );
  }

  function claudePluginStep() {
    return h(
      "div",
      { class: "app-note" },
      h("strong", null, "One more step for Claude Desktop"),
      lastOverview?.demo
        ? null
        : h(
            "button",
            {
              type: "button",
              class: "btn small",
              onclick: () =>
                void savePlugin().catch((error) =>
                  say(errorText(error), "error"),
                ),
            },
            icon("download"),
            "Save plugin to Downloads",
          ),
      h(
        "p",
        { class: "muted" },
        "In Claude Desktop, open Settings > Plugins > Add > Upload plugin and pick memoir.plugin. Then quit Claude completely, reopen it, and try using Memoir in a chat.",
      ),
    );
  }

  function allowButton(row, after) {
    const button = h(
      "button",
      {
        type: "button",
        class: "btn primary small",
        title: `Let ${row.name} read and write all projects`,
        onclick: async () => {
          button.disabled = true;
          try {
            await call("/api/allow-tool", { id: row.id });
            await after();
            say(`${row.name} can use Memoir now.`, "done");
          } catch (error) {
            say(errorText(error), "error");
            button.disabled = false;
          }
        },
      },
      icon("check"),
      "Allow",
    );
    return button;
  }

  function newAppsSection() {
    return reviewSection(
      "new-apps-title",
      "New apps",
      "Found on this computer. Blocked until you allow them.",
      waitingApps(review.tools).map((row) =>
        reviewItem(
          h(
            "span",
            { class: "who" },
            appMark(row.id),
            h("bdi", null, row.name),
          ),
          null,
          null,
          [allowButton(row, loadReview)],
        ),
      ),
    );
  }

  /** A Review item: what it is first, then who and where, then the note in its box. */
  function reviewItem(title, meta, text, buttons) {
    return h(
      "li",
      { class: "review-item" },
      h("p", { class: "review-item-title" }, title),
      meta ? h("div", { class: "row-meta" }, meta) : null,
      text ? h("div", { class: "body review-text" }, text) : null,
      h("div", { class: "row-actions" }, buttons),
    );
  }

  function reviewSection(id, title, caption, items) {
    if (items.length === 0) return null;
    return h(
      "section",
      { class: "review-section", "aria-labelledby": id },
      h(
        "h2",
        { id },
        title,
        h("span", { class: "pane-count" }, String(items.length)),
      ),
      caption ? h("p", { class: "muted" }, caption) : null,
      h("ul", { class: "review-list" }, items),
    );
  }

  function actionButton(label, run, iconName, primary) {
    return h(
      "button",
      {
        type: "button",
        class: primary ? "btn small primary" : "btn small",
        onclick: () =>
          void Promise.resolve(run()).catch((error) =>
            say(errorText(error), "error"),
          ),
      },
      iconName ? icon(iconName) : null,
      label,
    );
  }

  function flaggedSection() {
    const ids = new Set(review.flagged.map((n) => n.id));
    const notes = review.flagged.map((note) =>
      reviewItem(
        [icon("flag"), note.reason ? plain(note.reason) : "Flagged"],
        [
          who(note.writer),
          h("bdi", null, note.project),
          h("span", null, when(note.created)),
        ],
        segments(note.firstLine),
        [
          actionButton(
            "Mark as fine",
            () => askAction("fine", { id: note.id }),
            "check",
          ),
          actionButton(
            "Edit",
            () => askAction("edit", { id: note.id }),
            "pencil",
          ),
          actionButton(
            "Delete",
            () => askAction("delete", { id: note.id }),
            "trash",
          ),
        ],
      ),
    );
    const rules = review.rules
      .filter((rule) => rule.flagged && !ids.has(rule.id))
      .map((rule) =>
        reviewItem(
          [icon("flag"), "A rule with a safety flag"],
          [
            h("span", null, "Saved by ", who(rule.writer)),
            h("bdi", null, rule.project),
          ],
          rule.text,
          [
            actionButton(
              "Mark as fine",
              () => askAction("fine", { id: rule.id }),
              "check",
            ),
            actionButton(
              "Edit",
              () => askAction("edit", { id: rule.id }),
              "pencil",
            ),
            actionButton(
              "Delete",
              () => askAction("delete", { id: rule.id }),
              "trash",
            ),
          ],
        ),
      );
    const section = reviewSection(
      "flagged-title",
      "Flagged notes",
      "Saved and visible to your apps, with a warning.",
      [...notes, ...rules],
    );
    if (section && review.flaggedNext) {
      const cursor = review.flaggedNext;
      const more = actionButton("Load more flagged notes", async () => {
        more.disabled = true;
        try {
          const page = await call("/api/memories", {
            status: "flagged",
            cursor,
          });
          if (view !== "review" || review.flaggedNext !== cursor) return;
          review.flagged.push(...page.items);
          review.flaggedPages++;
          review.flaggedNext = page.nextCursor;
          drawReview();
        } finally {
          more.disabled = false;
        }
      });
      section.append(more);
    }
    return section;
  }

  function suggestedSection() {
    return reviewSection(
      "suggested-title",
      "Suggested rules",
      "An app proposed these. They apply only once you make them rules.",
      review.rules
        // A flagged suggestion shows under Flagged until marked fine (D-127: count once).
        .filter(
          (rule) => !rule.confirmed && !rule.flagged && rule.writer !== "user",
        )
        .map((rule) =>
          reviewItem(
            rule.project === "global"
              ? "For every project"
              : ["For", h("bdi", null, rule.project)],
            [h("span", null, "Suggested by ", who(rule.writer))],
            rule.text,
            [
              actionButton(
                "Make it a rule",
                () => askAction("confirm", { id: rule.id }),
                "check",
                true,
              ),
              actionButton(
                "Dismiss",
                () => askAction("delete", { id: rule.id }),
                "x",
              ),
            ],
          ),
        ),
    );
  }

  /** Words in one note that the other does not have, marked so the difference shows. */
  function markDiff(parts, otherParts) {
    const words = (ps) =>
      new Set(
        ps
          .filter((p) => !p.hidden)
          .flatMap((p) => p.text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []),
      );
    const other = words(otherParts);
    return parts.flatMap((part) =>
      part.hidden
        ? segments([part])
        : part.text
            .split(/([\p{L}\p{N}']+)/u)
            .map((piece) =>
              /^[\p{L}\p{N}']+$/u.test(piece) && !other.has(piece.toLowerCase())
                ? h("mark", null, piece)
                : piece,
            ),
    );
  }

  /** Duplicate pairs; words only one of the two notes has are marked. */
  function duplicateItems() {
    return review.pairs.map(({ project, a, b }) => {
      const [older, newer] = a.created <= b.created ? [a, b] : [b, a];
      return h(
        "li",
        { class: "review-item" },
        h(
          "p",
          { class: "review-item-title" },
          "Two notes say almost the same thing in",
          h("bdi", null, project),
        ),
        [newer, older].map((note, i) =>
          h(
            "div",
            { class: "review-pair" },
            h(
              "div",
              { class: "row-meta" },
              who(note.writer),
              h("span", null, when(note.created)),
              i === 0 ? h("span", null, "Newer") : null,
            ),
            h(
              "div",
              { class: "body review-text" },
              markDiff(note.body, (i === 0 ? older : newer).body),
            ),
          ),
        ),
        h(
          "div",
          { class: "row-actions" },
          actionButton(
            "Keep the newer one",
            () =>
              askAction("delete", {
                id: older.id,
                bodySha256: older.bodySha256,
              }),
            "check",
            true,
          ),
          actionButton("Merge", () =>
            askAction("merge", {
              id: newer.id,
              bodySha256: newer.bodySha256,
              otherId: older.id,
              otherSha256: older.bodySha256,
            }),
          ),
          actionButton("Keep both", async () => {
            await call("/api/keep-both", {
              id: a.id,
              bodySha256: a.bodySha256,
              otherId: b.id,
              otherSha256: b.bodySha256,
            });
            say("Kept both notes.", "done");
            await loadReview({ refreshBadge: false });
          }),
        ),
      );
    });
  }

  /**
   * Housekeeping (D-127): duplicates, old handoffs and other quality findings. Its count
   * is its own and never joins the Review badge.
   */
  function housekeepingSection() {
    // Old handoffs first, then the other findings.
    const looks = [...review.looks]
      .sort((x, y) => Number(!x.handoff) - Number(!y.handoff))
      .map((look) =>
        reviewItem(look.title, null, look.text, [
          actionButton("Open", async () => {
            if (look.id) {
              await openNoteFrom(look.id);
            } else {
              pendingProject = look.project;
              await show("projects");
            }
          }),
        ]),
      );
    return reviewSection(
      "housekeeping-title",
      "Housekeeping",
      "Tidying that can wait. Not counted in the Review badge.",
      [...duplicateItems(), ...looks],
    );
  }

  function drawReview() {
    const held = review.items.length > 0;
    const sections = [
      newAppsSection(),
      flaggedSection(),
      suggestedSection(),
      housekeepingSection(),
    ].filter(Boolean);
    const waiting = sections.some(
      (section) =>
        section.getAttribute("aria-labelledby") !== "housekeeping-title",
    );
    const listPane = [
      h("h1", { class: "pane-title" }, "Review"),
      // Held notes are from before D-84; they show only while old ones remain.
      held
        ? list(
            "Held notes",
            review.items,
            review.selectedId,
            heldRow,
            openHeld,
            {
              a: async (item) => askApprove(await withHeld(item)),
              r: async (item) => askReject(await withHeld(item)),
            },
            (item) => showInPane(review, item, "/api/held/get", heldDetailView),
          )
        : null,
      held && review.next !== null
        ? moreButton(() => loadReview({ more: true, refreshBadge: false }))
        : null,
      held
        ? keyHints(
            [["j", "k"], "Move"],
            [["a"], "Approve…"],
            [["r"], "Reject…"],
          )
        : null,
      !held && !waiting
        ? emptyState("All caught up", "Nothing needs you right now.")
        : null,
      ...sections,
      h(
        "p",
        { class: "muted review-more" },
        h(
          "button",
          {
            type: "button",
            class: "btn small",
            onclick: () => void show("quality"),
          },
          "All quality suggestions",
        ),
      ),
    ];
    if (held)
      fill(
        main,
        notice,
        split(
          listPane,
          review.detail
            ? heldDetailView(review.detail)
            : emptyState("Pick a note"),
        ),
      );
    else fill(main, notice, h("div", { class: "review-page" }, listPane));
  }

  // ---------- Memories ----------

  const memories = {
    items: [],
    next: null,
    index: "ready",
    total: 0,
    selectedId: null,
    detail: null,
    editing: null,
  };
  const search = h("input", {
    type: "search",
    class: "input",
    "aria-label": "Search notes",
    placeholder: "Search notes",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: "500",
  });
  const projectFilter = h("select", {
    class: "input",
    "aria-label": "Project",
  });
  const writerFilter = h("select", {
    class: "input",
    "aria-label": "Saved by",
  });
  const tagFilter = h("select", { class: "input", "aria-label": "Tag" });
  const statusFilter = h(
    "select",
    { class: "input", "aria-label": "Status" },
    h("option", { value: "" }, "Active and flagged"),
    h("option", { value: "active" }, "Active"),
    h("option", { value: "flagged" }, "Flagged"),
  );
  const filters = h(
    "div",
    { class: "filters", role: "search" },
    h("span", { class: "search-box" }, icon("search"), search),
    projectFilter,
    writerFilter,
    tagFilter,
    statusFilter,
  );
  let searchTimer = null;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void show("memories"), 250);
  });
  for (const select of [projectFilter, writerFilter, tagFilter, statusFilter])
    select.addEventListener("change", () => void show("memories"));

  function fillSelect(select, all, values, label = (value) => value) {
    const current = select.value;
    fill(
      select,
      h("option", { value: "" }, all),
      values.map((value) => h("option", { value }, label(value))),
    );
    select.value = values.includes(current) ? current : "";
  }

  /** One removable chip per active filter, so the list always says what narrows it. */
  function activeChips() {
    const chips = [
      [search, "Search", search.value.trim()],
      [projectFilter, "Project", projectFilter.value],
      [writerFilter, "Saved by", nameOf(writerFilter.value)],
      [tagFilter, "Tag", tagFilter.value],
      [
        statusFilter,
        "Status",
        { active: "Active", flagged: "Flagged" }[statusFilter.value] ?? "",
      ],
    ].filter(([control]) => control.value.trim() !== "");
    if (chips.length === 0) return null;
    return h(
      "ul",
      { class: "chips", "aria-label": "Active filters" },
      chips.map(([control, name, value]) =>
        h(
          "li",
          null,
          h(
            "button",
            {
              type: "button",
              class: "filter-chip",
              "aria-label": `Remove filter ${name}: ${value}`,
              onclick: () => {
                control.value = "";
                void show("memories");
              },
            },
            h("span", { class: "chip-name" }, `${name}:`),
            h("bdi", null, value),
            h("span", { class: "chip-x", "aria-hidden": "true" }, "×"),
          ),
        ),
      ),
    );
  }

  function filterValues() {
    return {
      query: search.value.trim(),
      project: projectFilter.value,
      writer: writerFilter.value,
      tag: tagFilter.value,
      status: statusFilter.value,
    };
  }

  async function loadMemories(more) {
    const query = filterValues();
    const data = await call("/api/memories", {
      ...query,
      ...(more && memories.next ? { cursor: memories.next } : {}),
    });
    memories.items = more ? [...memories.items, ...data.items] : data.items;
    memories.next = data.nextCursor;
    memories.index = data.index;
    memories.total = data.total;
    fillSelect(projectFilter, "All projects", data.projects);
    fillSelect(writerFilter, "All apps", data.writers, nameOf);
    fillSelect(tagFilter, "All tags", data.tags);
    if (!memories.items.some((item) => item.id === memories.selectedId))
      memories.selectedId = null;
    if (memories.detail && memories.detail.id !== memories.selectedId)
      memories.detail = null;
    // Wide windows open the newest note, as Projects does; narrow ones keep the list.
    if (
      !memories.selectedId &&
      memories.items.length > 0 &&
      globalThis.matchMedia?.("(min-width: 721px)").matches
    ) {
      memories.selectedId = memories.items[0].id;
      memories.detail = await call("/api/memories/get", {
        id: memories.selectedId,
      }).catch(() => null);
    }
    if (view === "memories") drawMemories();
  }

  async function openMemory(item) {
    memories.selectedId = item.id;
    memories.detail = await call("/api/memories/get", { id: item.id });
    // On a narrow window the note takes the list's place, with a way back.
    memories.narrowOpen = isNarrow();
    drawMemories();
    focusDetail();
  }

  async function withMemory(item) {
    if (memories.detail?.id !== item.id) await openMemory(item);
    return memories.detail;
  }

  function askDelete(d) {
    const versions = olderChoice(d);
    dialog.ask(
      "Delete this note?",
      `Delete this memory from ${d.project}. Creates commit delete(user): ${d.id}. Git can restore it.`,
      "Delete",
      () =>
        write(
          "delete",
          d,
          async () => {
            memories.selectedId = null;
            memories.detail = null;
            await loadMemories(false);
          },
          versions?.older(),
        ),
      versions?.node ?? null,
    );
  }

  async function rebuild(button) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    button.textContent = "Rebuilding…";
    try {
      await call("/api/rebuild");
      busy = false;
      await refreshOverview().catch(() => {});
      await loadMemories(false);
      say("The index was rebuilt.", "done");
    } catch (error) {
      busy = false;
      if (!closed) say(errorText(error), "error");
      button.disabled = false;
      button.textContent = "Rebuild the index";
    }
  }

  function memoryRow(n) {
    return [
      firstLine(n.firstLine),
      h(
        "span",
        { class: "row-meta" },
        who(n.writer),
        h("bdi", { class: "proj" }, n.project),
        h("span", { class: "when" }, when(n.created)),
        n.status === "flagged" ? status("flag", "Flagged") : null,
      ),
    ];
  }

  function memoryDetailView(d) {
    const flagged = d.status === "flagged";
    return h(
      "article",
      {
        class: flagged ? "detail is-flagged" : "detail",
        "aria-labelledby": "detail-title",
      },
      h(
        "header",
        { class: "detail-head" },
        h(
          "div",
          { class: "head-row" },
          h(
            "h2",
            { class: "detail-title", id: "detail-title", tabindex: "-1" },
            "Note",
          ),
          flagged ? status("flag", "Flagged") : null,
          h(
            "div",
            { class: "actions" },
            h(
              "button",
              {
                type: "button",
                class: "btn",
                onclick: () => {
                  memories.editing = d.id;
                  drawMemories();
                  main.querySelector?.(".editor")?.focus?.();
                },
              },
              icon("pencil"),
              "Edit",
            ),
            flagged
              ? h(
                  "button",
                  {
                    type: "button",
                    class: "btn",
                    onclick: () =>
                      void askAction("fine", d).catch((error) =>
                        say(errorText(error), "error"),
                      ),
                  },
                  "Mark as fine",
                )
              : null,
            h(
              "button",
              { type: "button", class: "btn", onclick: () => askPin(d) },
              icon("pin"),
              "Pin as brief…",
            ),
            h(
              "button",
              { type: "button", class: "btn", onclick: () => askDelete(d) },
              icon("trash"),
              "Delete…",
            ),
          ),
        ),
      ),
      provenance(d, false),
      flagged && d.why.length > 0
        ? h(
            "section",
            { class: "why", "aria-labelledby": "why-title" },
            h("h3", { id: "why-title" }, "Why it is flagged"),
            h(
              "ul",
              null,
              d.why.map((w) => h("li", null, plain(w.sentence))),
            ),
          )
        : null,
      memories.editing === d.id ? editorBlock(d) : bodyBlock(d, false),
    );
  }

  // D-80: an edit saves a new note by you that replaces this one; the file never changes.
  function editorBlock(d) {
    const text = h("textarea", {
      class: "input editor",
      rows: "8",
      "aria-label": "New text",
    });
    text.value = d.body.map((part) => part.text).join("");
    const cancel = () => {
      memories.editing = null;
      drawMemories();
    };
    return h(
      "section",
      { class: "body-section" },
      h("h3", null, "Edit"),
      h(
        "p",
        { class: "caption" },
        "Saving keeps the old note in history and shows yours instead.",
      ),
      text,
      h(
        "div",
        { class: "dialog-actions" },
        h(
          "button",
          { type: "button", class: "btn", onclick: cancel },
          "Cancel",
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn primary",
            onclick: () =>
              void saveNote("edit", {
                id: d.id,
                bodySha256: d.bodySha256,
                text: text.value,
              }),
          },
          "Save",
        ),
      ),
    );
  }

  function askPin(d) {
    dialog.ask(
      "Make this the project brief?",
      `Every agent reads the brief of ${d.project} first. This replaces its current brief.`,
      "Pin as brief",
      () => saveNote("pin", { id: d.id, bodySha256: d.bodySha256 }),
    );
  }

  const OUTCOMES = {
    saved: "Saved.",
    flagged: "Saved as flagged, since a safety check matched.",
    held: "Held for review, since it looks like an attack. See Review.",
    duplicate: "That note already exists.",
  };

  async function saveNote(kind, body) {
    if (busy) return;
    busy = true;
    try {
      const result = await call(`/api/${kind}`, body);
      busy = false;
      memories.editing = null;
      memories.selectedId = null;
      memories.detail = null;
      await refreshOverview().catch(() => {});
      await show(view);
      say(OUTCOMES[result.outcome] ?? "Saved.", "done");
    } catch (error) {
      busy = false;
      if (!closed) say(errorText(error), "error");
    }
  }

  function drawMemories() {
    const filtered = Object.values(filterValues()).some((v) => v !== "");
    let body;
    if (memories.index !== "ready") {
      const button = h(
        "button",
        {
          type: "button",
          class: "btn primary",
          onclick: () => void rebuild(button),
        },
        "Rebuild the index",
      );
      body = h(
        "section",
        { class: "empty" },
        h(
          "h2",
          null,
          memories.index === "missing"
            ? "The search index is missing"
            : "The search index needs a rebuild",
        ),
        h(
          "p",
          null,
          "Rebuild it to list and search your notes. Memoir reads every note again; it can take a moment.",
        ),
        button,
      );
    } else if (memories.items.length === 0) {
      body = filtered
        ? emptyState(
            "No matches",
            "Try fewer words, another project, or clear the filters.",
          )
        : h(
            "section",
            { class: "empty" },
            h("h2", null, "No notes yet"),
            h(
              "p",
              null,
              "Run ",
              h("code", null, "memoir setup"),
              " to connect your AI apps, then ask one to save a note to Memoir, for example: \u201cSave to Memoir: we deploy from main.\u201d",
            ),
          );
    } else {
      const more = memories.next
        ? h(
            "button",
            {
              type: "button",
              class: "btn more",
              onclick: () =>
                void loadMemories(true).catch((e) =>
                  say(errorText(e), "error"),
                ),
            },
            "Show more",
          )
        : null;
      body = split(
        [
          h(
            "p",
            { class: "muted list-count" },
            filtered
              ? count(memories.items.length, "match", "matches")
              : memories.items.length === memories.total
                ? count(memories.total, "note", "notes")
                : `${memories.items.length.toLocaleString()} of ${count(memories.total, "note", "notes")}`,
          ),
          list(
            "Notes",
            memories.items,
            memories.selectedId,
            memoryRow,
            openMemory,
            { d: async (item) => askDelete(await withMemory(item)) },
            (item) =>
              showInPane(memories, item, "/api/memories/get", memoryDetailView),
          ),
          more,
          keyHints([["j", "k"], "Move"], [["d"], "Delete…"]),
        ],
        memories.detail
          ? [
              memories.narrowOpen
                ? h(
                    "button",
                    {
                      type: "button",
                      class: "back-link",
                      onclick: () => {
                        memories.narrowOpen = false;
                        drawMemories();
                      },
                    },
                    "← Back to notes",
                  )
                : null,
              memoryDetailView(memories.detail),
            ]
          : emptyState("Pick a note"),
        memories.narrowOpen && memories.detail !== null,
      );
    }
    fill(
      main,
      notice,
      backTo
        ? h(
            "button",
            {
              type: "button",
              class: "ask-link back-link",
              onclick: () => {
                const target = backTo;
                backTo = null;
                void show(target);
              },
            },
            `← Back to ${PAGE_NAMES[backTo]}`,
          )
        : null,
      notesHead("list"),
      filters,
      activeChips(),
      body,
    );
  }

  /** Notes title with the List and By date switch; both views are the same notes. */
  function notesHead(mode) {
    const option = (value, label, target) =>
      h(
        "button",
        {
          type: "button",
          class: "seg",
          "aria-pressed": String(mode === value),
          onclick: () => mode !== value && void show(target),
        },
        label,
      );
    return h(
      "div",
      { class: "page-head" },
      h("h1", { class: "pane-title page-title" }, "Notes"),
      h(
        "div",
        { class: "segmented", role: "group", "aria-label": "Show notes" },
        option("list", "List", "memories"),
        option("date", "By date", "timeline"),
      ),
    );
  }

  // ---------- Activity ----------

  const activityLog = { items: [], next: null };
  let settingsRoot = null;
  let settingsIsland = null;

  async function loadActivity(more) {
    const result = await call("/api/activity", {
      limit: 60,
      offset: more && activityLog.next !== null ? activityLog.next : 0,
    });
    if (view !== "settings") return;
    activityLog.items = more
      ? [...activityLog.items, ...result.items]
      : result.items;
    activityLog.next = result.nextOffset;
    settingsRoot ??= h("div", { class: "ask settings-model" });
    if (!settingsIsland)
      settingsIsland = globalThis.MemoirAsk?.mount(settingsRoot, {
        api: call,
        demo: lastOverview?.demo === true,
        screen: "settings",
        stream: (body, signal) => call("/api/ask", body, signal),
        action: () => {},
      });
    fill(
      main,
      notice,
      h("h1", { class: "pane-title page-title" }, "Settings"),
      h(
        "section",
        { class: "review-section", "aria-labelledby": "model-title" },
        h("h2", { id: "model-title" }, "Answer model"),
        h(
          "p",
          { class: "muted" },
          "Home answers questions with this model. Without one, it shows plain search results.",
        ),
        settingsRoot,
      ),
      updateSection,
      h(
        "section",
        { class: "review-section", "aria-labelledby": "skipped-title" },
        h("h2", { id: "skipped-title" }, "Skipped files"),
        review.left === null
          ? scanButton()
          : review.left.length === 0
            ? h("p", { class: "muted" }, "No skipped files.")
            : [
                h(
                  "p",
                  { class: "muted" },
                  "Not loaded, so no app can recall them.",
                ),
                h("ul", { class: "left-list" }, review.left.map(leftItem)),
              ],
      ),
      h("h2", { class: "settings-history" }, "History"),
      h("p", { class: "muted" }, "From the store's git history."),
      activityLog.items.length === 0
        ? emptyState(
            "No history yet",
            "History needs git. Saves still work without it.",
          )
        : h(
            "div",
            { class: "table-wrap" },
            h(
              "table",
              { class: "table" },
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  ["Saved by", "What"].map((label) =>
                    h("th", { scope: "col" }, label),
                  ),
                ),
              ),
              h(
                "tbody",
                null,
                activityLog.items.map((row) =>
                  h(
                    "tr",
                    null,
                    // The date sits under the app, so a narrow window keeps one line per row.
                    h(
                      "th",
                      { scope: "row" },
                      who(row.writer),
                      h("span", { class: "when history-when" }, when(row.when)),
                    ),
                    h(
                      "td",
                      { title: row.what },
                      h("bdi", null, plainHistory(row.what)),
                    ),
                  ),
                ),
              ),
            ),
          ),
      activityLog.next !== null ? moreButton(() => loadActivity(true)) : null,
    );
  }

  const updateVersion = h("p", null, "Loading version…");
  const updateChecked = h("p", { class: "muted" });
  const updateMessage = h("p", { role: "status", hidden: true });
  const updateFeedback = h("div", { class: "update-out", role: "status" });

  async function updateAction(action) {
    updateBusy = true;
    updateFeedback.textContent = "";
    renderUpdates();
    try {
      await action();
    } catch (error) {
      updateFeedback.textContent = errorText(error);
    } finally {
      updateBusy = false;
      renderUpdates();
    }
  }

  const checkNowButton = h(
    "button",
    {
      type: "button",
      class: "btn",
      disabled: true,
      onclick: () =>
        void updateAction(async () => {
          updateFeedback.textContent = "Checking for updates…";
          const status = await call("/api/update", { checkNow: true });
          applyUpdateInfo(status);
          updateFeedback.textContent = status.checkFailed
            ? "Could not check for updates. Try again."
            : "";
        }),
    },
    "Check now",
  );
  const updateNowButton = h(
    "button",
    {
      type: "button",
      class: "btn primary",
      hidden: true,
      onclick: () =>
        void updateAction(async () => {
          updateFeedback.textContent = "Updating. This can take a minute…";
          const result = await call("/api/update/install");
          if (result.ok) {
            noteInstalledVersion(
              result.installedVersion,
              result.uploadClaudePlugin,
            );
            updateFeedback.textContent = result.installedVersion
              ? ""
              : "The updater finished, but this copy has not changed. Run memoir --version in a new terminal to check which copy is installed.";
          } else if (result.upToDate) {
            updateInfo = { ...updateInfo, available: false };
            updateFeedback.textContent = "You already have the latest version.";
          } else {
            noteInstalledVersion(result.installedVersion);
            fill(
              updateFeedback,
              result.installedVersion
                ? h(
                    "p",
                    null,
                    "Not every app could be reconnected. Reopen Memoir, go to Apps and click Connect apps to see why.",
                  )
                : h(
                    "p",
                    null,
                    "The update didn't finish. Run ",
                    h("code", null, "memoir update"),
                    " in a terminal instead.",
                  ),
              result.log ? h("pre", { class: "body" }, result.log) : null,
            );
          }
        }),
    },
    icon("download"),
    "Update now",
  );
  const updateToggle = h("input", {
    type: "checkbox",
    id: "update-check",
    disabled: true,
    onchange: () => {
      const enabled = updateToggle.checked;
      void updateAction(async () => {
        applyUpdateInfo(await call("/api/update/settings", { enabled }));
      });
    },
  });
  const updateSection = h(
    "section",
    { class: "review-section", "aria-labelledby": "updates-title" },
    h("h2", { id: "updates-title" }, "Updates"),
    updateVersion,
    updateChecked,
    updateMessage,
    h("div", { class: "update-actions" }, checkNowButton, updateNowButton),
    updateFeedback,
    h(
      "label",
      { class: "check-row", for: "update-check" },
      updateToggle,
      "Check GitHub for a new release once a day",
    ),
  );

  function applyUpdateInfo(status) {
    updateInfo = status;
    updateVersion.textContent = `Running Memoir ${status.current}.`;
    if (status.checkedAt)
      fill(updateChecked, "Last checked ", when(status.checkedAt));
    else updateChecked.textContent = "Never checked for updates.";
    noteInstalledVersion(status.installedVersion);
    renderUpdates();
  }

  function noteInstalledVersion(version, uploadClaudePlugin = false) {
    if (
      !version ||
      (version === installedUpdate?.version && !uploadClaudePlugin)
    )
      return;
    installedUpdate = { version, uploadClaudePlugin };
    renderUpdates();
  }

  function renderUpdates() {
    const available =
      updateInfo?.available === true && installedUpdate === null;
    const notice = installedUpdate
      ? `Memoir ${installedUpdate.version} is installed. Reopen Memoir to use it.` +
        (installedUpdate.uploadClaudePlugin
          ? " Upload the Memoir plugin in Claude again."
          : "")
      : available
        ? `Memoir ${updateInfo.latest} is available.`
        : updateInfo?.latest
          ? "You have the latest release."
          : updateInfo?.canCheck === false
            ? lastOverview?.demo
              ? "Update checks are disabled in the demo."
              : "Update checks are disabled by MEMOIR_NO_UPDATE_CHECK."
            : "";
    if (updateMessage.textContent !== notice)
      updateMessage.textContent = notice;
    updateMessage.hidden = !notice;
    updateLine.hidden = !installedUpdate && !available;
    if (!updateLine.hidden)
      fill(
        updateLine,
        icon("download"),
        installedUpdate
          ? "Reopen Memoir"
          : `Memoir ${updateInfo.latest} is available`,
      );
    checkNowButton.disabled = updateBusy || !updateInfo?.canCheck;
    updateNowButton.disabled = updateBusy;
    updateNowButton.hidden = !available;
    updateToggle.checked = updateInfo?.enabled === true;
    updateToggle.disabled = updateBusy || !updateInfo?.canCheck;
  }
  const IMPORTERS = { "import-claude": "Claude", "import-chatgpt": "ChatGPT" };

  /** A commit subject from src/git/messages.ts in plain words; unknown ones show as is. */
  function plainHistory(what) {
    const m = (re) => re.exec(what);
    let r;
    if ((r = m(/^save\(([\w-]+)\): \S+ to (\S+) \[/u)))
      return `${nameOf(r[1])} saved a note in ${r[2]}`;
    if ((r = m(/^hold\(([\w-]+)\): /u)))
      return `${nameOf(r[1])} saved a note that was held for review`;
    if ((r = m(/^catchup\(([\w-]+)\): (\d+) memor/u)))
      return `${nameOf(r[1])} saved ${count(Number(r[2]), "note", "notes")}`;
    if ((r = m(/^import\(([\w-]+)\): (\d+) memories to (\S+)/u)))
      return `${count(Number(r[2]), "note", "notes")} imported from ${IMPORTERS[r[1]] ?? nameOf(r[1])} into ${r[3]}`;
    if ((r = m(/^approve\(user\): \S+ to (\S+)/u)))
      return `You approved a note in ${r[1]}`;
    if (m(/^reject\(user\): /u)) return "You rejected a held note";
    if ((r = m(/^delete\(user\): \S+ from (\S+)/u)))
      return `You deleted a note from ${r[1]}`;
    if ((r = m(/^review\(user\): marked \S+ in (\S+) as fine/u)))
      return `You marked a note in ${r[1]} as fine`;
    if ((r = m(/^review\(user\): marked \S+ in (\S+) as a rule/u)))
      return `You made a suggestion a rule in ${r[1]}`;
    if ((r = m(/^adopt\(external\): \S+ in (\S+)/u)))
      return `A note was changed outside Memoir in ${r[1]}`;
    if (m(/^init\(user\): /u)) return "Memoir was set up";
    return what;
  }

  // ---------- Timeline ----------

  const timeline = { entries: [], next: null, index: "ready" };
  const tlProject = h("select", { class: "input", "aria-label": "Project" });
  const tlBranch = h("input", {
    class: "input",
    type: "text",
    placeholder: "Branch",
    "aria-label": "Branch",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: "200",
  });
  const tlWriter = h("select", { class: "input", "aria-label": "Saved by" });
  const tlSince = h(
    "select",
    { class: "input", "aria-label": "Time range" },
    h("option", { value: "" }, "All time"),
    h("option", { value: "24h" }, "Last 24h"),
    h("option", { value: "7d" }, "Last 7 days"),
    h("option", { value: "30d" }, "Last 30 days"),
  );
  const tlFilters = h(
    "div",
    { class: "filters", role: "search" },
    tlProject,
    tlBranch,
    tlWriter,
    tlSince,
  );
  let tlTimer = null;
  for (const input of [tlBranch])
    input.addEventListener("input", () => {
      clearTimeout(tlTimer);
      tlTimer = setTimeout(() => void show("timeline"), 300);
    });
  for (const select of [tlProject, tlWriter, tlSince])
    select.addEventListener("change", () => void show("timeline"));

  function timelineEntry(e) {
    const body = h("pre", { class: "body tl-body", hidden: true }, e.content);
    // The whole row opens the note in place; no separate Show and Open buttons.
    const row = h(
      "button",
      {
        type: "button",
        class: "tl-open",
        "aria-expanded": "false",
        onclick: () => {
          body.hidden = !body.hidden;
          row.setAttribute("aria-expanded", String(!body.hidden));
        },
      },
      h(
        "span",
        { class: "row-meta" },
        h("span", { class: "when" }, localTime(e.created)),
        h("bdi", { class: "proj" }, e.project),
        e.git_branch
          ? h("bdi", { class: "chip tl-branch" }, `(${e.git_branch})`)
          : null,
        who(e.writer),
        e.status === "flagged" ? status("flag", "Flagged") : null,
      ),
      h("bdi", { class: "row-line" }, e.summary),
    );
    return h("li", { class: "tl-entry" }, row, body);
  }

  function timelineDays(entries) {
    const days = [];
    for (const e of entries) {
      // Group by the local calendar day, like every other view.
      const day = localDay(e.created);
      if (days.at(-1)?.day !== day) days.push({ day, entries: [] });
      days.at(-1).entries.push(e);
    }
    return days.map((d) =>
      h(
        "section",
        { class: "tl-day", "aria-label": d.day },
        h("h2", { class: "tl-date" }, d.day),
        h("ul", { class: "tl-list" }, d.entries.map(timelineEntry)),
      ),
    );
  }

  async function loadTimeline(more) {
    const writer = tlWriter.value.trim();
    const branch = tlBranch.value.trim();
    const data = await call("/api/timeline", {
      limit: 30,
      ...(tlProject.value ? { project: tlProject.value } : {}),
      ...(branch ? { branch } : {}),
      ...(writer ? { writer } : {}),
      ...(tlSince.value ? { since: tlSince.value } : {}),
      ...(more && timeline.next ? { cursor: timeline.next } : {}),
    });
    if (view !== "timeline") return;
    timeline.entries = more
      ? [...timeline.entries, ...data.entries]
      : data.entries;
    timeline.next = data.nextCursor;
    timeline.index = data.index;
    fillSelect(tlProject, "All projects", data.projects);
    fillSelect(tlWriter, "All apps", data.writers, nameOf);
    fill(
      main,
      notice,
      notesHead("date"),
      tlFilters,
      timeline.index !== "ready"
        ? emptyState(
            "The index is not ready",
            "Rebuild the index from Notes to see notes by date.",
          )
        : timeline.entries.length === 0
          ? emptyState("No notes match this timeline")
          : timelineDays(timeline.entries),
      timeline.next !== null ? moreButton(() => loadTimeline(true)) : null,
    );
  }

  // ---------- Quality ----------

  const qProject = h("select", { class: "input", "aria-label": "Project" });
  qProject.addEventListener("change", () => void show("quality"));

  /** Jumps to the full note in Memories, where it can be edited or deleted. */
  function openNoteButton(id) {
    return h(
      "button",
      {
        type: "button",
        class: "btn small",
        onclick: async () => {
          await openNoteFrom(id);
        },
      },
      "Open note",
    );
  }

  // The sentence, writer and date say which note this is; the id is for tools, not people.
  function qualityNote(report, id, text, keep = false) {
    const meta = report.notes[id];
    return h(
      "li",
      { class: "q-note" },
      h(
        "span",
        { class: "row-meta" },
        meta ? who(meta.writer) : null,
        meta ? h("span", { class: "when" }, when(meta.created)) : null,
        keep ? h("span", { class: "chip" }, "Suggested keep") : null,
      ),
      h("bdi", { class: "row-line" }, text),
      openNoteButton(id),
    );
  }

  function qualitySection(title, items) {
    return items.length === 0
      ? null
      : h(
          "section",
          { class: "q-section" },
          h("h3", null, title),
          h("ul", { class: "q-list" }, items),
        );
  }

  function qualityReport(r) {
    const dupes = r.duplicates.map((d) =>
      h(
        "li",
        { class: "q-item" },
        h(
          "p",
          { class: "muted small" },
          `${Math.round(d.similarity * 100)}% similar`,
        ),
        h(
          "ul",
          null,
          d.ids.map((id) =>
            qualityNote(r, id, d.previews[id] ?? "", id === d.suggestedKeepId),
          ),
        ),
      ),
    );
    const contradictions = r.contradictions.map((c) =>
      h(
        "li",
        { class: "q-item" },
        h(
          "p",
          { class: "muted small" },
          `${c.reason}: `,
          h("bdi", null, c.subject),
        ),
        h(
          "ul",
          null,
          qualityNote(r, c.idA, c.previewA),
          qualityNote(r, c.idB, c.previewB),
        ),
      ),
    );
    const stale = r.stale.map((s) =>
      h(
        "li",
        { class: "q-item" },
        h(
          "p",
          { class: "muted small" },
          s.reason === "stale_handoff"
            ? `Handoff is ${s.ageDays ?? "?"} days old`
            : `Names missing files: ${(s.missingFiles ?? []).join(", ")}`,
        ),
        h("ul", null, qualityNote(r, s.id, s.preview)),
      ),
    );
    const b = r.briefSuggestion;
    const brief = b
      ? [
          h(
            "li",
            { class: "q-item" },
            h(
              "p",
              { class: "muted small" },
              b.reason === "no_brief"
                ? "This project has no brief yet."
                : `${count(b.notesSinceBrief, "note", "notes")} since the current brief.`,
            ),
            h("pre", { class: "tl-body" }, b.suggestedDraft),
          ),
        ]
      : [];
    return h(
      "article",
      { class: "q-report" },
      h(
        "h2",
        { class: "tl-date" },
        h("bdi", null, r.project),
        h(
          "span",
          { class: "muted small" },
          ` ${count(r.scanned, "note", "notes")} scanned${r.truncated ? " (newest only)" : ""}`,
        ),
      ),
      qualitySection("Near-duplicates", dupes),
      qualitySection("Contradictions", contradictions),
      qualitySection("Stale handoffs", stale),
      qualitySection("Brief freshness", brief),
    );
  }

  const hasFindings = (r) =>
    r.duplicates.length > 0 ||
    r.contradictions.length > 0 ||
    r.stale.length > 0 ||
    r.briefSuggestion !== null;

  async function loadQuality() {
    const data = await call(
      "/api/quality",
      qProject.value ? { project: qProject.value } : {},
    );
    if (view !== "quality") return;
    fillSelect(qProject, "All projects", data.projects);
    const found = data.reports.filter(hasFindings);
    fill(
      main,
      notice,
      h("h1", { class: "pane-title page-title" }, "Quality"),
      h(
        "p",
        { class: "notice notice-info" },
        "Suggestions only. Nothing changes until you do it.",
      ),
      h("div", { class: "filters" }, qProject),
      data.index !== "ready"
        ? emptyState(
            "The index is not ready",
            "Rebuild the index from Notes to check quality.",
          )
        : found.length === 0
          ? emptyState("No quality issues found")
          : found.map(qualityReport),
    );
  }

  // ---------- Tools ----------

  function toolsError(e) {
    if (e === null) return null;
    const refused = "Until it is fixed, every app is refused.";
    const text =
      e.code === "MISSING"
        ? "There is no permissions.yaml yet, so every app is refused. Run memoir init to create it."
        : e.code === "TOO_LARGE"
          ? `permissions.yaml is too large to read. ${refused}`
          : `permissions.yaml does not parse (${e.code}${e.line ? `, line ${e.line}` : ""}${e.column ? `, column ${e.column}` : ""}). ${refused}`;
    return h(
      "p",
      { class: "notice notice-error" },
      h("span", { class: "status st-warn" }),
      h("span", null, text),
    );
  }

  let lastConnect = null;
  async function loadTools() {
    const t = await call("/api/tools");
    if (view !== "tools") return;
    const pathBox = h(
      "div",
      { class: "path-box", hidden: true },
      h(
        "p",
        null,
        "Open this file in a text editor to change what each app may do:",
      ),
      h("pre", { class: "path-text", tabindex: "0" }, t.permissionsPath),
      h(
        "p",
        { class: "muted" },
        "Changes apply on the next request from an app. Nothing needs a restart.",
      ),
    );
    const open = h(
      "button",
      {
        type: "button",
        class: "btn",
        "aria-expanded": "false",
        onclick: () => {
          pathBox.hidden = !pathBox.hidden;
          open.setAttribute("aria-expanded", String(!pathBox.hidden));
        },
      },
      icon("file-cog"),
      "Show permissions file location",
    );
    // One status per app (D-125), worked out by the server from setup, permissions.yaml
    // and the time of the app's last tool call.
    const STATUS = {
      connected: ["on", "Connected"],
      "needs-ok": ["warn", "Needs your OK"],
      "finish-setup": ["warn", "Finish setup"],
      "not-used": ["off", "Not used yet"],
      absent: ["off", "Not on this computer"],
    };
    const appStatus = (r) => status(...STATUS[r.status]);
    const access = (r) => {
      if (!r.read && !r.write) return "No access";
      const verb =
        r.read && r.write ? "Reads and writes" : r.read ? "Reads" : "Writes";
      if (r.projects.length === 0) return "No projects";
      return r.projects[0] === "*"
        ? `${verb} all projects`
        : [`${verb} `, r.projects.map((p) => h("bdi", { class: "tag" }, p))];
    };
    // Absent apps get no access line, even when permissions.yaml lists them.
    const accessLine = (r) =>
      r.status === "absent"
        ? null
        : h(
            "span",
            { class: "muted" },
            r.status === "needs-ok" && !t.error
              ? "Blocked until you allow it"
              : access(r),
          );
    const note = (...text) =>
      h("div", { class: "app-note" }, h("p", { class: "muted" }, ...text));
    const detail = (r) =>
      r.status === "connected"
        ? note("Last used ", when(r.lastUsedAt))
        : r.status === "not-used"
          ? note(`Restart ${r.name} to start using Memoir.`)
          : r.status === "finish-setup"
            ? r.id === "claude-desktop"
              ? claudePluginStep()
              : note(`Use Connect apps to set up ${r.name}.`)
            : null;
    const rows = t.rows.map((r) =>
      h(
        "li",
        { class: "app-card" },
        h(
          "span",
          { class: "who app-name" },
          appMark(r.id),
          h("bdi", null, r.name),
        ),
        appStatus(r),
        accessLine(r),
        waitingApps(t).includes(r)
          ? allowButton(r, async () => {
              void refreshWaiting();
              await loadTools();
            })
          : null,
        detail(r),
      ),
    );
    const demo = lastOverview?.demo === true;
    const connect = h(
      "button",
      {
        type: "button",
        class: "btn primary",
        disabled: demo ? "" : null,
        title: demo
          ? "Not available in the demo"
          : "Add Memoir to every supported app found on this computer",
        onclick: async () => {
          connect.disabled = true;
          try {
            lastConnect = await call("/api/connect");
            await loadTools();
            say(
              lastConnect.ok
                ? "Connected. Restart the apps named below."
                : "Some apps could not be connected. Details below.",
              lastConnect.ok ? "done" : "error",
            );
          } catch (error) {
            say(errorText(error), "error");
            connect.disabled = false;
          }
        },
      },
      icon("plug"),
      "Connect apps",
    );
    const connectOut = lastConnect
      ? h(
          "pre",
          { class: "path-text", tabindex: "0" },
          lastConnect.lines.join("\n"),
        )
      : null;
    fill(
      main,
      notice,
      h(
        "div",
        { class: "page-head" },
        h("h1", { class: "pane-title page-title" }, "Apps"),
        connect,
      ),
      demo
        ? h(
            "p",
            { class: "muted" },
            "Connect apps is turned off in the demo. These apps are examples.",
          )
        : null,
      connectOut,
      toolsError(t.error),
      h("ul", { class: "app-list", "aria-label": "Apps" }, rows),
      h("div", { class: "tools-actions" }, open),
      pathBox,
    );
  }

  // ---------- start ----------

  function readSession() {
    try {
      return sessionStorage.getItem(SESSION_KEY);
    } catch {
      return null;
    }
  }

  function saveSession(value) {
    try {
      sessionStorage.setItem(SESSION_KEY, value);
    } catch {
      // The page still works until it is reloaded.
    }
  }

  async function start() {
    document.body.append(
      h(
        "header",
        { class: "topbar" },
        h(
          "span",
          { class: "brand" },
          h("img", { class: "brand-mark", src: "/favicon.svg", alt: "" }),
          "Memoir",
        ),
        h("nav", { class: "tabs", "aria-label": "Views" }, Object.values(tabs)),
        h("div", { class: "sidebar-foot" }, settingsTab, updateLine, facts),
      ),
      main,
      live,
      dialog.node,
    );
    const match = /^#t=([A-Za-z0-9_-]{16,128})$/.exec(location.hash);
    const startView = viewForHash(location.hash);
    // Clear the one-time token from the address bar before anything else.
    if (match) history.replaceState(null, "", location.pathname);
    session = readSession();
    if (match) {
      try {
        const result = await call("/api/session", { token: match[1] });
        session = result.session;
        saveSession(session);
      } catch {
        if (closed) return;
        if (!session) return stop("This link was already used.");
      }
    }
    if (!session)
      return stop("Open Memoir with the link that memoir ui prints.");
    fill(
      main,
      h(
        "div",
        { class: "skeleton", "aria-hidden": "true" },
        Array.from({ length: 7 }, () => h("span")),
      ),
    );
    try {
      const overview = await refreshOverview(false);
      scheduleVersionCheck();
      const initialView =
        startView ??
        (globalThis.MemoirAsk
          ? "ask"
          : overview.held > 0
            ? "review"
            : "memories");
      if (initialView !== "review") void refreshWaiting();
      await show(initialView, false);
      if (view !== "ask") main.classList.add("arrived");
    } catch (error) {
      if (!closed) say(errorText(error), "error");
    }
  }

  void start();
})();
