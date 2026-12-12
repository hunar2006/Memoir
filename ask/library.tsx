import {
  createLibrary,
  createParser,
  defineComponent,
  type ElementNode,
} from "@openuidev/react-lang";
import { z } from "zod/v4";
import { useAsk, type Props } from "./context";

const short = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s));
const project = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const since = short(40).optional();
const optionalScope = { project: project.optional() };

function Card({ name, values }: { name: string; values: Props }) {
  const ctx = useAsk();
  return (
    <div
      data-ask-card={name}
      data-ask-project={
        typeof values.project === "string" ? values.project : undefined
      }
    >
      {ctx.renderCard(name, values)}
    </div>
  );
}

function card<T extends z.ZodRawShape>(
  name: string,
  shape: T,
  description: string,
) {
  const props = z.object(shape);
  return defineComponent({
    name,
    props,
    description,
    component: ({ props: values }) => {
      const checked = props.safeParse(withoutNulls(values as Props));
      return checked.success ? (
        <Card name={name} values={checked.data} />
      ) : (
        <Missing />
      );
    },
  });
}
function withoutNulls(values: Props) {
  return Object.fromEntries(
    Object.entries(values).filter(([, v]) => v != null),
  );
}

export function Missing() {
  return (
    <p className="ask-empty" role="status">
      Nothing found. Try another question.
    </p>
  );
}
const stat = card(
  "Stat",
  {
    label: short(32),
    refName: z.enum(["projects", "memories", "flagged", "held", "tools"]),
  },
  "One live count by name",
);
const stats = defineComponent({
  name: "Stats",
  props: z.object({ items: z.array(stat.ref).min(1).max(5) }),
  description: "A row of live counts",
  component: ({ props, renderNode }) => (
    <div className="ask-stats">{renderNode(props.items)}</div>
  ),
});
const blocks = [
  card(
    "ProjectOverview",
    { project },
    "Brief, rules, handoff and writers for a project",
  ),
  card(
    "ChangesSince",
    { since: short(40), ...optionalScope },
    "Recent changes grouped by project and tool. Use 7d for this week",
  ),
  card("ReviewQueue", optionalScope, "Flagged or held notes to check"),
  card(
    "DecisionTimeline",
    { project, since },
    "Decisions and what replaced them",
  ),
  card("DuplicatePairs", optionalScope, "Similar notes to merge"),
  card(
    "HandoffCard",
    { project, branch: short(160).optional() },
    "Where a project left off, next steps",
  ),
  card("InstructionList", { project }, "Rules and tool suggestions"),
  card("ToolStatus", {}, "Connected tools, access and setup"),
  card("Projects", {}, "All projects with briefs"),
  card(
    "MemoryList",
    {
      query: short(180).optional(),
      ...optionalScope,
      tags: z.array(short(32)).max(10).optional(),
      writer: short(40).optional(),
      status: z.enum(["active", "flagged"]).optional(),
      since,
      limit: z.number().int().min(1).max(50).optional(),
    },
    "Search matching notes. Use null for skipped arguments",
  ),
  card(
    "MemoryCard",
    { id: z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/) },
    "A full note using its supplied id",
  ),
  card(
    "ProposedNote",
    { project, text: z.string().trim().min(1).max(1500) },
    "Editable draft only on explicit request",
  ),
  card(
    "ProposedRule",
    { project, text: z.string().trim().min(1).max(1500) },
    "Draft a project rule on request",
  ),
  card("Summary", { text: short(300) }, "One short lead in, no note content"),
  card(
    "FollowUps",
    { questions: z.array(short(100)).min(1).max(4) },
    "Related questions",
  ),
  stat,
  stats,
];
const [first, second, ...rest] = blocks.map((b) => b.ref);
const screen = defineComponent({
  name: "Screen",
  props: z.object({
    title: short(76),
    children: z
      .array(z.union([first, second, ...rest]))
      .min(1)
      .max(6),
  }),
  description: "One screen. Most answers need only one child.",
  component: ({ props, renderNode }) => (
    <section className="ask-screen" aria-label="Answer">
      <h1>{props.title}</h1>
      {renderNode(props.children)}
    </section>
  ),
});
export const library = createLibrary({
  components: [screen, ...blocks],
  root: "Screen",
});
export function prompt() {
  return library.prompt({
    toolCalls: false,
    bindings: false,
    builtinFunctions: false,
    preamble: "Select the right Memoir screen. Output only OpenUI Lang.",
    additionalRules: [
      "Use only root = Screen(title, [component calls]) or root first with references to later statements. No other syntax. Do not use functions, actions or bindings.",
      "Prefer one relevant data component. Never write a saved note in a text property. Use project slugs exactly. Do not invent ids, counts or facts. Only draft when explicitly asked. Use plain short titles. Never include parameter names or colons. Do not select a MemoryCard unless the user asked for one specific note.",
      "Use ReviewQueue for flags, HandoffCard to resume work, ProjectOverview for a project, InstructionList for rules, DecisionTimeline for past choices, ToolStatus for setup. ChangesSince takes a time first: today, 24h, 7d, 30d.",
    ],
    examples: [
      'root = Screen("Your projects", [Projects()])',
      'root = Screen("Project brief", [ProjectOverview("atlas")])',
      'root = Screen("Pick up where you left off", [HandoffCard("atlas")])',
      'root = Screen("Rules and suggestions", [InstructionList("atlas")])',
      'root = Screen("Flagged notes", [ReviewQueue()])',
      'root = Screen("Items to review", [ReviewQueue("atlas")])',
      'root = Screen("Similar notes", [DuplicatePairs("atlas")])',
      'root = Screen("Tool access and setup", [ToolStatus()])',
      'root = Screen("Today", [ChangesSince("today", "atlas")])',
      'root = Screen("Recent changes", [ChangesSince("7d")])',
      'root = Screen("Decisions", [DecisionTimeline("atlas")])',
      'root = Screen("Notes about color", [MemoryList("color", "atlas")])',
    ],
  });
}

