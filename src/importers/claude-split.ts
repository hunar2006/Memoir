// SPEC 12 item 8 (D-38): split pasted Claude memory text into one item per bullet or line.

const BULLET = /^\s*(?:[-*•]|\d+\.)(?:\s+(.*))?$/u;
const HEADING = /^\s*#{1,6}(?:\s|$)/u;

export function splitClaudeMemoryText(input: string): string[] {
  const lines = input.replace(/^﻿/u, "").replace(/\r\n?/gu, "\n").split("\n");
  const items: string[] = [];
  let bulletOpen = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || HEADING.test(line) || trimmed.endsWith(":")) {
      bulletOpen = false;
      continue;
    }
    const indented = /^\s/u.test(line);
    if (indented && bulletOpen) {
      items[items.length - 1] += `\n${trimmed}`;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      items.push((bullet[1] ?? "").trim());
      bulletOpen = true;
    } else {
      items.push(trimmed);
      bulletOpen = false;
    }
  }
  return items.filter((item) => item !== "");
}
