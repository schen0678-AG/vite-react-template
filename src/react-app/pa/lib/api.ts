// Client for the Agentlytics REST API (/api/pa/*). Auth is the HttpOnly
// session cookie; a 401 sends the browser to /pa/login and back. An admin's
// "view as" choice lives in sessionStorage and rides along as a header.

import { useCallback, useEffect, useRef, useState } from "react";

export interface FieldError {
  field: string;
  reason: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors: FieldError[] = [],
  ) {
    super(message);
  }
  /** "title: must not be empty; detail_yaml.links[0]: …" */
  get detail(): string {
    return this.errors.length ? this.errors.map((e) => `${e.field}: ${e.reason}`).join("; ") : this.message;
  }
}

export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.detail : err instanceof Error ? err.message : String(err);
}

const VIEW_AS_KEY = "pa_view_as";

export function getViewAs(): string | null {
  try {
    return sessionStorage.getItem(VIEW_AS_KEY);
  } catch {
    return null;
  }
}

export function setViewAs(userId: string | null) {
  try {
    if (userId) sessionStorage.setItem(VIEW_AS_KEY, userId);
    else sessionStorage.removeItem(VIEW_AS_KEY);
  } catch {
    /* storage blocked: view-as just won't stick */
  }
}

export function loginUrl(): string {
  return `/pa/login?next=${encodeURIComponent(location.pathname + location.search)}`;
}

export function headers(extra: Record<string, string> = {}): Record<string, string> {
  const viewAs = getViewAs();
  return { ...(viewAs ? { "X-PA-View-As": viewAs } : {}), ...extra };
}

export async function pa<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/pa${path}`, {
    method,
    credentials: "same-origin",
    headers: headers(body !== undefined ? { "Content-Type": "application/json" } : {}),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.href = loginUrl();
    throw new ApiError(401, "Signing in…");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; errors?: FieldError[] };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.errors);
  if (method !== "GET") notifyChanged();
  return data as T;
}

/* ── Change notifications: any write (form or chat) refreshes open views ── */

const listeners = new Set<() => void>();

export function notifyChanged() {
  listeners.forEach((fn) => fn());
}

export function useOnChanged(fn: () => void) {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => {
    const listener = () => ref.current();
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, []);
}

/** GET a path and keep it fresh after any write. `path` null = don't load. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const value = await pa<T>("GET", path);
      if (mine === seq.current) {
        setData(value);
        setError(null);
      }
    } catch (err) {
      if (mine === seq.current) setError(err instanceof ApiError ? err : new ApiError(0, String(err)));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  useOnChanged(() => void load());

  return { data, error, loading, reload: load };
}
