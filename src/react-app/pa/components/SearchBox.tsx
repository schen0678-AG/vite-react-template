// Global search (phase-1 FTS index). Results grouped by type with code,
// status badge and project; closed items only with "include completed".
// "/" focuses it; Esc closes.

import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { pa } from "../lib/api";
import type { SearchResult } from "../lib/types";
import { hrefFor } from "../lib/utils";
import { Checkbox, Input } from "../ui";
import { CodeBadge, StatusBadge } from "./common";

const GROUPS = [
  ["projects", "Projects"],
  ["requirements", "Requirements"],
  ["features", "Features"],
  ["actions", "Actions"],
] as const;

export function SearchBox() {
  const [q, setQ] = useState("");
  const [includeClosed, setIncludeClosed] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [open, setOpen] = useState(false);
  const [, navigate] = useLocation();
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === "/" && !typing) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    const onClick = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, []);

  useEffect(() => {
    const text = q.trim();
    if (!text) return;
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const res = await pa<SearchResult>(
          "GET",
          `/search?q=${encodeURIComponent(text)}${includeClosed ? "&include_closed=1" : ""}`,
        );
        if (!stale) setResult(res);
      } catch {
        if (!stale) setResult(null);
      }
    }, 200);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, includeClosed]);

  const go = (code: string) => {
    setOpen(false);
    setQ("");
    navigate(hrefFor(code));
  };

  return (
    <div ref={box} className="relative w-full max-w-xs">
      <Input
        ref={input}
        value={q}
        placeholder="Search  /"
        aria-label="Search"
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => e.key === "Escape" && (setOpen(false), input.current?.blur())}
        className="h-8"
      />
      {open && q.trim() && (
        <div className="absolute right-0 z-40 mt-2 max-h-[70vh] w-[min(92vw,440px)] overflow-y-auto rounded-pa border border-border bg-card p-2 shadow-xl shadow-black/20">
          <label className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
            <Checkbox checked={includeClosed} onChange={(e) => setIncludeClosed(e.target.checked)} />
            Include completed
          </label>
          {result && result.query !== q.trim() && <p className="px-2 py-3 text-sm text-muted-foreground">Searching…</p>}
          {result && result.query === q.trim() && result.total === 0 && <p className="px-2 py-3 text-sm text-muted-foreground">No matches.</p>}
          {result?.query === q.trim() &&
            GROUPS.map(([key, label]) =>
              result[key].length ? (
                <div key={key} className="mt-1">
                  <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">{label}</div>
                  {result[key].map((item) => (
                    <button
                      key={item.code}
                      onClick={() => go(item.code)}
                      className="flex w-full items-start gap-2 rounded-pa px-2 py-2 text-left hover:bg-muted"
                    >
                      <CodeBadge code={item.code} link={false} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{item.title}</span>
                        {item.project && key !== "projects" && (
                          <span className="block truncate text-xs text-muted-foreground">{item.project}</span>
                        )}
                      </span>
                      <StatusBadge status={item.status} />
                    </button>
                  ))}
                </div>
              ) : null,
            )}
        </div>
      )}
    </div>
  );
}
