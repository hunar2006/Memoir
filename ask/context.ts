import { createContext, useContext } from "react";

export type Props = Record<string, unknown>;
export type Action =
  | "approve"
  | "reject"
  | "edit"
  | "delete"
  | "confirm"
  | "pin"
  | "fine"
  | "merge"
  | "add"
  | "instruct";
export interface Target {
  id?: string;
  otherId?: string;
  project?: string;
  text?: string;
}
export interface Bridge {
  api: <T = unknown>(
    path: string,
    body?: Props,
    signal?: AbortSignal,
  ) => Promise<T>;
  action: (kind: Action, args: Target) => void;
  stream: (body: Props, signal: AbortSignal) => Promise<Response>;
  demo: boolean;
  /** "settings" draws the Home settings; "projects" draws the Projects page. */
  screen?: "settings" | "projects";
  /** A card to open when the page mounts. */
  initial?: { name: string; props: Props };
  /** Opens the Settings page; without it, settings open inside Ask. */
  openSettings?: () => void;
  /** Opens a project on the Projects page; without it, it opens in place. */
  openProject?: (project: string) => void;
  /** Opens the Apps page. */
  openApps?: () => void;
  /** Opens the Review page, which lists everything waiting. */
  openReview?: () => void;
}
export interface AskContext extends Bridge {
  /** Register a displayed word list until its results change or it unmounts. */
  reportMatches?: (ids: string[]) => () => void;
  open: (name: string, props: Props) => void;
  version: number;
  follow: (question: string) => void;
  renderCard: (name: string, props: Props) => React.ReactNode;
}
export const Context = createContext<AskContext | null>(null);
export function useAsk() {
  const value = useContext(Context);
  if (!value) throw new Error("Missing Ask context");
  return value;
}
