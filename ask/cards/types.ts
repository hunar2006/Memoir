export type AskActionKind =
  | "approve"
  | "reject"
  | "edit"
  | "delete"
  | "confirm"
  | "pin"
  | "fine"
  | "merge"
  | "add"
  | "instruct";

export interface AskActionArgs {
  id?: string;
  otherId?: string;
  project?: string;
  text?: string;
}

export interface AskContextValue {
  api: <T = unknown>(
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<T>;
  action: (kind: AskActionKind, args: AskActionArgs) => void;
  open: (name: string, props: Record<string, unknown>) => void;
  version: number;
}

export interface TextSegment {
  readonly text: string;
  readonly hidden: boolean;
}

export type IndexState =
  "ready" | "not built yet" | "missing" | "needs rebuild";

export interface OverviewResponse {
  readonly store: string;
  readonly active: number | null;
  readonly flagged: number | null;
  readonly held: number;
  readonly index: IndexState;
  readonly git: "on" | "no repository yet" | "git not found";
}

export interface NoteSummary {
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: string;
  readonly labels: readonly string[];
  readonly firstLine: readonly TextSegment[];
  readonly reason: string | null;
}

/** Links into the T3 Code app; absent when it is not set up here. */
export interface T3Links {
  readonly thread?: string;
  readonly continue?: string;
  readonly repo?: string;
}

export interface NoteDetail {
  readonly git_branch?: string;
  readonly t3?: T3Links;
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: string;
  readonly labels: readonly string[];
  readonly tags: readonly string[];
  readonly why: readonly {
    readonly label: string;
    readonly sentence: string;
  }[];
  readonly path: string;
  readonly body: readonly TextSegment[];
  readonly bytes: number;
  readonly lines: number;
  readonly bodySha256: string;
  readonly model: string | null;
}

export interface MemoriesResponse {
  readonly index: IndexState;
  readonly items: readonly NoteSummary[];
  readonly nextCursor: string | null;
  readonly projects: readonly string[];
  readonly writers: readonly string[];
  readonly tags: readonly string[];
  readonly total: number;
}

export interface HeldResponse {
  readonly items: readonly NoteSummary[];
  readonly leftInPlace: readonly {
    readonly path: string;
    readonly reason: "review" | "secret";
    readonly why: readonly string[];
    readonly fix: string;
  }[];
  readonly total?: number;
  readonly nextOffset?: number | null;
}

export interface ProjectInstructionRow {
  readonly id: string;
  readonly text: string;
  readonly writer: string;
  readonly flagged: boolean;
  readonly confirmed: boolean;
  readonly bodySha256: string;
}

export interface ProjectRow {
  readonly project: string;
  readonly active: number;
  readonly flagged: number;
  readonly writers: readonly string[];
  readonly lastWrite: string | null;
  readonly brief: string | null;
  readonly briefFlagged: boolean;
  readonly instructions: readonly ProjectInstructionRow[];
}

export interface ProjectsResponse {
  readonly items: readonly ProjectRow[];
  readonly total?: number;
  readonly nextOffset?: number | null;
}

export interface ProjectContextResponse {
  readonly full: string;
  readonly short: string;
}

export interface DecisionItem {
  readonly flagged: boolean;
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly content: string;
  readonly supersededBy?: string;
}

export interface DecisionsResponse {
  readonly items: readonly DecisionItem[];
}

export type TimelineKind =
  "brief" | "handoff" | "decision" | "instruction" | "note";

export interface TimelineEntry {
  readonly id: string;
  readonly project: string;
  readonly created: string;
  readonly writer: string;
  readonly status: "active" | "flagged" | "review";
  readonly flags: readonly string[];
  readonly tags: readonly string[];
  readonly kind: TimelineKind;
  readonly git_branch?: string;
  readonly git_commit?: string;
  readonly summary: string;
  readonly content: string;
  readonly superseded_by?: string;
}

export interface TimelineResponse {
  readonly index: IndexState;
  readonly entries: readonly TimelineEntry[];
  readonly nextCursor: string | null;
  readonly projects: readonly string[];
  readonly filters: Readonly<Record<string, string | undefined>>;
}

export interface DuplicateCluster {
  readonly ids: readonly string[];
  readonly similarity: number;
  readonly suggestedKeepId: string;
  readonly suggestedSupersedeIds: readonly string[];
  readonly previews: Readonly<Record<string, string>>;
}

export interface QualityReport {
  readonly project: string;
  readonly scanned: number;
  readonly truncated: boolean;
  readonly duplicates: readonly DuplicateCluster[];
  readonly notes: Readonly<
    Record<string, { readonly writer: string; readonly created: string }>
  >;
}

export interface QualityResponse {
  readonly index: IndexState;
  readonly projects: readonly string[];
  readonly reports: readonly QualityReport[];
}

export interface ToolRow {
  readonly id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly configFound: boolean;
  readonly listed: boolean;
  readonly lastUsedAt: string | null;
  readonly pluginUsedAt: string | null;
  readonly status:
    "needs-ok" | "absent" | "connected" | "finish-setup" | "not-used";
  readonly read: boolean;
  readonly write: boolean;
  readonly projects: readonly string[];
}

export interface ToolsResponse {
  readonly permissionsPath: string;
  readonly error: {
    readonly code: string;
    readonly line?: number;
    readonly column?: number;
  } | null;
  readonly rows: readonly ToolRow[];
}

export type StatRefName =
  "projects" | "memories" | "flagged" | "held" | "tools";

export interface ProjectOverviewProps {
  project: string;
}

export interface MemoryListProps {
  query?: string;
  project?: string;
  tags?: string[];
  writer?: string;
  status?: "active" | "flagged";
  since?: string;
  limit?: number;
  /** When the search finds nothing, show every note that matches the other filters. */
  widen?: boolean;
}

export interface MemoryCardProps {
  id: string;
}

export interface DecisionTimelineProps {
  project: string;
  since?: string;
}

export interface ChangesSinceProps {
  since: string;
  project?: string;
}

export interface ReviewQueueProps {
  project?: string;
}

export interface InstructionListProps {
  project: string;
}

export interface DuplicatePairsProps {
  project?: string;
}

export interface HandoffCardProps {
  project: string;
  branch?: string;
}

export interface HandoffNote {
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: string;
  readonly content: string;
  readonly git_branch?: string;
  readonly git_commit?: string;
  readonly t3?: T3Links;
  readonly otherBranch: boolean;
}

export interface HandoffResponse {
  readonly index: IndexState;
  readonly handoff: HandoffNote | null;
}

export type ToolStatusProps = Record<string, never>;

export interface StatProps {
  label: string;
  refName: StatRefName;
}

export interface ProposedNoteProps {
  project: string;
  text: string;
}

export interface ProposedRuleProps {
  project: string;
  text: string;
}

export type ProjectsProps = Record<string, never>;
