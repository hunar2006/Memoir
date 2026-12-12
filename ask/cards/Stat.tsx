import { useCallback, useEffect, useState } from "react";
import { useAsk } from "../context";
import type {
  OverviewResponse,
  ProjectsResponse,
  StatProps,
  StatRefName,
  ToolsResponse,
} from "./types";

const TARGET_SCREEN: Readonly<
  Record<StatRefName, { name: string; props: Record<string, unknown> }>
> = {
  projects: { name: "Projects", props: {} },
  memories: { name: "MemoryList", props: {} },
  flagged: { name: "ReviewQueue", props: {} },
  held: { name: "ReviewQueue", props: {} },
  tools: { name: "ToolStatus", props: {} },
};

export function Stat({ label, refName }: StatProps) {
  const { api, open, version } = useAsk();
  const [value, setValue] = useState<number | null | undefined>(undefined);
  const [error, setError] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    setError(false);

    async function load(): Promise<number | null> {
      if (refName === "projects") {
        const res = await api<ProjectsResponse>("/api/projects", {});
        return (res.items ?? []).filter(
          (p) => p.project !== "global" || p.lastWrite || p.instructions.length,
        ).length;
      }
      if (refName === "tools") {
        const res = await api<ToolsResponse>("/api/tools", {});
        const rows = res.rows ?? [];
        return rows.filter(
          (r) => r.configFound || (r.listed && (r.read || r.write)),
        ).length;
      }
      const overview = await api<OverviewResponse>("/api/overview", {});
      if (refName === "held") return overview.held ?? 0;
      if (refName === "flagged") return overview.flagged;
      if (overview.active === null || overview.flagged === null) return null;
      return overview.active + overview.flagged;
    }

    load()
      .then((count) => {
        if (cancelled) return;
        setValue(count);
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [api, refName, version]);

  const handleOpen = useCallback(() => {
    const target = TARGET_SCREEN[refName];
    if (target) open(target.name, target.props);
  }, [open, refName]);

  const emphasize =
    refName === "held" && typeof value === "number" && value > 0;
  const display = error
    ? "Unavailable"
    : value === undefined
      ? null
      : value === null
        ? "Unknown"
        : value.toLocaleString();

  return (
    <div className="ask ask-stat-wrap">
      <button
        type="button"
        className={emphasize ? "ask-stat ask-stat-accent" : "ask-stat"}
        onClick={handleOpen}
        aria-label={
          display !== null ? `${label}: ${display}` : `${label}: Loading`
        }
      >
        <span className="ask-stat-label">{label}</span>
        {display === null ? (
          <span className="ask-stat-skel" aria-hidden="true" />
        ) : (
          <span
            className={
              typeof value === "number"
                ? "ask-stat-value ask-num"
                : "ask-stat-value ask-stat-muted"
            }
          >
            {display}
          </span>
        )}
      </button>
    </div>
  );
}
