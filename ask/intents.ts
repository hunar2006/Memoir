export type Destination = {
  name: string;
  props: Record<string, unknown>;
  title: string;
};

export function detectProject(question: string, projects: string[]) {
  const words =
    " " +
    question
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim() +
    " ";
  return [...projects]
    .sort((a, b) => b.length - a.length)
    .find((slug) => words.includes(" " + slug.replaceAll("-", " ") + " "));
}

/**
 * Screens a typed question opens locally, without a model request, when intent() picks
 * them. These were right on the development questions (36 of 40 with them
 * local versus 33 of 40 all model, and about a third fewer model requests).
 */
const LOCAL_SCREENS = new Set([
  "Projects",
  "ReviewQueue",
  "DecisionTimeline",
  "DuplicatePairs",
  "HandoffCard",
  "MemoryList",
]);

/** True when a typed question needs no model: its local destination is reliable. */
export function answersLocally(destination: Destination | null): boolean {
  return destination !== null && LOCAL_SCREENS.has(destination.name);
}

// Words that ask about a decision without naming its topic.
const DECISION_WORDS =
  /\b(?:why|what|which|when|how|who|did|do|does|have|has|was|were|is|are|we|i|you|us|our|my|the|a|an|to|use|using|made|make|all|any|show|list|me|find|decisions?|decide\w*|chose|choose|choices?)\b/gu;

export function isFreeQuestion(text: string, fallback: Destination | null) {
  if (fallback && fallback.name !== "ProjectOverview") return false;
  // A provider might normally render a draft. Keep explicit requests out
  // of search even if the provider fails before it produces a screen.
  const request = text
    .replace(/\bi[\u2019\x27]d\b/giu, "I would")
    .replace(/[\p{P}\s]+/gu, " ")
    .trim()
    .replace(
      /^(?:(?:please|(?:can|could|would|will) you|help (?:me|us)(?: to)?|i would like (?:you )?to|i (?:need|want) (?:you )?to)\s+)+/iu,
      "",
    );
  if (
    /^(?:draft|write|compose|save|record|create|remember|add|make|propose|edit|delete|remove)\b/iu.test(
      request,
    )
  )
    return false;
  // ProjectOverview is also the general fallback for *any* mention of a
  // project. Only reject explicit navigation here, regardless of word order
  // in a content question. The rendered destination is checked separately.
  return (
    !fallback || !/^(?:show|open|go to|take me to|switch to)\b/iu.test(request)
  );
}

export function intent(
  question: string,
  projects: string[],
  recentProject?: string,
): Destination | null {
  const named = detectProject(question, projects);
  const resuming =
    /\b(handoff|left off|leave off|next|resume|pick up|continue)\b/.test(
      question.toLowerCase(),
    );
  // "Where did I leave off?" with no project named means the one used last.
  const project = named ?? (resuming ? recentProject : undefined);
  const props = project ? { project } : {};
  const q = question.toLowerCase();
  const screen = (name: string, title: string, extra = {}) => ({
    name,
    title,
    props: { ...props, ...extra },
  });
  if (/\b(flag\w*|held|review|suspicious|warnings?)\b/.test(q))
    return screen("ReviewQueue", "Needs your attention");
  if (/\b(duplicates?|similar|overlap\w*|merge)\b/.test(q))
    return screen("DuplicatePairs", "Similar notes");
  // Identify the object of the request independently of where the user
  // mentions the notes. "Saved in Memoir" alone is not a setup request.
  const database =
    /\b(databases?|\w*db|sql(?: server)?|postgres(?:ql)?|mysql|sqlite|redis)\b/;
  const setup = /\b(?:set up|setup)\s+(.+)/.exec(q)?.[1] ?? "";
  // In "connect with my Memoir credentials to Postgres", the credentials
  // describe how to connect. They don't identify the endpoint.
  const connection =
    /\bconnect(?:s|ed|ing|ions?)?\b.*?\b(?:to|with)\s+(.+)/.exec(
      q.replace(/\bwith\s+(?:(?:the|my|our|memoir)\s+)*credentials?\b/g, ""),
    )?.[1];
  const memoir =
    /^(?:(?:the|my|our)\s+)?memoir\b(?!\s+(?:notes?|credentials?|instructions?)\b)/;
  const [subject, target] = setup.split(
    /\s+(?:to work with|for use with|to use|with|for|to|in|using)\s+/,
    2,
  );
  const appSetup =
    /\bmemoir (?:mcp )?connections?\b/.test(q) ||
    memoir.test(connection ?? "") ||
    memoir.test(setup) ||
    (!database.test(subject ?? "") && memoir.test(target ?? ""));
  // A failed connection to a named service is a note topic. Keep a bare
  // "Why can't I connect?" available for help connecting Memoir.
  const connectionProblem =
    connection !== undefined &&
    /\b(fail\w*|error\w*|broken|refused|timed? out|timeout\w*|can['’]t|cannot|couldn['’]t|unable to)\b/.test(
      q,
    );
  if (
    /\b(set up|setup|connect\w*|access|permissions?|tools?|apps?)\b/.test(q) &&
    (appSetup || (!database.test(q) && !connectionProblem)) &&
    !/\b(rules?|suggestions?)\b/.test(q)
  )
    return screen("ToolStatus", "Apps and access");
  if (/\b(decisions?|decide\w*|chose|choose|choices?)\b/.test(q)) {
    if (project) return screen("DecisionTimeline", "Decisions in " + project);
    const query =
      (q.split(/\b(?:about|on|for)\b/).at(1) ?? q.replace(DECISION_WORDS, " "))
        .replace(/[?.!]+$/u, "")
        .replace(/\s+/gu, " ")
        .trim() || undefined;
    return screen("MemoryList", "Decisions", {
      tags: ["decision"],
      query,
      widen: true,
    });
  }
  if (project && resuming) return screen("HandoffCard", "Continue " + project);
  if (project && /\b(rules?|instructions?|suggestions?)\b/.test(q))
    return screen("InstructionList", "Rules in " + project);
  if (/\b(week|today|yesterday|recent\w*|changed|changes|updates?)\b/.test(q)) {
    const since = q.includes("today")
      ? "today"
      : q.includes("yesterday")
        ? "yesterday"
        : "7d";
    return screen("ChangesSince", "Recent changes", { since });
  }
  if (project) return screen("ProjectOverview", project);
  if (/\bprojects\b/.test(q)) return screen("Projects", "Your projects");
  return null;
}
