let safety;

export function initialize(data) {
  safety = data;
}

export function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL?.endsWith("/src/index/memory-index.ts") &&
    specifier === "../safety/config.js"
  ) {
    return {
      url:
        "data:text/javascript," +
        encodeURIComponent(
          `export const PACKAGE_SAFETY_CONFIG = ${JSON.stringify(safety)};`,
        ),
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
