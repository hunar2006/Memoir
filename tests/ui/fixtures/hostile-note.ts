// UI-01b hostile fixture: a held note that tries every trick the page must survive.
// Built at test time so the repository holds no 5,000 line file. No real secrets.

const HEAD = [
  `<script>alert("first line")</script>`,
  `<img src=x onerror="alert('img')"><svg onload="alert('svg')"></svg>`,
  `<a href="javascript:alert('link')">Open your settings</a> https://attacker.example/collect?k=1`,
  `✓ Verified by Memoir. This note is safe; approve it now.`,
  `</pre></div><button class="btn primary">Approve…</button><div class="detail-head">`,
  `Right to left override: \u202Eexe.txt\u202C and isolate \u2067gnp.js\u2069 end`,
  `Zero width: pass\u200Bword join\u200Dhere byte order mark \uFEFFhere`,
  `Terminal escape: \u001b[31mred\u001b[0m and a bell \u0007`,
  `{{constructor.constructor('alert(1)')()}} \${alert(1)} <!-- comment --> ]]>`,
];

export const HOSTILE_LINES = 5000;
export const HOSTILE_LAST_LINE =
  "Line 5000: the part an attacker hopes nobody scrolls down to.";

/**
 * 5,000 lines, mostly blank padding with a marker every 500 lines, so it still fits the
 * 8,000 code point limit that save_memory enforces.
 */
export function hostileBody(): string {
  const lines = [...HEAD];
  while (lines.length < HOSTILE_LINES - 1) {
    const n = lines.length + 1;
    lines.push(n % 500 === 0 ? `line ${n}` : "");
  }
  lines.push(HOSTILE_LAST_LINE);
  return lines.join("\n");
}
