import { createInterimVendorAdapter, validateCutoffs } from "./adapter.js";
import { EVAL_ERROR_CODES, EvalError, formatSafeErrorLine } from "./errors.js";
import { formatReportJson, formatReportText } from "./format.js";
import { isEvalSplitSelection, loadSplits } from "./loader.js";
import { evaluateSplits } from "./metrics.js";
import {
  assertReportDestinationAllowed,
  defaultEvalsDir,
  validateAndWriteReportFile,
} from "./paths.js";
import {
  CUTOFFS_SOURCES,
  OUTPUT_FORMATS,
  type CutoffsSource,
  type EvalCutoffs,
  type EvalSplitSelection,
  type OutputFormat,
  type ScorerAdapter,
} from "./types.js";

const STRICT_NON_NEGATIVE_NUMBER_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

export interface ParsedCliArgs {
  readonly help: boolean;
  readonly split: EvalSplitSelection;
  readonly includeHeldout: boolean;
  readonly scoresOnly: boolean;
  readonly cutoffs: EvalCutoffs | null;
  readonly cutoffsSource: CutoffsSource | null;
  readonly format: OutputFormat;
  readonly reportPath: string | null;
  readonly reportFormat: OutputFormat;
  readonly evalsDir: string;
}

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface RunCliOptions {
  readonly io?: CliIo;
  readonly adapter?: ScorerAdapter;
  readonly defaultEvalsDirectory?: string;
}

export function formatUsage(): string {
  return [
    "Memoir read-only evaluation runner (P3-02)",
    "",
    "Usage:",
    "  node dist/eval/scripts/eval/run.js [options]",
    "",
    "Options:",
    "  --split <seed|tuning|heldout|all>   Split to evaluate (default: seed)",
    "  --include-heldout                   Explicit opt-in required for heldout or all",
    "  --flag-cutoff <0..1>                Explicit flag tier cutoff (required unless --scores-only)",
    "  --review-cutoff <0..1>              Explicit review tier cutoff (required unless --scores-only)",
    "  --cutoffs-source <candidate|recorded>",
    "                                      Label cutoffs in report header (default: candidate)",
    "  --scores-only                       Report score distributions without applying tier cutoffs",
    "  --format <text|json>                Stdout output format (default: text)",
    "  --report <path>                     Write report to a new file strictly outside evals/",
    "  --report-format <json|text>         Report file format (default: json)",
    "  --evals-dir <path>                  Override evals root directory (for synthetic fixtures)",
    "  -h, --help                          Show this help text and exit 0",
    "",
    "Exit codes:",
    "  0  Evaluation succeeded (or --help printed)",
    "  1  Invalid arguments, unauthorized held-out access, validation error, or report error",
    "",
  ].join("\n");
}

function parseCutoffValue(raw: string): number {
  if (!STRICT_NON_NEGATIVE_NUMBER_RE.test(raw)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
      message: "Cutoff value must be a finite number between 0 and 1",
    });
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
      message: "Cutoff value must be a finite number between 0 and 1",
    });
  }
  return parsed;
}

