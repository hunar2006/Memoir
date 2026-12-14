// Imported first by main.tsx, before anything that loads zod: zod probes `new Function`
// when it first builds a schema, our CSP blocks it, and the browser logs a violation.
// zod reads this object at load and skips the probe when `jitless` is set.
(
  globalThis as { __zod_globalConfig?: { jitless?: boolean } }
).__zod_globalConfig = { jitless: true };

export {};
