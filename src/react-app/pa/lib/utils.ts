import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Where a code lives on the site. */
export function hrefFor(code: string): string {
  const c = code.toUpperCase();
  return c.startsWith("ACT-") ? `/assistant/actions#${c}` : `/assistant/projects/${c}`;
}

/** "2026-12-03 07:41:32" (UTC from D1) to "3 Dec", or "07:41" today. */
export function shortDate(value: string | null | undefined): string {
  if (!value) return "";
  const d = new Date(`${value.replace(" ", "T")}${value.endsWith("Z") ? "" : "Z"}`);
  if (Number.isNaN(d.getTime())) return value;
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
