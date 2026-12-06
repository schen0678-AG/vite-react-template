// Projects: expandable project → requirement → feature tree with a detail
// pane. Drag a requirement onto a project, or a feature onto a requirement, to
// move it (codes never change); on touch screens use "Move to…" in the detail.

import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { toast } from "sonner";
import { DetailFields } from "../components/DetailFields";
import { CodeBadge, InlineText, StatusBadge, TagChip, ReviewFlags } from "../components/common";
import { errorText, pa, useApi } from "../lib/api";
import { parseDetail, stringifyDetail, type Detail } from "../lib/detail";
import type { NodeDetail, NodeType, TreeNode } from "../lib/types";
import { cn, hrefFor, shortDate } from "../lib/utils";
import { Button, Checkbox, ConfirmDialog, Input, Select } from "../ui";
import { useMe } from "../lib/me";

const CHILD_TYPE: Record<NodeType, NodeType | null> = { project: "requirement", requirement: "feature", feature: null };
const STATUSES: Record<NodeType, string[]> = {
  project: ["active", "parked"],
  requirement: ["proposed", "active", "implemented"],
  feature: ["proposed", "active", "implemented"],
};

/* ── Tree ──────────────────────────────────────────────────── */

/** Every tag in use (own tags), sorted, for the filter. */
function allTags(nodes: TreeNode[], out = new Set<string>()): string[] {
  for (const n of nodes) {
    n.tags.forEach((t) => out.add(t));
    allTags(n.children, out);
  }
  return [...out].sort();
}

/** Nodes whose effective tags include `tag`, plus their ancestors so the tree stays navigable. */
function filterByTag(nodes: TreeNode[], tag: string): TreeNode[] {
  return nodes.flatMap((n) => {
    const children = filterByTag(n.children, tag);
    return n.effective_tags.includes(tag) || children.length ? [{ ...n, children }] : [];
  });
}

function findPath(nodes: TreeNode[], code: string, path: string[] = []): string[] | null {
  for (const n of nodes) {
    if (n.code === code) return [...path, n.code];
    const found = findPath(n.children, code, [...path, n.code]);
    if (found) return found;
  }
  return null;
}

