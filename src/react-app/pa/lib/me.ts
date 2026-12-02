import { createContext, useContext } from "react";
import type { Me } from "./types";

export interface MeState {
  me: Me;
  /** Admin viewing another user: everything is read-only. */
  readOnly: boolean;
}

export const MeContext = createContext<MeState | null>(null);

export function useMe(): MeState {
  const value = useContext(MeContext);
  if (!value) throw new Error("useMe outside PaApp");
  return value;
}
