import { openIndex, INLINE_OPERATOR_KEYS } from "../../index/index.js";
import { isValidId } from "../../store/index.js";
import {
  detectProjectsFromQuestion,
  MAX_QUESTION_CODE_POINTS,
} from "../ask/retrieval.js";
import {
  DOWNLOAD_BYTES,
  installed,
  hasRelatedFiles,
  install,
  remove,
} from "./bundle.js";
import { RelatedService } from "./service.js";

const operator = new RegExp(
  "\\b(?:" + INLINE_OPERATOR_KEYS.join("|") + "):",
  "iu",
);

export function relatedRoutes(store: string) {
  const service = new RelatedService(store);
  let changing = false;
  let closed = false;
  const status = async () => ({
    installed: installed(store),
    bytes: DOWNLOAD_BYTES,
    removable: hasRelatedFiles(store),
  });
  async function change(enable: boolean) {
    if (changing || closed) throw new Error("Home settings busy");
    changing = true;
    try {
      await service.stop();
      if (enable) await install(store);
      else await remove(store);
      return status();
    } finally {
      changing = false;
    }
  }
  async function find(body: Record<string, unknown>) {
    const { question, exclude } = body;
    // Home has no filter controls. Never silently drop a future filter or
    // reinterpret an explicit search operator as a similarity request.
    if (
      closed ||
      changing ||
      !installed(store) ||
      Object.keys(body).some(
        (key) => key !== "question" && key !== "exclude",
      ) ||
      typeof question !== "string" ||
      !question.trim() ||
      question.includes("\0") ||
      Array.from(question).length > MAX_QUESTION_CODE_POINTS ||
      operator.test(question) ||
      !Array.isArray(exclude) ||
      exclude.length > 500 ||
      !exclude.every((id) => typeof id === "string" && isValidId(id))
    )
      return { items: [] };
    try {
      const index = await openIndex(store, { mode: "readonly" });
      let projects: string[];
      try {
        projects = detectProjectsFromQuestion(question, index.listProjects());
      } finally {
        index.close();
      }
      if (closed || changing) return { items: [] };
      const results = await service.find(question, projects, exclude);
      if (!results.length || closed || changing || !installed(store))
        return { items: [] };
      // No SQL transaction stays open during inference. Check visibility
      // and the selected sentence again before crossing the UI boundary.
      const fresh = await openIndex(store, { mode: "readonly" });
      try {
        const seen = new Set(exclude);
        const items = [];
        for (const { id, passage } of results) {
          const note = fresh.getById(id);
          if (
            !note ||
            note.superseded_by ||
            note.tags.includes("instruction") ||
            (projects.length && !projects.includes(note.project)) ||
            seen.has(id) ||
            !passage ||
            !note.content.includes(passage)
          )
            continue;
          items.push({
            id,
            project: note.project,
            passage,
            flagged: note.status === "flagged",
          });
          seen.add(id);
          if (items.length === 3) break;
        }
        return { items };
      } finally {
        fresh.close();
      }
    } catch {
      return { items: [] };
    }
  }
  return {
    routes: {
      "/api/related/status": status,
      "/api/related/install": () => change(true),
      "/api/related/remove": () => change(false),
      "/api/related/find": find,
    },
    close() {
      closed = true;
      return service.stop();
    },
  };
}
