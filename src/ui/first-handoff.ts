// D-126: the two prompts for a first handoff. Setup prints them and Home shows them,
// so both come from here and read the same. No Node imports: the Home bundle uses it too.

export const SAVE_PROMPT =
  "Save a Memoir handoff for this project: what we did, what we decided and what comes next.";
export const CONTINUE_PROMPT =
  "Pick up where I left off, using my Memoir handoff for this project.";

export interface FirstHandoffStep {
  /** "1. In Claude Code, say:" */
  readonly lead: string;
  readonly prompt: string;
}

/** Save in the first app, continue in the second, or in a new chat when there is only one. */
export function firstHandoffSteps(apps: readonly string[]): FirstHandoffStep[] {
  const [first, second] = apps;
  if (first === undefined) return [];
  return [
    { lead: `1. In ${first}, say:`, prompt: SAVE_PROMPT },
    {
      lead: `2. In ${second ?? `a new ${first} chat`}, say:`,
      prompt: CONTINUE_PROMPT,
    },
  ];
}

export function firstHandoffLines(apps: readonly string[]): string[] {
  return firstHandoffSteps(apps).map((s) => `${s.lead} ${s.prompt}`);
}
