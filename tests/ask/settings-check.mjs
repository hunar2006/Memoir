// In the isolated states.mjs settings fixture, the saved provider is OpenUI
// Cloud and every stream is synthetic. No real key or remote request is used.
export async function checkSettings() {
  const find = (s) => document.querySelector(s);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (
    !find(".ask-demo") ||
    !find(".ask-disclosure")?.textContent.includes("OpenUI Cloud")
  )
    throw new Error("Use the fictional settings fixture.");
  const box = find(".ask-search input");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
    box,
    "Show Lantern decisions",
  );
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(100);
  box.form.requestSubmit();
  for (let i = 0; i < 50 && !find(".ask-results .ask-chips button"); i++)
    await wait(100);
  if (!find(".ask-results .ask-chips button"))
    throw new Error("Missing follow up");
  find(".ask-settings-button").click();
  await wait(100);
  const provider = find(".ask-settings select");
  provider.value = "ollama";
  provider.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(100);
  if (
    find(".ask-results .ask-chips button") ||
    !find(".ask-search button").disabled
  )
    throw new Error(
      "Question controls available while editing the destination",
    );
  const calls = () =>
    performance
      .getEntriesByType("resource")
      .filter((r) => new URL(r.name).pathname === "/api/ask").length;
  const before = calls();
  box.form.requestSubmit();
  await wait(400);
  if (!find(".ask-settings") || calls() !== before)
    throw new Error("Submitted to the saved provider while editing");
  return "No submission during a provider switch";
}
