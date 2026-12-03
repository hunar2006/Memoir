let options;

export function initialize(data) {
  options = data;
}

export function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL !== options.stdio ||
    specifier !== "../tools/context.js"
  ) {
    return nextResolve(specifier, context);
  }

  const source = `
    import { ToolContext as BaseContext } from ${JSON.stringify(options.context)};
    export class ToolContext extends BaseContext {
      constructor(storePath) {
        super(storePath, ${JSON.stringify(options.safety)});
      }
    }
  `;
  return {
    url: "data:text/javascript," + encodeURIComponent(source),
    shortCircuit: true,
  };
}