const parser = createParser(library.toJSONSchema(), library.root);
const allowed = new Set(Object.keys(library.components));
const quoted = /"(?:[^"\\]|\\.)*"/gu;

// Keep the accepted language a bounded tree. No tool calls, state, cycles,
// repeated references or executable expressions can reach the renderer.
function bounded(source: string) {
  // The Renderer unwraps OpenUI message sections before it parses Lang, even
  // inside quoted text. Only accept a single raw program.
  if (source.length > 12000 || source.includes("]]>")) return false;
  const tokens = source.replace(quoted, '""');
  if (
    /[^a-zA-Z0-9_"=(),\s[\]]/u.test(tokens) ||
    !/^root\s*=\s*Screen\s*\(/u.test(tokens)
  )
    return false;
  const ids = new Set<string>();
  let depth = 0,
    calls = 0;
  for (const match of tokens.matchAll(/[A-Za-z_]\w*|[()[\]]/gu)) {
    const word = match[0];
    if (word === "(" || word === "[") {
      if (++depth > 7) return false;
    } else if (word === ")" || word === "]") {
      if (--depth < 0) return false;
    } else if (allowed.has(word)) {
      if (++calls > 14) return false;
    } else if (word !== "null") {
      if (
        !/^[a-z][a-zA-Z0-9_]{0,30}$/u.test(word) ||
        ["constructor", "prototype", "toString", "valueOf"].includes(word)
      )
        return false;
      const isDefinition = /^\s*=/u.test(
        tokens.slice(match.index! + word.length),
      );
      const key = (isDefinition ? "def" : "use") + word;
      if (ids.has(key) || ids.size > 32) return false;
      ids.add(key);
    }
  }
  return depth === 0;
}
function valid(node: ElementNode, depth = 0): boolean {
  if (
    !node ||
    node.type !== "element" ||
    !allowed.has(node.typeName) ||
    depth > 2
  )
    return false;
  const { typeName: name, props } = node;
  if (name === "Screen" || name === "Stats") {
    const items = name === "Screen" ? props.children : props.items;
    return (
      (name !== "Screen" ||
        (depth === 0 && short(76).safeParse(props.title).success)) &&
      Array.isArray(items) &&
      items.length > 0 &&
      items.length <= (name === "Screen" ? 6 : 5) &&
      items.every(
        (item) =>
          item &&
          (name !== "Stats" || item.typeName === "Stat") &&
          valid(item, depth + 1),
      )
    );
  }
  return (library.components[name].props as z.ZodObject).safeParse(
    withoutNulls(props),
  ).success;
}
export function parseScreen(source: string, streaming = false) {
  try {
    const text = source
      .trim()
      .replace(/^```(?:openui(?:-lang)?)?\s*/iu, "")
      .replace(/```$/u, "")
      .trim();
    if (!bounded(text)) return null;
    const {
      root,
      meta,
      queryStatements,
      mutationStatements,
      stateDeclarations,
    } = parser.parse(text);
    if (
      !root ||
      root.typeName !== "Screen" ||
      meta.incomplete ||
      meta.errors.length ||
      meta.orphaned.length ||
      (!streaming && meta.unresolved.length) ||
      queryStatements.length ||
      mutationStatements.length ||
      Object.keys(stateDeclarations).length ||
      !valid(root)
    )
      return null;
    return { text, root };
  } catch {
    return null;
  }
}
