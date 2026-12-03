// Confirms node:sqlite ships FTS5 and bm25 on every CI runner (D-26).
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

it("node:sqlite supports an FTS5 table ranked by bm25", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE notes USING fts5(content, tags)");
    const insert = db.prepare(
      "INSERT INTO notes (rowid, content, tags) VALUES (?, ?, ?)",
    );
    insert.run(1, "Prefers pnpm over npm in every repo.", "preference tooling");
    insert.run(
      2,
      "Uses pnpm. Always pnpm, never npm, for pnpm workspaces.",
      "tooling",
    );
    insert.run(3, "Answers in French.", "preference");

    const rows = db
      .prepare(
        "SELECT rowid AS id, bm25(notes) AS rank FROM notes WHERE notes MATCH ? ORDER BY rank",
      )
      .all('"pnpm"') as { id: number; rank: number }[];

    expect(rows.map((r) => r.id)).toEqual([2, 1]);
    // bm25 returns negative scores where lower means a better match.
    expect(rows[0].rank).toBeLessThan(rows[1].rank);
    expect(rows[1].rank).toBeLessThan(0);
  } finally {
    db.close();
  }
});
