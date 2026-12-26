import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Ajv, type ValidateFunction } from "ajv";
import { ToolError } from "./errors.js";
import { MEMORY_NOTICE } from "./render-memory.js";

const names = [
  "save_memory",
  "search_memory",
  "get_project",
  "list_memories",
] as const;
export type ToolName = (typeof names)[number];

export function isToolName(value: string): value is ToolName {
  return names.some((name) => name === value);
}

// Copied character-for-character from SPEC.md section 7 (AGENTS.md hard rule 4).
const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = {
  save_memory:
    "Saves a short note to the user's local memory store under a project. Each save is checked for secrets and prompt injection. Secrets are refused, and suspicious notes are saved with a visible flag. The writer is taken from the server configuration.",
  search_memory:
    "Full text search over notes in the user's local memory store that this client may read. Results include each note's writer, project, date and safety status. Long notes return the passage around the match, marked excerpt_of; ids returns chosen notes whole.",
  get_project:
    "Returns a project’s brief, branch handoff, instructions, recent notes and counts by status.",
  list_memories:
    "Lists notes in the user's local memory store that this client may read, with metadata and a short preview, filtered by project, tags, writer or status.",
};

// Exact JSON Schema objects from SPEC.md section 7 (D-30, D-43).
const SAVE_MEMORY_INPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["content"],
  properties: {
    content: { type: "string", minLength: 1 },
    project: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
    },
    tags: {
      type: "array",
      maxItems: 10,
      uniqueItems: true,
      items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
    },
    supersedes: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
      items: { type: "string", pattern: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$" },
    },
  },
};

const SEARCH_MEMORY_INPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  // Exactly one of query or ids.
  oneOf: [
    { required: ["query"], properties: { query: { type: "string" } } },
    { required: ["ids"], properties: { ids: { type: "array" } } },
  ],
  properties: {
    query: { type: "string", minLength: 1, maxLength: 500 },
    ids: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
      items: { type: "string", pattern: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$" },
    },
    project: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
    },
    tags: {
      type: "array",
      maxItems: 10,
      items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
    },
    limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
    include_superseded: { type: "boolean" },
  },
};

const GET_PROJECT_INPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    project: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
    },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    cursor: { type: "string" },
    include_superseded: { type: "boolean" },
  },
};

const LIST_MEMORIES_INPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    project: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
    },
    tags: {
      type: "array",
      maxItems: 10,
      items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
    },
    writer: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$" },
    status: { enum: ["active", "flagged"] },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    cursor: { type: "string" },
    include_superseded: { type: "boolean" },
  },
};

const TOOL_INPUT_SCHEMAS: Record<ToolName, Tool["inputSchema"]> = {
  save_memory: SAVE_MEMORY_INPUT_SCHEMA,
  search_memory: SEARCH_MEMORY_INPUT_SCHEMA,
  get_project: GET_PROJECT_INPUT_SCHEMA,
  list_memories: LIST_MEMORIES_INPUT_SCHEMA,
};

const MEMORY_RECORD_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: [
    "id",
    "project",
    "tags",
    "writer",
    "created",
    "status",
    "flags",
    "content",
  ],
  properties: {
    id: { type: "string" },
    project: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    writer: { type: "string" },
    created: { type: "string" },
    status: { type: "string", enum: ["active", "flagged"] },
    flags: { type: "array", items: { type: "string" } },
    content: { type: "string" },
    supersedes: { type: "array", items: { type: "string" } },
    superseded_by: { type: "string" },
    git_branch: { type: "string" },
    git_commit: { type: "string" },
    t3_thread: { type: "string" },
    excerpt_of: { type: "integer", minimum: 1 },
  },
};

const LIST_MEMORY_ITEM_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: [
    "id",
    "project",
    "tags",
    "writer",
    "created",
    "status",
    "flags",
    "preview",
  ],
  properties: {
    id: { type: "string" },
    project: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    writer: { type: "string" },
    created: { type: "string" },
    status: { type: "string", enum: ["active", "flagged"] },
    flags: { type: "array", items: { type: "string" } },
    preview: { type: "string" },
    supersedes: { type: "array", items: { type: "string" } },
    superseded_by: { type: "string" },
    git_branch: { type: "string" },
    git_commit: { type: "string" },
    t3_thread: { type: "string" },
  },
};

const SAVE_MEMORY_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["id", "project", "status", "flags", "searchable"],
  properties: {
    id: { type: "string" },
    project: { type: "string" },
    status: { type: "string", enum: ["active", "flagged", "review"] },
    flags: { type: "array", items: { type: "string" } },
    searchable: { type: "boolean" },
    commit: { type: "string" },
    warnings: {
      type: "array",
      minItems: 1,
      items: {
        type: "string",
        enum: [
          "INDEX_STALE",
          "GIT_UNAVAILABLE",
          "DUPLICATE",
          "SIMILAR",
          "CONFLICT",
          "LONG",
        ],
      },
    },
    similar: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: { type: "string" },
    },
    conflicts: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "reason"],
        properties: { id: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
};

const SEARCH_MEMORY_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["notice", "results", "truncated"],
  properties: {
    notice: { type: "string", const: MEMORY_NOTICE },
    results: { type: "array", items: MEMORY_RECORD_OUTPUT_SCHEMA },
    truncated: { type: "boolean" },
  },
};

