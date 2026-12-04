// SPEC 12 item 8 (D-38): split pasted Claude memory text into one item per bullet or line.

const BULLET = /^\s*(?:[-*•]|\d+\.)(?:\s+(.*))?$/u;
const HEADING = /^\s*#{1,6}(?:\s|$)/u;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/u;

function isSetextUnderline(line: string | undefined): boolean {
  return line !== undefined && SETEXT_UNDERLINE.test(line);
}

export function splitClaudeMemoryText(input: string): string[] {
  const lines = input.replace(/^﻿/u, "").replace(/\r\n?/gu, "\n").split("\n");
  const items: string[] = [];
  let bulletOpen = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (trimmed === "" || HEADING.test(line) || trimmed.endsWith(":")) {
      bulletOpen = false;
      if (trimmed.endsWith(":") && isSetextUnderline(lines[i + 1])) {
        i++;
      }
      continue;
    }
    const indented = /^\s/u.test(line);
    if (indented && bulletOpen) {
      items[items.length - 1] += `\n${trimmed}`;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (!bullet && isSetextUnderline(lines[i + 1])) {
      bulletOpen = false;
      i++;
      continue;
    }
    if (bullet) {
      const text = (bullet[1] ?? "").trim();
      if (text === "") {
        bulletOpen = false;
      } else {
        items.push(text);
        bulletOpen = true;
      }
    } else {
      items.push(trimmed);
      bulletOpen = false;
    }
  }
  return items;
}
