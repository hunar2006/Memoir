import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Context } from "../../ask/context";
import { intent, isFreeQuestion } from "../../ask/intents";
import { parseScreen } from "../../ask/library";
import { App, startQuestion } from "../../ask/main";
import {
  checkedStatus,
  findRelated,
  RelatedControl,
  RelatedList,
  searchListCount,
} from "../../ask/related";

const bridge = {
  action: vi.fn(),
  api: vi.fn(),
  stream: vi.fn(),
  demo: true,
  open: vi.fn(),
  follow: vi.fn(),
  renderCard: vi.fn(),
  version: 1,
};
const bytes = 20260679;
const question = "Why did the kiln cool?";
const note = (id: string) => ({
  id,
  project: "clay",
  passage: "A vent opened.",
  flagged: false,
});

it("distinguishes a project topic from an offline draft and a project command", () => {
  const eligible = (q: string) => isFreeQuestion(q, intent(q, ["clay"]));
  expect(eligible("Why did the kiln cool in clay?")).toBe(true);
  for (const q of [
    "Show me clay",
    "Draft a note that the kiln cooled",
    "Could you please write a rule for clay?",
    "Remember the new firing schedule",
  ])
    expect(eligible(q)).toBe(false);
  expect(
    renderToStaticMarkup(
      <RelatedControl
        status={{ installed: false, bytes, removable: true }}
        busy={false}
        change={vi.fn()}
      />,
    ),
  ).toContain("Remove remaining files");
});

it("allows a leading project topic when the final screen is a plain answer", () => {
  const q = "In clay, why did the kiln cool?";
  const fallback = intent(q, ["clay"]);
  expect(fallback?.name).toBe("ProjectOverview");
  expect(isFreeQuestion(q, fallback)).toBe(true);
  const answer = parseScreen('root = Screen("Kiln", [Summary("Cool")])');
  expect(answer).not.toBeNull();
  expect(searchListCount(answer!.root, ["clay"])).toBe(1);
});

it.each([
  "Can you help me draft a note about the kiln?",
  "Please help me write a rule",
  "Please, draft a note about the kiln.",
  "Could you, please: write a note?",
  "Please\u2014help me, draft a note.",
  "I\u2019d like you to, please, write a note.",
  "I would like you to create a note about the kiln.",
])("does not start a related lookup offline for %s", (q) => {
  const fallback = intent(q, []);
  expect(fallback).toBeNull();
  const lists = isFreeQuestion(q, fallback)
    ? searchListCount(undefined, [])
    : 0;
  expect(lists).toBe(0);
});

it("requires a valid size for consent and keeps an installed model removable", () => {
  for (const bytes of [0, -1, NaN, 1.5]) {
    expect(() => checkedStatus({ installed: false, bytes })).toThrow();
    expect(checkedStatus({ installed: true, bytes }).installed).toBe(true);
  }
});

it("puts the opt-in on Settings only and shows the exact download before the action", () => {
  const settings = renderToStaticMarkup(
    <App bridge={{ ...bridge, screen: "settings" }} version={1} />,
  );
  expect(settings).toContain("Related notes on Home");
  expect(settings).toContain("only on this computer");
  expect(settings).not.toContain("Download and turn on");
  for (const screen of [undefined, "projects"] as const) {
    expect(
      renderToStaticMarkup(<App bridge={{ ...bridge, screen }} version={1} />),
    ).not.toContain("Related notes on Home");
  }
  const change = vi.fn();
  const control = (installed: boolean) =>
    renderToStaticMarkup(
      <RelatedControl
        status={{ installed, bytes }}
        busy={false}
        change={change}
      />,
    );
  const off = control(false);
  expect(off).toContain("Off.");
  expect(off).toContain(bytes.toLocaleString() + " bytes");
  expect(off.indexOf("Download and turn on")).toBeGreaterThan(
    off.indexOf(" bytes"),
  );
  expect(control(true)).toContain("Remove model");
  expect(control(true)).not.toContain("Download and turn on");
  expect(change).not.toHaveBeenCalled();
});

