// Actions: open actions grouped by priority, one-click done, inline edit. A
// failed agent task shows its last_error on the action.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { DetailFields } from "../components/DetailFields";
import { CodeBadge, InlineText, PriorityBadge, ReviewFlags, StatusBadge } from "../components/common";
import { errorText, pa, useApi } from "../lib/api";
import { parseDetail, stringifyDetail } from "../lib/detail";
import type { ActionDetail, ActionSummary, Priority } from "../lib/types";
import { cn } from "../lib/utils";
import { Button, Checkbox, ConfirmDialog, Input, Select } from "../ui";
import { useMe } from "../lib/me";

const GROUPS: { priority: Priority; label: string }[] = [
  { priority: "high", label: "High priority" },
  { priority: "normal", label: "Normal" },
  { priority: "low", label: "Low" },
];

function ActionExpanded({ code, readOnly }: { code: string; readOnly: boolean }) {
  const { data: action } = useApi<ActionDetail>(`/actions/${code}`);
  const [deleting, setDeleting] = useState(false);
  if (!action) return <p className="py-3 text-sm text-muted-foreground">Loading…</p>;
  const patch = (body: Record<string, unknown>) => pa("PATCH", `/actions/${code}`, body);
  return (
    <div className="pb-2 pl-7">
      <InlineText
        className="text-sm text-muted-foreground"
        value={action.summary}
        multiline
        placeholder="Add a summary"
        readOnly={readOnly}
        onSave={(summary) => patch({ summary })}
      />
      <div className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
        <label className="block">
          <span className="text-xs text-muted-foreground">Priority</span>
          <Select className="mt-1 w-full" value={action.priority} disabled={readOnly} onChange={(e) => patch({ priority: e.target.value }).catch((err) => toast(errorText(err)))}>
            <option value="high">high</option>
            <option value="normal">normal</option>
            <option value="low">low</option>
          </Select>
        </label>
        <div>
          <span className="text-xs text-muted-foreground">Owner</span>
          <InlineText value={action.owner} readOnly={readOnly} onSave={(owner) => patch({ owner })} />
        </div>
        <div>
          <span className="text-xs text-muted-foreground">Assignee</span>
          <InlineText value={action.assignee ?? ""} placeholder="Nobody" readOnly={readOnly} onSave={(assignee) => patch({ assignee: assignee.trim() || null })} />
        </div>
        <div>
          <span className="text-xs text-muted-foreground">Related to</span>
          <InlineText
            value={action.related ?? ""}
            placeholder="A code, e.g. REQ-004"
            readOnly={readOnly}
            display={action.related ? <CodeBadge code={action.related} /> : undefined}
            onSave={(related) => patch({ related_node_id: related.trim() || null })}
          />
        </div>
      </div>
      <div className="mt-2">
        <DetailFields kind="action" detail={parseDetail(action.detail_yaml)} readOnly={readOnly} onSave={(d) => patch({ detail_yaml: stringifyDetail(d) })} />
      </div>
      {!readOnly && (
        <Button size="sm" variant="quiet" onClick={() => setDeleting(true)}>
          Delete action
        </Button>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${code}?`}
        description="The assistant can restore it later."
        confirmLabel="Delete"
        onConfirm={async () => {
          try {
            await pa("DELETE", `/actions/${code}`);
            toast(`${code} deleted`, { action: { label: "Undo", onClick: () => void pa("POST", `/actions/${code}/restore`) } });
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
    </div>
  );
}

function ActionRow({ a, open, onToggle, readOnly }: { a: ActionSummary; open: boolean; onToggle: () => void; readOnly: boolean }) {
  const done = a.status === "done";
  const setDone = async (value: boolean) => {
    try {
      await pa("PATCH", `/actions/${a.code}`, { status: value ? "done" : "open" });
      if (value) toast(`${a.code} done`, { action: { label: "Undo", onClick: () => void pa("PATCH", `/actions/${a.code}`, { status: "open" }) } });
    } catch (err) {
      toast(errorText(err));
    }
  };
  return (
    <li id={a.code} className="scroll-mt-28 border-b border-border">
      <div className="flex items-start gap-3 py-3">
        <Checkbox className="mt-1" checked={done} disabled={readOnly} aria-label={done ? "Reopen" : "Mark done"} onChange={(e) => setDone(e.target.checked)} />
        <div className="min-w-0 flex-1">
          <button onClick={onToggle} className={cn("text-left text-sm", done && "text-muted-foreground line-through")}>
            {a.title}
          </button>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <CodeBadge code={a.code} link={false} />
            <PriorityBadge priority={a.priority} />
            {a.agent_status && <StatusBadge status={a.agent_status} />}
            {a.related && <CodeBadge code={a.related} />}
            {a.project && <span className="truncate">{a.project.replace(/^PRJ-\d+ /, "")}</span>}
            {a.assignee && <span>· {a.assignee}</span>}
          </div>
          {a.agent_status === "failed" && a.last_error && (
            <p className="mt-2 rounded-pa bg-warn-soft px-2.5 py-1.5 text-xs text-warn">
              {a.agent} failed: {a.last_error}
            </p>
          )}
          <ReviewFlags flags={a.review_flags} readOnly={readOnly} className="mt-2" />
        </div>
      </div>
      {open && <ActionExpanded code={a.code} readOnly={readOnly} />}
    </li>
  );
}

export default function ActionsPage() {
  const { readOnly } = useMe();
  const [showDone, setShowDone] = useState(false);
  const { data } = useApi<{ actions: ActionSummary[] }>(showDone ? "/actions?include_done=1" : "/actions");
  const [openCode, setOpenCode] = useState<string | null>(() => location.hash.slice(1) || null);
  const [title, setTitle] = useState("");

  useEffect(() => {
    const onHash = () => setOpenCode(location.hash.slice(1) || null);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (openCode && data) document.getElementById(openCode)?.scrollIntoView({ block: "start" });
  }, [openCode, data]);

  const add = async () => {
    if (!title.trim()) return;
    try {
      await pa("POST", "/actions", { title });
      setTitle("");
    } catch (err) {
      toast(errorText(err));
    }
  };

  const actions = data?.actions ?? [];
  const open = actions.filter((a) => a.status === "open");
  const done = actions.filter((a) => a.status === "done");
  const row = (a: ActionSummary) => (
    <ActionRow key={a.code} a={a} open={openCode === a.code} readOnly={readOnly} onToggle={() => setOpenCode(openCode === a.code ? null : a.code)} />
  );

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-sm font-semibold">Actions</h1>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          Show done
        </label>
      </div>
      {!readOnly && (
        <div className="mb-6 flex gap-2">
          <Input value={title} placeholder="New action" onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
          <Button onClick={add} disabled={!title.trim()}>
            Add
          </Button>
        </div>
      )}
      {data && open.length === 0 && <p className="text-sm text-muted-foreground">Nothing open.</p>}
      {GROUPS.map((g) => {
        const items = open.filter((a) => a.priority === g.priority);
        return items.length ? (
          <section key={g.priority} className="mb-6">
            <h2 className="mb-1 text-xs font-medium text-muted-foreground">{g.label}</h2>
            <ul>{items.map(row)}</ul>
          </section>
        ) : null;
      })}
      {showDone && done.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-1 text-xs font-medium text-muted-foreground">Done</h2>
          <ul>{done.map(row)}</ul>
        </section>
      )}
    </main>
  );
}
