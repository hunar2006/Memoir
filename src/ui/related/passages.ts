export type Embed = (text: string) => Promise<Float32Array>;

// MiniLM returns unit vectors, so this is cosine similarity.
export function dot(a: Float32Array, b: Float32Array): number {
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i] * b[i];
  return score;
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

// Score the overlapping windows from the search study, but widen the winner
// to sentence boundaries in the *original* string. Keep whitespace and Unicode
// intact so the UI can revalidate it against the current version of the note.
export async function bestPassage(
  content: string,
  query: Float32Array,
  embed: Embed,
): Promise<string> {
  if (content.length <= 155) return content;
  const words = Array.from(content.matchAll(/\S+/gu));
  if (words.length <= 28) return content;
  let best = -Infinity;
  let start = 0,
    end = 0;
  for (let i = 0; i + 8 < words.length; i += 20) {
    const window = words.slice(i, i + 28);
    const score = dot(
      query,
      await embed(window.map((word) => word[0]).join(" ")),
    );
    if (score > best) {
      best = score;
      start = window[0].index;
      const last = window[window.length - 1];
      end = last.index + last[0].length;
    }
  }
  const segments = sentences.segment(content);
  const first = segments.containing(start)!;
  const last = segments.containing(end - 1)!;
  return content.slice(first.index, last.index + last.segment.length).trim();
}