it.each([
  "Projects()",
  'ProjectOverview("clay")',
  'HandoffCard("clay")',
  "ReviewQueue()",
  'ChangesSince("today")',
  'DecisionTimeline("clay")',
  'InstructionList("clay")',
  "ToolStatus()",
  "DuplicatePairs()",
  "MemoryList()",
  'MemoryList("kiln","clay")',
  'MemoryList("kiln",null,["decision"])',
  'MemoryList("kiln",null,null,"user")',
  'MemoryList("kiln",null,null,null,"flagged")',
  'MemoryList("kiln",null,null,null,null,"today")',
  'MemoryList("project:clay")',
])("suppresses suggestions on a provider screen containing %s", (command) => {
  const parsed = parseScreen(
    'root = Screen("Notes", [MemoryList("kiln"), a])\na = ' + command,
  );
  expect(parsed).not.toBeNull();
  expect(searchListCount(parsed!.root, [])).toBe(0);
});

it("counts every preview list and provider word list before requesting suggestions", () => {
  expect(searchListCount(undefined, [])).toBe(1);
  const parsed = parseScreen(
    'root = Screen("Notes", [Summary("Notes"), MemoryList("kiln"), MemoryList("vent")])',
  );
  expect(searchListCount(parsed!.root, ["clay", "glaze"])).toBe(4);
});

it("sends word result exclusions only to local search and shows up to three new notes", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce({ text: "preview", query: "kiln", projects: [] })
    .mockResolvedValueOnce({ installed: true, bytes })
    .mockResolvedValueOnce({ items: ["b", "c", "c", "d", "e", "f"].map(note) });
  const stream = vi.fn();
  const { signal } = new AbortController();
  const lookup = startQuestion(
    { ...bridge, api, stream },
    question,
    "v1",
    signal,
    vi.fn(),
    "stream",
  );
  expect(await lookup.preview).toBe("preview");
  const items = await findRelated(api, question, ["a", "b"], signal);
  expect(api).toHaveBeenLastCalledWith(
    "/api/related/find",
    { question, exclude: ["a", "b"] },
    signal,
  );
  expect(items.map(({ id }) => id)).toEqual(["c", "d", "e"]);
  expect(stream).toHaveBeenCalledExactlyOnceWith(
    { question, revision: "v1" },
    signal,
  );
});

it("does not search or install while off, on a status failure or after cancellation", async () => {
  for (const state of ["off", "error", "cancel"]) {
    const controller = new AbortController();
    const api = vi.fn(async () => {
      if (state === "error") throw new Error();
      if (state === "cancel") controller.abort();
      return { installed: state !== "off", bytes };
    });
    expect(
      await findRelated(api as never, question, [], controller.signal),
    ).toEqual([]);
    expect(api).toHaveBeenCalledExactlyOnceWith(
      "/api/related/status",
      {},
      controller.signal,
    );
  }
});

it("omits failed lookups and renders passages as inert, visibly flagged text", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce({ installed: true, bytes })
    .mockRejectedValueOnce(new Error());
  const items = await findRelated(
    api,
    question,
    [],
    new AbortController().signal,
  );
  const render = (results: typeof items) =>
    renderToStaticMarkup(
      <Context.Provider value={bridge}>
        <RelatedList items={results} />
      </Context.Provider>,
    );
  expect(render(items)).toBe("");
  const html = render([
    {
      ...note("c"),
      passage: "<img src=x>\u202eOpen. Full sentence.",
      flagged: true,
    },
  ]);
  expect(html).toContain(
    "Might be related. These may not answer your question.",
  );
  expect(html).toContain("untrusted text");
  expect(html).toContain("Flagged");
  expect(html).toContain("Open. Full sentence.");
  expect(html).toContain("Hidden character");
  expect(html).not.toMatch(/<img|\u202e/u);
});
