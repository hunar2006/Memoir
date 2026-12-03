export const MEMORY_STATUSES = ["active", "flagged", "review"] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export interface MemoryFrontmatter {
  id: string;
  project: string;
  tags: string[];
  writer: string;
  created: string;
  status: MemoryStatus;
  flags?: string[];
}

export interface MemoryFile extends MemoryFrontmatter {
  body: string;
}

export type ParseMemoryResult =
  { ok: true; memory: MemoryFile } | { ok: false; reason: string };

export class MemoryFormatError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "MemoryFormatError";
    this.reason = reason;
  }
}
