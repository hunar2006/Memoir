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
  api: <T = unknown>(path: string, body?: Props) => Promise<T>;
  action: (kind: Action, args: Target) => void;
  stream: (body: Props, signal: AbortSignal) => Promise<Response>;
  demo: boolean;
  /** "settings" draws only the answer model settings, for the Settings page. */
  screen?: "settings";
  /** Opens the Settings page; without it, settings open inside Ask. */
  openSettings?: () => void;
}
export interface AskContext extends Bridge {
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
