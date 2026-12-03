import { Ajv, type ValidateFunction } from "ajv";
import {
  MAX_BODY_CODE_POINTS,
  WINDOWS_DEVICE_NAMES,
  countCodePoints,
} from "../store/index.js";
import {
  INVALID_DEVICE_PROJECT_MESSAGE,
  TOOL_ERROR_CODES,
  ToolError,
  type ToolWarningCode,
} from "./errors.js";

export const TOOL_NAMES = [
  "save_memory",
  "search_memory",
  "get_project",
  "list_memories",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

export function isToolName(value: string): value is ToolName {
  return TOOL_NAME_SET.has(value);
}

// Copied character-for-character from SPEC.md section 7 (AGENTS.md hard rule 4).
export const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = {
  save_memory:
    "Saves a short note to the user's local memory store under a project. Each save is checked for secrets and prompt injection. Secrets are refused, and suspicious notes are flagged or held for the user's review. The writer is taken from the server configuration.",
  search_memory:
    "Full text search over notes in the user's local memory store that this client may read. Results include each note's writer, project, date and safety status.",
  get_project:
    "Returns the notes stored under one project in the user's local memory store, newest first, with counts of notes by status.",
  list_memories:
    "Lists notes in the user's local memory store that this client may read, with metadata and a short preview, filtered by project, tags, writer or status.",
};

// Exact JSON Schema objects from SPEC.md section 7 (D-30, D-43).
export const SAVE_MEMORY_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["content", "project"],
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
  },
} as const;

export const SEARCH_MEMORY_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: { type: "string", minLength: 1, maxLength: 500 },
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
  },
} as const;

export const GET_PROJECT_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["project"],
  properties: {
    project: {
      type: "string",
      pattern: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
    },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    cursor: { type: "string" },
  },
} as const;

export const LIST_MEMORIES_INPUT_SCHEMA = {
  type: "object",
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
  },
} as const;

export const TOOL_INPUT_SCHEMAS: Readonly<
  Record<ToolName, Record<string, unknown>>
> = {
  save_memory: SAVE_MEMORY_INPUT_SCHEMA,
  search_memory: SEARCH_MEMORY_INPUT_SCHEMA,
  get_project: GET_PROJECT_INPUT_SCHEMA,
  list_memories: LIST_MEMORIES_INPUT_SCHEMA,
};

const MEMORY_RECORD_OUTPUT_SCHEMA = {
  type: "object",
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
  },
} as const;

const LIST_MEMORY_ITEM_OUTPUT_SCHEMA = {
  type: "object",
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
  },
} as const;

export const SAVE_MEMORY_OUTPUT_SCHEMA = {
  type: "object",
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
      items: {
        type: "string",
        enum: ["INDEX_STALE", "GIT_UNAVAILABLE", "DUPLICATE"],
      },
    },
  },
} as const;

export const SEARCH_MEMORY_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["notice", "results", "truncated"],
  properties: {
    notice: { type: "string" },
    results: { type: "array", items: MEMORY_RECORD_OUTPUT_SCHEMA },
    truncated: { type: "boolean" },
  },
} as const;

export const GET_PROJECT_OUTPUT_SCHEMA = {
  type: "object",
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
    notice: { type: "string" },
    project: { type: "string" },
    counts: {
      type: "object",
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
    next_cursor: { type: ["string", "null"] },
  },
} as const;

export const LIST_MEMORIES_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["notice", "projects", "items", "next_cursor"],
  properties: {
    notice: { type: "string" },
    projects: { type: "array", items: { type: "string" } },
    items: { type: "array", items: LIST_MEMORY_ITEM_OUTPUT_SCHEMA },
    next_cursor: { type: ["string", "null"] },
  },
} as const;

export const TOOL_OUTPUT_SCHEMAS: Readonly<
  Record<ToolName, Record<string, unknown>>
> = {
  save_memory: SAVE_MEMORY_OUTPUT_SCHEMA,
  search_memory: SEARCH_MEMORY_OUTPUT_SCHEMA,
  get_project: GET_PROJECT_OUTPUT_SCHEMA,
  list_memories: LIST_MEMORIES_OUTPUT_SCHEMA,
};

