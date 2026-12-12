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

export function intent(
  question: string,
  projects: string[],
): Destination | null {
  const project = detectProject(question, projects);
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
  if (
    /\b(set up|setup|connect\w*|access|permissions?|tools?)\b/.test(q) &&
    !/\b(rules?|suggestions?)\b/.test(q)
  )
    return screen("ToolStatus", "Tools and access");
  if (/\b(decisions?|decide\w*|chose|choose|choices?)\b/.test(q)) {
    if (project) return screen("DecisionTimeline", "Decisions in " + project);
    const query = q
      .split(/\b(?:about|on|for)\b/)
      .at(1)
      ?.trim();
    return screen("MemoryList", "Decisions", { tags: ["decision"], query });
  }
  if (project && /\b(handoff|left off|next|resume|pick up)\b/.test(q))
    return screen("HandoffCard", "Continue " + project);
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