function TreeRow({
  node,
  depth,
  selected,
  isOpen,
  toggle,
  dragging,
  setDragging,
  readOnly,
}: {
  node: TreeNode;
  depth: number;
  selected: string | undefined;
  isOpen: (code: string) => boolean;
  toggle: (code: string) => void;
  dragging: React.MutableRefObject<TreeNode | null>;
  setDragging: (n: TreeNode | null) => void;
  readOnly: boolean;
}) {
  const [over, setOver] = useState(false);
  const open = isOpen(node.code);
  const accepts = (d: TreeNode | null) => !!d && CHILD_TYPE[node.type] === d.type && d.code !== node.code;

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setOver(false);
    const d = dragging.current;
    setDragging(null);
    if (!accepts(d)) return;
    try {
      await pa("POST", `/nodes/${d!.code}/move`, { new_parent_id: node.code });
      toast(`Moved ${d!.code} under ${node.code}`);
      if (!open) toggle(node.code);
    } catch (err) {
      toast(errorText(err));
    }
  };

  return (
    <li>
      <div
        draggable={!readOnly && node.type !== "project"}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", node.code);
          setDragging(node);
        }}
        onDragEnd={() => setDragging(null)}
        onDragOver={(e) => {
          if (accepts(dragging.current)) {
            e.preventDefault();
            setOver(true);
          }
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={cn(
          "group flex items-center gap-1.5 rounded-pa py-1.5 pr-2",
          selected === node.code ? "bg-muted" : "hover:bg-muted/60",
          over && "outline outline-2 outline-accent",
        )}
        style={{ paddingLeft: depth * 16 + 4 }}
      >
        {node.children.length ? (
          <button
            aria-label={open ? "Collapse" : "Expand"}
            onClick={() => toggle(node.code)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          >
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        ) : (
          <span className="w-6 shrink-0" />
        )}
        <CodeBadge code={node.code} link={false} />
        <Link href={hrefFor(node.code)} className="min-w-0 flex-1 truncate text-sm">
          {node.title}
        </Link>
        {node.tags.slice(0, 3).map((t) => (
          <TagChip key={t} tag={t} />
        ))}
        {node.status !== "active" && <StatusBadge status={node.status} />}
        {node.open_actions > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title="Open actions">
            {node.open_actions}
          </span>
        )}
      </div>
      {open && node.children.length > 0 && (
        <ul>
          {node.children.map((c) => (
            <TreeRow
              key={c.code}
              node={c}
              depth={depth + 1}
              selected={selected}
              isOpen={isOpen}
              toggle={toggle}
              dragging={dragging}
              setDragging={setDragging}
              readOnly={readOnly}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/* ── Detail ────────────────────────────────────────────────── */

function AddChild({ parent, type }: { parent: string; type: NodeType }) {
  const [title, setTitle] = useState("");
  const [, navigate] = useLocation();
  const add = async () => {
    if (!title.trim()) return;
    try {
      const res = await pa<{ node: { code: string }; warnings: string[] }>("POST", "/nodes", { type, parent_id: parent, title });
      setTitle("");
      res.warnings.forEach((w) => toast(w));
      navigate(hrefFor(res.node.code));
    } catch (err) {
      toast(errorText(err));
    }
  };
  return (
    <div className="mt-2 flex gap-2">
      <Input value={title} placeholder={`New ${type} title`} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
      <Button onClick={add} disabled={!title.trim()}>
        Add
      </Button>
    </div>
  );
}

function MoveTo({ node, tree }: { node: NodeDetail; tree: TreeNode[] }) {
  const targets = useMemo(() => {
    if (node.type === "requirement") return tree.map((p) => ({ code: p.code, title: p.title }));
    if (node.type === "feature") {
      return tree.flatMap((p) => p.children.map((r) => ({ code: r.code, title: `${r.title} (${p.title})` })));
    }
    return [];
  }, [node.type, tree]);
  if (!targets.length) return null;
  return (
    <Select
      value=""
      aria-label="Move to"
      className="max-w-56"
      onChange={async (e) => {
        const target = e.target.value;
        if (!target) return;
        try {
          await pa("POST", `/nodes/${node.code}/move`, { new_parent_id: target });
          toast(`Moved ${node.code} under ${target}`);
        } catch (err) {
          toast(errorText(err));
        }
      }}
    >
      <option value="">Move to…</option>
      {targets
        .filter((t) => t.code !== node.parent_code)
        .map((t) => (
          <option key={t.code} value={t.code}>
            {t.code} {t.title}
          </option>
        ))}
    </Select>
  );
}

/** Own tags (editable, comma-separated), inherited tags, and what they mean for automation. */
function TagsField({ node, readOnly }: { node: NodeDetail; readOnly: boolean }) {
  const inherited = node.effective_tags.filter((t) => !node.tags.includes(t));
  const save = (text: string) =>
    pa("PUT", `/nodes/${node.code}/tags`, { tags: text.split(/[,\s]+/).filter(Boolean) });
  return (
    <div className="mt-3 text-sm">
      <InlineText
        value={node.tags.join(", ")}
        placeholder="Add tags, e.g. bug, risk:low"
        readOnly={readOnly}
        onSave={save}
        display={
          node.tags.length || inherited.length ? (
            <span className="flex flex-wrap items-center gap-1">
              {node.tags.map((t) => (
                <TagChip key={t} tag={t} />
              ))}
              {inherited.map((t) => (
                <TagChip key={t} tag={t} inherited />
              ))}
            </span>
          ) : undefined
        }
      />
      <p className="mt-1 text-xs text-muted-foreground">
        Runs on: {node.runs_on} · Risk: {node.risk.replace("risk:", "")}
      </p>
    </div>
  );
}

function NodePane({ code, tree }: { code: string; tree: TreeNode[] }) {
  const { readOnly } = useMe();
  const { data: node, error } = useApi<NodeDetail>(`/nodes/${code}`);
  const [deleting, setDeleting] = useState(false);
  const [, navigate] = useLocation();

  if (error) return <p className="py-10 text-sm text-muted-foreground">{error.status === 404 ? `${code} not found.` : error.message}</p>;
  if (!node || node.code !== code) return <p className="py-10 text-sm text-muted-foreground">Loading…</p>;

  const detail = parseDetail(node.detail_yaml);
  const patch = (body: Record<string, unknown>) => pa("PATCH", `/nodes/${code}`, body);
  const saveDetail = (d: Detail) => patch({ detail_yaml: stringifyDetail(d) });
  const childType = CHILD_TYPE[node.type];

  return (
    <article>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <CodeBadge code={node.code} link={false} />
        {node.parent_code && (
          <>
            under <CodeBadge code={node.parent_code} />
          </>
        )}
        <span className="ml-auto">Updated {shortDate(node.updated_at)}</span>
      </div>
      <InlineText
        className="mt-3 text-xl font-semibold tracking-tight"
        value={node.title}
        readOnly={readOnly}
        onSave={(title) => patch({ title })}
      />
      <InlineText
        className="mt-2 text-sm text-muted-foreground"
        value={node.summary}
        multiline
        placeholder="Add a one- or two-sentence summary"
        readOnly={readOnly}
        onSave={(summary) => patch({ summary })}
      />

      <TagsField node={node} readOnly={readOnly} />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Select value={node.status} disabled={readOnly} aria-label="Status" onChange={(e) => patch({ status: e.target.value }).catch((err) => toast(errorText(err)))}>
          {STATUSES[node.type].map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
        {node.type !== "project" && (
          <Select value={node.impl ?? "new"} disabled={readOnly} aria-label="Implementation" onChange={(e) => patch({ impl: e.target.value }).catch((err) => toast(errorText(err)))}>
            <option value="new">new</option>
            <option value="change">change</option>
          </Select>
        )}
        {!readOnly && <MoveTo node={node} tree={tree} />}
        {node.type === "requirement" && (
          <Link href={`/plans/${node.code}`} className="text-sm text-accent hover:underline">
            Implementation plan
          </Link>
        )}
      </div>
      {node.agent_status === "failed" && node.last_error && (
        <p className="mt-3 rounded-pa bg-warn-soft px-3 py-2 text-sm text-warn">
          {node.agent} failed: {node.last_error}
        </p>
      )}
      <ReviewFlags flags={node.review_flags} readOnly={readOnly} className="mt-3" />

      <div className="mt-6">
        <DetailFields
          kind={node.type}
          detail={detail}
          showProposal={node.status === "proposed" || !!detail.proposal}
          readOnly={readOnly}
          onSave={saveDetail}
        />
      </div>

      {childType && (
        <section className="border-t border-border py-4">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">
            {childType === "requirement" ? "Requirements" : "Features"}
          </h3>
          {node.children.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
          <ul className="space-y-1.5">
            {node.children.map((c) => (
              <li key={c.code} className="flex items-center gap-2 text-sm">
                <CodeBadge code={c.code} />
                <Link href={hrefFor(c.code)} className="min-w-0 flex-1 truncate hover:underline">
                  {c.title}
                </Link>
                {c.status !== "active" && <StatusBadge status={c.status} />}
              </li>
            ))}
          </ul>
          {!readOnly && <AddChild parent={node.code} type={childType} />}
        </section>
      )}

      {node.related_actions.length > 0 && (
        <section className="border-t border-border py-4">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">Open actions</h3>
          <ul className="space-y-1.5">
            {node.related_actions.map((a) => (
              <li key={a.code} className="flex items-center gap-2 text-sm">
                <CodeBadge code={a.code} />
                <span className="min-w-0 flex-1 truncate">{a.title}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {node.attachments.length > 0 && (
        <section className="border-t border-border py-4">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">Attachments</h3>
          <ul className="space-y-2">
            {node.attachments.map((a) => (
              <li key={a.id} className="text-sm">
                <a href={a.link} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  {a.file_name}
                </a>
                {a.summary && <p className="text-xs text-muted-foreground">{a.summary}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {!readOnly && (
        <div className="border-t border-border pt-4">
          <Button size="sm" variant="quiet" onClick={() => setDeleting(true)}>
            Delete {node.type}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${node.code}?`}
        description={
          node.children.length
            ? `It and everything under it (${node.children.length} item${node.children.length > 1 ? "s" : ""}) will be deleted. The assistant can restore it.`
            : "The assistant can restore it later."
        }
        confirmLabel="Delete"
        onConfirm={async () => {
          try {
            await pa("DELETE", `/nodes/${node.code}`);
            toast(`${node.code} deleted`);
            navigate(node.parent_code ? hrefFor(node.parent_code) : "/assistant/projects");
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
    </article>
  );
}

/* ── Page ──────────────────────────────────────────────────── */

export default function ProjectsPage() {
  const { readOnly } = useMe();
  const params = useParams<{ code?: string }>();
  const code = params.code?.toUpperCase();
  const [, navigate] = useLocation();
  const [showAll, setShowAll] = useState(false);
  const [tag, setTag] = useState("");
  const { data } = useApi<{ projects: TreeNode[] }>(showAll ? "/tree?all=1" : "/tree");
  const fullTree = useMemo(() => data?.projects ?? [], [data]);
  const tags = useMemo(() => allTags(fullTree), [fullTree]);
  const tree = useMemo(() => (tag ? filterByTag(fullTree, tag) : fullTree), [fullTree, tag]);
  // Explicit open / closed choices; otherwise the selected item's branch is open.
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  const dragging = useRef<TreeNode | null>(null);
  const [newProject, setNewProject] = useState("");

  useEffect(() => {
    if (code?.startsWith("ACT-")) navigate(hrefFor(code), { replace: true });
  }, [code, navigate]);

  const autoOpen = useMemo(() => new Set(code && data ? (findPath(data.projects, code) ?? []).slice(0, -1) : []), [code, data]);
  const isOpen = (c: string) => toggled.get(c) ?? autoOpen.has(c);
  const toggle = (c: string) => setToggled((m) => new Map(m).set(c, !isOpen(c)));

  const addProject = async () => {
    if (!newProject.trim()) return;
    try {
      const res = await pa<{ node: { code: string } }>("POST", "/nodes", { type: "project", title: newProject });
      setNewProject("");
      navigate(hrefFor(res.node.code));
    } catch (err) {
      toast(errorText(err));
    }
  };

  return (
    <main className="mx-auto grid max-w-6xl gap-8 px-4 py-6 sm:px-6 md:grid-cols-[320px_minmax(0,1fr)]">
      <div className={cn(code && "hidden md:block")}>
        <div className="mb-3 flex items-center justify-between">
          <h1 className="text-sm font-semibold">Projects</h1>
          <div className="flex items-center gap-3">
            <Select value={tag} aria-label="Filter by tag" onChange={(e) => setTag(e.target.value)} className="h-7 text-xs">
              <option value="">All tags</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              Show implemented
            </label>
          </div>
        </div>
        {tag && tree.length === 0 && <p className="py-2 text-sm text-muted-foreground">Nothing tagged {tag}.</p>}
        <ul className="-mx-1">
          {tree.map((p) => (
            <TreeRow
              key={p.code}
              node={p}
              depth={0}
              selected={code}
              isOpen={isOpen}
              toggle={toggle}
              dragging={dragging}
              setDragging={(n) => (dragging.current = n)}
              readOnly={readOnly}
            />
          ))}
        </ul>
        {!readOnly && (
          <div className="mt-4 flex gap-2">
            <Input value={newProject} placeholder="New project" onChange={(e) => setNewProject(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addProject()} />
            <Button onClick={addProject} disabled={!newProject.trim()}>
              Add
            </Button>
          </div>
        )}
        {!readOnly && tree.length > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">Drag a requirement onto a project, or a feature onto a requirement, to move it.</p>
        )}
      </div>
      <div className={cn(!code && "hidden md:block")}>
        {code ? (
          <>
            <Link href="/assistant/projects" className="mb-4 inline-block text-sm text-muted-foreground md:hidden">
              ← Projects
            </Link>
            <NodePane code={code} tree={fullTree} />
          </>
        ) : (
          <p className="py-10 text-sm text-muted-foreground">Select a project, requirement or feature.</p>
        )}
      </div>
    </main>
  );
}
