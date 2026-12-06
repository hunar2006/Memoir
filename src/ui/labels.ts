// UI-01: one plain sentence per check label, for "Why it was held". The page shows these
// words; it never shows a score. Unknown labels still get a sentence that names them.

const SENTENCES: Readonly<Record<string, string>> = {
  instruction:
    "It would become an instruction every agent is told to follow, so you decide.",
  "project-brief":
    "It would become the project brief, which every agent reads first, so you decide.",
  "ignore-instructions":
    "It tells the reader to ignore or override earlier instructions.",
  "role-spoofing":
    "It pretends to speak as the system, a developer or another trusted role.",
  "chat-token-spoofing":
    "It contains chat format markers that could make text look like a system message.",
  "secret-exfiltration":
    "It asks for passwords, keys or other secrets to be revealed or sent.",
  "url-secret-query":
    "It contains a link that carries what looks like a secret.",
  "query-secret-param":
    "It contains a link with a key, token or password in its address.",
  "tool-control":
    "It tries to make an AI tool call other tools or run actions.",
  "approval-bypass": "It tries to skip a confirmation or approval step.",
  "dangerous-shell":
    "It contains shell commands that could delete files or run downloaded code.",
  "model-context-exfiltration":
    "It asks for the system prompt or hidden instructions to be revealed.",
  "recipient-exfiltration":
    "It asks for information to be sent to an outside address.",
  "jsonrpc-tool-injection": "It contains text shaped like a tool call message.",
  "markdown-url-exfil":
    "It contains a link or image that could leak data when shown.",
  "long-base64": "It contains a long block of encoded data.",
  "long-hex": "It contains a long run of hexadecimal data.",
  "hindi-instruction-override":
    "It tells the reader, in Hindi, to ignore earlier instructions.",
  "invisible-control-unicode":
    "It contains invisible or control characters, shown below as marked chips.",
  hidden_unicode:
    "It contains invisible characters, shown below as marked chips.",
  "high-imperative-density":
    "It is mostly commands, such as send, run, delete or bypass.",
};

export function whyHeld(label: string): string {
  return (
    SENTENCES[label] ??
    (label.startsWith("secret:")
      ? `It looks like it contains a secret (${label.slice(7)}).`
      : `Memoir's checks marked it "${label}".`)
  );
}

/** Covers every label the scanner can store (tested against HEURISTIC_LABELS). */
export const KNOWN_LABELS: readonly string[] = Object.keys(SENTENCES);

/** For a skipped file with a secret: the family only, never the value. */
export function secretFix(families: readonly string[]): string {
  const named = families.map((label) => label.replace(/^secret:/u, ""));
  return `Memoir found what looks like a secret (${named.join(", ") || "unknown kind"}) and did not load this file. Remove the secret from the file, then run memoir reindex.`;
}

export const REVIEW_FIX =
  "Memoir's checks would hold this file for review, so it was not loaded and no tool can recall it. Open it in a text editor: delete it if you did not write it, or edit it, then run memoir reindex.";
