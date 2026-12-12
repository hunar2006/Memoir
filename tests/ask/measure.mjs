// Run in a fresh fictional demo tab. The caller supplies the questions array.
// Nothing touches the store or changes provider settings. Scoring uses the
// completed answer while latency is measured on the first rendered data card.
export async function measure(cases) {
  if (!document.querySelector(".ask-demo"))
    throw new Error("Open a fictional demo first");
  const results = [];
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const box = document.querySelector(".ask-search input");
  const set = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  ).set;
  for (const [question, expected, scope] of cases) {
    set.call(box, question);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await delay(30);
    const old = document.querySelector(".ask-results");
    const start = performance.now();
    box.form.requestSubmit();
    let paint = null;
    let shifts = 0,
      last = 0;
    while (performance.now() - start < 125000) {
      await delay(20);
      if (old.isConnected) continue;
      const first = document.querySelector(".ask-results [data-ask-card]");
      if (first) {
        if (paint === null) {
          await frame();
          await frame();
          paint = Math.round(performance.now() - start);
        }
        const y = Math.round(first.getBoundingClientRect().top);
        if (last && last !== y) shifts++;
        last = y;
      }
      if (!document.querySelector(".ask-progress")) break;
    }
    const blocks = [
      ...document.querySelectorAll(".ask-results [data-ask-card]"),
    ].filter((b) => !["Summary", "FollowUps"].includes(b.dataset.askCard));
    const parsed =
      !!document.querySelector('.ask-screen[aria-label="Answer"]') &&
      !document.querySelector(".ask-connect");
    const first = blocks[0]?.dataset;
    const actual = first?.askCard ?? null;
    const project = first?.askProject || null;
    const right = parsed && actual === expected && project === (scope ?? null);
    results.push({
      question,
      expected,
      scope,
      actual,
      project,
      parsed,
      right,
      paint: parsed ? paint : null,
      shifts,
    });
    if (!old.isConnected && !document.querySelector(".ask-progress")) continue;
    throw new Error("Question timed out");
  }
  return results;
}
