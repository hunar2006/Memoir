// node:sqlite is still experimental on Node 22, and its one-time warning
// would precede every CLI command's output. Other warnings still print.
export function isSqliteExperimentalWarning(
  warning: string | Error,
  type?: unknown,
): boolean {
  const text = typeof warning === "string" ? warning : warning.message;
  const name =
    typeof warning === "string"
      ? typeof type === "string"
        ? type
        : (type as { type?: string } | undefined)?.type
      : warning.name;
  return (
    name === "ExperimentalWarning" &&
    text.startsWith("SQLite is an experimental feature")
  );
}

export function silenceSqliteExperimentalWarning(): void {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (isSqliteExperimentalWarning(warning, rest[0])) return;
    (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}