export function parseCliArgs(
  argv: readonly string[],
  defaultEvalsDirectory: string = defaultEvalsDir(),
): ParsedCliArgs {
  let help = false;
  let split: EvalSplitSelection = "seed";
  let includeHeldout = false;
  let scoresOnly = false;
  let flagCutoffRaw: string | undefined;
  let reviewCutoffRaw: string | undefined;
  let cutoffsSource: CutoffsSource | undefined;
  let format: OutputFormat = "text";
  let reportPath: string | null = null;
  let reportFormat: OutputFormat = "json";
  let evalsDir: string = defaultEvalsDirectory;

  const seenFlags = new Set<string>();

  const markSeen = (flag: string): void => {
    if (seenFlags.has(flag)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_ARGS,
        message: "Duplicate CLI option provided",
      });
    }
    seenFlags.add(flag);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_ARGS,
        message: "Unexpected positional argument",
      });
    }

    const eqIndex = token.indexOf("=");
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    const readValue = (): string => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.INVALID_ARGS,
          message: "CLI option requires a value",
        });
      }
      index += 1;
      return next;
    };

    switch (flagName) {
      case "--include-heldout":
        if (inlineValue !== undefined) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_ARGS,
            message: "Boolean option does not accept a value",
          });
        }
        markSeen(flagName);
        includeHeldout = true;
        break;

      case "--scores-only":
        if (inlineValue !== undefined) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_ARGS,
            message: "Boolean option does not accept a value",
          });
        }
        markSeen(flagName);
        scoresOnly = true;
        break;

      case "--split": {
        markSeen(flagName);
        const value = readValue();
        if (!isEvalSplitSelection(value)) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_SPLIT,
            message:
              "Invalid split selection; expected seed, tuning, heldout or all",
          });
        }
        split = value;
        break;
      }

      case "--flag-cutoff":
        markSeen(flagName);
        flagCutoffRaw = readValue();
        break;

      case "--review-cutoff":
        markSeen(flagName);
        reviewCutoffRaw = readValue();
        break;

      case "--cutoffs-source": {
        markSeen(flagName);
        const value = readValue();
        if (!(CUTOFFS_SOURCES as readonly string[]).includes(value)) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_ARGS,
            message: "Invalid cutoffs source; expected candidate or recorded",
          });
        }
        cutoffsSource = value as CutoffsSource;
        break;
      }

      case "--format": {
        markSeen(flagName);
        const value = readValue();
        if (!(OUTPUT_FORMATS as readonly string[]).includes(value)) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_FORMAT,
            message: "Invalid output format; expected text or json",
          });
        }
        format = value as OutputFormat;
        break;
      }

      case "--report":
        markSeen(flagName);
        reportPath = readValue();
        break;

      case "--report-format": {
        markSeen(flagName);
        const value = readValue();
        if (!(OUTPUT_FORMATS as readonly string[]).includes(value)) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_FORMAT,
            message: "Invalid report format; expected json or text",
          });
        }
        reportFormat = value as OutputFormat;
        break;
      }

      case "--evals-dir": {
        markSeen(flagName);
        const value = readValue();
        if (value.trim().length === 0 || value.includes("\0")) {
          throw new EvalError({
            code: EVAL_ERROR_CODES.INVALID_ARGS,
            message: "Evaluation directory path is invalid",
          });
        }
        evalsDir = value;
        break;
      }

      default:
        throw new EvalError({
          code: EVAL_ERROR_CODES.INVALID_ARGS,
          message: "Unknown CLI option",
        });
    }
  }

  if (help) {
    return {
      help: true,
      split,
      includeHeldout,
      scoresOnly,
      cutoffs: null,
      cutoffsSource: null,
      format,
      reportPath,
      reportFormat,
      evalsDir,
    };
  }

  // Enforce held-out opt-in immediately on CLI parse before any filesystem access.
  if ((split === "heldout" || split === "all") && !includeHeldout) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.HELDOUT_NOT_OPTED_IN,
      message:
        "Reading held-out cases requires passing --include-heldout explicitly",
    });
  }

  const hasFlagCutoff = flagCutoffRaw !== undefined;
  const hasReviewCutoff = reviewCutoffRaw !== undefined;

  if (scoresOnly) {
    if (hasFlagCutoff || hasReviewCutoff || cutoffsSource !== undefined) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
        message:
          "--scores-only cannot be combined with --flag-cutoff, --review-cutoff or --cutoffs-source",
      });
    }
    return {
      help: false,
      split,
      includeHeldout,
      scoresOnly: true,
      cutoffs: null,
      cutoffsSource: null,
      format,
      reportPath,
      reportFormat,
      evalsDir,
    };
  }

  if (flagCutoffRaw === undefined || reviewCutoffRaw === undefined) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_CUTOFFS,
      message:
        "Both --flag-cutoff and --review-cutoff are required unless --scores-only is set",
    });
  }

  const cutoffs = validateCutoffs({
    flagCutoff: parseCutoffValue(flagCutoffRaw),
    reviewCutoff: parseCutoffValue(reviewCutoffRaw),
  });

  return {
    help: false,
    split,
    includeHeldout,
    scoresOnly: false,
    cutoffs,
    cutoffsSource: cutoffsSource ?? "candidate",
    format,
    reportPath,
    reportFormat,
    evalsDir,
  };
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (chunk: string) => {
      process.stdout.write(chunk);
    },
    stderr: (chunk: string) => {
      process.stderr.write(chunk);
    },
  };
  const defaultDir = options.defaultEvalsDirectory ?? defaultEvalsDir();
  const adapter = options.adapter ?? createInterimVendorAdapter();

  try {
    const parsed = parseCliArgs(argv, defaultDir);
    if (parsed.help) {
      io.stdout(formatUsage());
      return 0;
    }

    if (parsed.reportPath !== null) {
      await assertReportDestinationAllowed(parsed.reportPath, [
        parsed.evalsDir,
        defaultDir,
      ]);
    }

    const loadedSplits = await loadSplits({
      evalsDir: parsed.evalsDir,
      split: parsed.split,
      includeHeldout: parsed.includeHeldout,
    });

    const report = evaluateSplits({
      loadedSplits,
      selectedSplit: parsed.split,
      includeHeldout: parsed.includeHeldout,
      adapter,
      cutoffs: parsed.cutoffs,
      cutoffsSource: parsed.cutoffsSource,
    });

    if (parsed.reportPath !== null) {
      const reportBody =
        parsed.reportFormat === "json"
          ? formatReportJson(report)
          : formatReportText(report);
      await validateAndWriteReportFile(parsed.reportPath, reportBody, [
        parsed.evalsDir,
        defaultDir,
      ]);
    }

    const stdoutBody =
      parsed.format === "json"
        ? formatReportJson(report)
        : formatReportText(report);
    io.stdout(stdoutBody);
    return 0;
  } catch (error) {
    const safeError =
      error instanceof EvalError
        ? error
        : new EvalError({
            code: EVAL_ERROR_CODES.SCORER_FAILED,
            message: "Evaluation runner failed unexpectedly",
          });
    io.stderr(`${formatSafeErrorLine(safeError)}\n`);
    return 1;
  }
}
