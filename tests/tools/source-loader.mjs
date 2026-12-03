// Node 22.13 type stripping leaves production .js import specifiers unchanged.
const sourceRoot = new URL("../../src/", import.meta.url).href;

export function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL?.startsWith(sourceRoot) &&
    specifier.startsWith(".") &&
    specifier.endsWith(".js")
  ) {
    return nextResolve(specifier.slice(0, -3) + ".ts", context);
  }
  return nextResolve(specifier, context);
}