const GET_PROJECT_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: [
    "notice",
    "project",
    "counts",
    "writers",
    "tags",
    "memories",
    "next_cursor",
  ],
  properties: {
    notice: { type: "string", const: MEMORY_NOTICE },
    project: { type: "string" },
    counts: {
      type: "object" as const,
      additionalProperties: false,
      required: ["active", "flagged"],
      properties: {
        active: { type: "integer", minimum: 0 },
        flagged: { type: "integer", minimum: 0 },
      },
    },
    writers: { type: "array", items: { type: "string" } },
    tags: { type: "array", items: { type: "string" } },
    memories: { type: "array", items: MEMORY_RECORD_OUTPUT_SCHEMA },
    instructions: {
      type: "array",
      items: {
        type: "object" as const,
        additionalProperties: false,
        required: [
          "kind",
          "id",
          "project",
          "content",
          "writer",
          "created",
          "status",
        ],
        properties: {
          kind: { enum: ["rule", "suggestion"] },
          id: { type: "string" },
          project: { type: "string" },
          content: { type: "string" },
          writer: { type: "string" },
          created: { type: "string" },
          status: { enum: ["active", "flagged"] },
          confirmed_by: { type: "string" },
          confirmed_at: { type: "string" },
        },
      },
    },
    handoff: {
      type: "object" as const,
      additionalProperties: false,
      required: [
        "id",
        "content",
        "writer",
        "created",
        "status",
        "other_branch",
      ],
      properties: {
        id: { type: "string" },
        content: { type: "string" },
        writer: { type: "string" },
        created: { type: "string" },
        status: { enum: ["active", "flagged"] },
        git_branch: { type: "string" },
        t3_thread: { type: "string" },
        other_branch: { type: "boolean" },
      },
    },
    brief: {
      type: "object" as const,
      additionalProperties: false,
      required: ["id", "content", "writer", "created", "status"],
      properties: {
        id: { type: "string" },
        content: { type: "string" },
        writer: { type: "string" },
        created: { type: "string" },
        status: { enum: ["active", "flagged"] },
      },
    },
    next_cursor: { type: ["string", "null"] },
  },
};

const LIST_MEMORIES_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["notice", "projects", "items", "next_cursor"],
  properties: {
    notice: { type: "string", const: MEMORY_NOTICE },
    projects: { type: "array", items: { type: "string" } },
    items: { type: "array", items: LIST_MEMORY_ITEM_OUTPUT_SCHEMA },
    next_cursor: { type: ["string", "null"] },
  },
};

const TOOL_SUCCESS_SCHEMAS: Record<ToolName, Tool["inputSchema"]> = {
  save_memory: SAVE_MEMORY_OUTPUT_SCHEMA,
  search_memory: SEARCH_MEMORY_OUTPUT_SCHEMA,
  get_project: GET_PROJECT_OUTPUT_SCHEMA,
  list_memories: LIST_MEMORIES_OUTPUT_SCHEMA,
};

const TOOL_ERROR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: {
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message"],
      properties: { code: { type: "string" }, message: { type: "string" } },
    },
  },
};

export const TOOL_DEFINITIONS: Tool[] = names.map((name) => ({
  name,
  description: TOOL_DESCRIPTIONS[name],
  inputSchema: TOOL_INPUT_SCHEMAS[name],
  outputSchema: {
    type: "object",
    anyOf: [TOOL_SUCCESS_SCHEMAS[name], TOOL_ERROR_SCHEMA],
  },
  // Hints let clients skip approval prompts for reads. Only save_memory writes, and it never overwrites.
  annotations: {
    readOnlyHint: name !== "save_memory",
    destructiveHint: false,
    idempotentHint: name !== "save_memory",
    openWorldHint: false,
  },
}));

export interface SaveMemoryInput {
  content: string;
  project: string;
  tags?: string[];
  supersedes?: string[];
}

export interface SearchMemoryInput {
  query?: string;
  ids?: string[];
  project?: string;
  tags?: string[];
  limit: number;
  include_superseded?: boolean;
}

export interface GetProjectInput {
  project: string;
  limit: number;
  cursor?: string;
  include_superseded?: boolean;
}

export interface ListMemoriesInput {
  project?: string;
  tags?: string[];
  writer?: string;
  status?: "active" | "flagged";
  limit: number;
  cursor?: string;
  include_superseded?: boolean;
}

export interface ToolInputs {
  save_memory: SaveMemoryInput;
  search_memory: SearchMemoryInput;
  get_project: GetProjectInput;
  list_memories: ListMemoriesInput;
}

const ajv = new Ajv({
  strict: true,
  coerceTypes: false,
  useDefaults: true,
  ownProperties: true,
});
const validators: { [Name in ToolName]: ValidateFunction<ToolInputs[Name]> } = {
  save_memory: ajv.compile<SaveMemoryInput>(TOOL_INPUT_SCHEMAS.save_memory),
  search_memory: ajv.compile<SearchMemoryInput>(
    TOOL_INPUT_SCHEMAS.search_memory,
  ),
  get_project: ajv.compile<GetProjectInput>(TOOL_INPUT_SCHEMAS.get_project),
  list_memories: ajv.compile<ListMemoriesInput>(
    TOOL_INPUT_SCHEMAS.list_memories,
  ),
};
const successValidators = new Map(
  names.map((name) => [name, ajv.compile(TOOL_SUCCESS_SCHEMAS[name])]),
);

export function validateToolSuccess(name: ToolName, output: unknown): void {
  if (!successValidators.get(name)!(output)) throw new ToolError("INTERNAL");
}

export function validateToolInput<K extends ToolName>(
  name: K,
  raw: unknown,
): ToolInputs[K] {
  // SPEC defaults apply only to top-level properties.
  const input =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...raw }
      : raw === undefined
        ? {}
        : raw;
  if (!validators[name](input)) throw new ToolError("INVALID_INPUT");
  return input;
}
