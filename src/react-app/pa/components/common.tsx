// Shared building blocks: the only badge styles on the site, the inline
// editor, and text with clickable codes.

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { toast } from "sonner";
import { errorText, pa } from "../lib/api";
import type { Priority, ReviewFlag } from "../lib/types";
import { Button, ErrorText, Input, Textarea } from "../ui";
import { cn, hrefFor } from "../lib/utils";

/* ── Badges ────────────────────────────────────────────────── */

const badge = "inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-px text-[11px] font-medium leading-4";

export function CodeBadge({ code, link = true }: { code: string; link?: boolean }) {
  const cls = cn(badge, "border border-border font-mono tracking-tight text-muted-foreground");
  return link ? (
    <Link href={hrefFor(code)} className={cn(cls, "hover:border-accent hover:text-foreground")}>
      {code}
    </Link>
  ) : (
    <span className={cls}>{code}</span>
  );
}

const STATUS_STYLE: Record<string, string> = {
  active: "bg-accent-soft text-accent",
  open: "bg-accent-soft text-accent",
  ready: "bg-accent-soft text-accent",
  confirmed: "bg-accent-soft text-accent",
  unknown: "bg-warn-soft text-warn",
  proposed: "bg-warn-soft text-warn",
  pending: "bg-warn-soft text-warn",
  failed: "bg-warn-soft text-warn",
  implemented: "bg-muted text-muted-foreground",
  done: "bg-muted text-muted-foreground",
  sent: "bg-muted text-muted-foreground",
  parked: "bg-muted text-muted-foreground",
};

export function StatusBadge({ status }: { status: string }) {
  return <span className={cn(badge, STATUS_STYLE[status] ?? "bg-muted text-muted-foreground")}>{status}</span>;
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  if (priority === "normal") return null;
  return (
    <span className={cn(badge, priority === "high" ? "bg-warn-soft text-warn" : "bg-muted text-muted-foreground")}>
      {priority}
    </span>
  );
}

/** A tag; inherited ones (from the requirement or project) are dashed. */
export function TagChip({ tag, inherited = false }: { tag: string; inherited?: boolean }) {
  return (
    <span
      title={inherited ? "Inherited" : undefined}
      className={cn(
        badge,
        "font-mono tracking-tight",
        inherited ? "border border-dashed border-border text-muted-foreground" : "bg-muted text-foreground",
      )}
    >
      {tag}
    </span>
  );
}

/* ── Text with clickable codes ─────────────────────────────── */

const CODE_RE = /\b((?:PRJ|REQ|FEA|ACT)-\d{3,})\b/g;

export function Linkify({ text }: { text: string }) {
  const parts = text.split(CODE_RE);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <Link key={i} href={hrefFor(part)} className="font-mono text-[0.92em] text-accent hover:underline">
            {part}
          </Link>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/* ── Inline editor ─────────────────────────────────────────── */

/**
 * Click to edit. Enter saves (Cmd/Ctrl+Enter when multiline), Esc cancels.
 * `onSave` throws ApiError on a rejected write; its field reasons are shown.
 */
export function InlineText({
  value,
  onSave,
  multiline = false,
  placeholder = "Add…",
  className,
  readOnly = false,
  display,
}: {
  value: string;
  onSave: (value: string) => Promise<unknown>;
  multiline?: boolean;
  placeholder?: string;
  className?: string;
  readOnly?: boolean;
  display?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);

  const save = async () => {
    if (draft.trim() === value.trim()) return setEditing(false);
    setSaving(true);
    try {
      await onSave(draft);
      setError("");
      setEditing(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };
  const cancel = () => {
    setDraft(value);
    setError("");
    setEditing(false);
  };

  if (!editing) {
    return (
      <div
        role={readOnly ? undefined : "button"}
        tabIndex={readOnly ? undefined : 0}
        onClick={() => !readOnly && setEditing(true)}
        onKeyDown={(e) => !readOnly && e.key === "Enter" && setEditing(true)}
        className={cn(
          "-mx-1.5 rounded-pa px-1.5 py-0.5 whitespace-pre-wrap",
          !readOnly && "cursor-text hover:bg-muted",
          !value && "text-muted-foreground",
          className,
        )}
      >
        {value ? (display ?? value) : readOnly ? "—" : placeholder}
      </div>
    );
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") cancel();
    if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void save();
    }
  };
  return (
    <div className={className}>
      {multiline ? (
        <Textarea ref={ref} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKeyDown} rows={3} />
      ) : (
        <Input ref={ref} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKeyDown} />
      )}
      <ErrorText>{error}</ErrorText>
      <div className="mt-2 flex gap-2">
        <Button size="sm" variant="primary" onClick={save} disabled={saving}>
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/* ── Co-review flags (FEA-061) ─────────────────────────────── */

/** The Solar Domain Expert's flags on an item: amber, with the reason; only Steven dismisses them. */
export function ReviewFlags({ flags, readOnly, className }: { flags?: ReviewFlag[]; readOnly: boolean; className?: string }) {
  if (!flags?.length) return null;
  const dismiss = async (id: number) => {
    try {
      await pa("POST", `/flags/${id}/dismiss`);
      toast("Flag dismissed");
    } catch (err) {
      toast(errorText(err));
    }
  };
  return (
    <div className={cn("space-y-1.5", className)}>
      {flags.map((f) => (
        <div key={f.id} className="flex items-start gap-2 rounded-pa bg-warn-soft px-2.5 py-1.5 text-xs text-warn">
          <div className="min-w-0 flex-1">
            <span className="font-medium">Solar Expert flag:</span> {f.reason}
            <div className="mt-0.5 opacity-80">
              Earlier decision: {f.decision_point}
              {f.raised_by ? ` · written by ${f.raised_by}` : ""}
            </div>
          </div>
          {!readOnly && (
            <Button size="sm" variant="quiet" className="h-6 shrink-0 px-2 text-xs" onClick={() => void dismiss(f.id)}>
              Dismiss
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}