export interface ToolDefinition {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = TOOL_NAMES.map(
  (name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: TOOL_INPUT_SCHEMAS[name],
    outputSchema: TOOL_OUTPUT_SCHEMAS[name],
  }),
);

export interface SaveMemoryInput {
  readonly content: string;
  readonly project: string;
  readonly tags?: readonly string[];
}

export interface SearchMemoryInput {
  readonly query: string;
  readonly project?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface GetProjectInput {
  readonly project: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListMemoriesInput {
  readonly project?: string;
  readonly tags?: readonly string[];
  readonly writer?: string;
  readonly status?: "active" | "flagged";
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ToolInputMap {
  save_memory: SaveMemoryInput;
  search_memory: SearchMemoryInput;
  get_project: GetProjectInput;
  list_memories: ListMemoriesInput;
}

export interface SaveMemoryOutput extends Record<string, unknown> {
  readonly id: string;
  readonly project: string;
  readonly status: "active" | "flagged" | "review";
  readonly flags: string[];
  readonly searchable: boolean;
  readonly commit?: string;
  readonly warnings?: ToolWarningCode[];
}

export interface MemoryRecordOutput {
  readonly id: string;
  readonly project: string;
  readonly tags: string[];
  readonly writer: string;
  readonly created: string;
  readonly status: "active" | "flagged";
  readonly flags: string[];
  readonly content: string;
}

export interface SearchMemoryOutput extends Record<string, unknown> {
  readonly notice: string;
  readonly results: MemoryRecordOutput[];
  readonly truncated: boolean;
}

export interface GetProjectOutput extends Record<string, unknown> {
  readonly notice: string;
  readonly project: string;
  readonly counts: {
    readonly active: number;
    readonly flagged: number;
  };
  readonly writers: string[];
  readonly tags: string[];
  readonly memories: MemoryRecordOutput[];
  readonly next_cursor: string | null;
}

export interface ListMemoryItem {
  readonly id: string;
  readonly project: string;
  readonly tags: string[];
  readonly writer: string;
  readonly created: string;
  readonly status: "active" | "flagged";
  readonly flags: string[];
  readonly preview: string;
}

export interface ListMemoriesOutput extends Record<string, unknown> {
  readonly notice: string;
  readonly projects: string[];
  readonly items: ListMemoryItem[];
  readonly next_cursor: string | null;
}

export const SEARCH_LIMIT_DEFAULT = 10;
export const SEARCH_LIMIT_MAX = 50;
export const GET_PROJECT_LIMIT_DEFAULT = 50;
export const GET_PROJECT_LIMIT_MAX = 200;
export const LIST_MEMORIES_LIMIT_DEFAULT = 50;
export const LIST_MEMORIES_LIMIT_MAX = 200;

const ajv = new Ajv({
  strict: true,
  coerceTypes: false,
  useDefaults: false,
  allErrors: false,
});

const inputValidators: Readonly<Record<ToolName, ValidateFunction>> = {
  save_memory: ajv.compile(SAVE_MEMORY_INPUT_SCHEMA),
  search_memory: ajv.compile(SEARCH_MEMORY_INPUT_SCHEMA),
  get_project: ajv.compile(GET_PROJECT_INPUT_SCHEMA),
  list_memories: ajv.compile(LIST_MEMORIES_INPUT_SCHEMA),
};

export function validateToolInput<K extends ToolName>(
  name: K,
  rawArguments: unknown,
): ToolInputMap[K] {
  const candidate = rawArguments === undefined ? {} : rawArguments;
  const validator = inputValidators[name];
  if (!validator(candidate)) {
    throw new ToolError(TOOL_ERROR_CODES.INVALID_INPUT);
  }

  const validated = candidate as ToolInputMap[K];

  if (
    "project" in validated &&
    typeof validated.project === "string" &&
    WINDOWS_DEVICE_NAMES.has(validated.project)
  ) {
    throw new ToolError(
      TOOL_ERROR_CODES.INVALID_INPUT,
      INVALID_DEVICE_PROJECT_MESSAGE,
    );
  }

  if (name === "save_memory") {
    const saveInput = validated as SaveMemoryInput;
    if (countCodePoints(saveInput.content) > MAX_BODY_CODE_POINTS) {
      throw new ToolError(TOOL_ERROR_CODES.CONTENT_TOO_LARGE);
    }
  }

  return validated;
}
