// Run in a fresh local states.mjs stream tab. The provider stub delays the
// second block so the Stop control can be exercised before completion.
export async function checkStop() {
  const find = (selector) => document.querySelector(selector);
  if (!find(".ask-demo")) throw new Error("Use a fictional stream fixture.");
  const box = find(".ask-search input");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const question = "Show Lantern decisions";
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
    box,
    question,
  );
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(100);
  box.form.requestSubmit();
  const card = '.ask-results [data-ask-card="DecisionTimeline"]';
  for (let i = 0; i < 60 && !find(card); i++) await wait(100);
  const first = find(card);
  const stop = find('.ask-search[aria-busy="true"] button');
  if (!first || !stop) throw new Error("The first streamed card was missing.");
  stop.click();
  await wait(700);
  if (
    !find(".ask-stopped") ||
    box.value !== question ||
    find(card) !== first ||
    find('.ask-search[aria-busy="true"]')
  )
    throw new Error("Stop discarded the question or restarted the stream.");
  return "Stopped once with the same question and first card";
}
