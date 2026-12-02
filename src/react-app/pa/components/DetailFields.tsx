// Readable blocks for every detail_yaml field, edited as forms. Each section
// edits a copy and saves the whole detail back (the server validates it
// against the same JSON Schema as MCP writes). YAML is never shown.

import { errorText } from "../lib/api";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { ContextPoint, Detail, Proposal, Scenario } from "../lib/detail";
import { Button, ErrorText, Input, Label, Textarea } from "../ui";
import { Linkify } from "./common";

type Kind = "project" | "requirement" | "feature" | "action";

/* ── List editor: add / remove / reorder ───────────────────── */

function ListEditor<T>({
  items,
  onChange,
  blank,
  render,
  addLabel,
}: {
  items: T[];
  onChange: (items: T[]) => void;
  blank: () => T;
  render: (item: T, set: (item: T) => void, index: number) => ReactNode;
  addLabel: string;
}) {
  const move = (from: number, to: number) => {
    const next = [...items];
    const [it] = next.splice(from, 1);
    next.splice(to, 0, it);
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {items.map((item, i) => (
        <div key={i} className="flex gap-2">
          <div className="min-w-0 flex-1">{render(item, (v) => onChange(items.map((x, j) => (j === i ? v : x))), i)}</div>
          <div className="flex shrink-0 flex-col gap-1">
            <Button size="icon" variant="ghost" aria-label="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>
              <ArrowUp size={14} />
            </Button>
            <Button size="icon" variant="ghost" aria-label="Move down" disabled={i === items.length - 1} onClick={() => move(i, i + 1)}>
              <ArrowDown size={14} />
            </Button>
            <Button size="icon" variant="ghost" aria-label="Remove" onClick={() => onChange(items.filter((_, j) => j !== i))}>
              <X size={14} />
            </Button>
          </div>
        </div>
      ))}
      <Button size="sm" variant="ghost" onClick={() => onChange([...items, blank()])}>
        + {addLabel}
      </Button>
    </div>
  );
}

/* ── Section: view ⇄ edit ──────────────────────────────────── */

function Section<V>({
  title,
  value,
  empty,
  readOnly,
  view,
  edit,
  onSave,
}: {
  title: string;
  value: V;
  empty: boolean;
  readOnly: boolean;
  view: (value: V) => ReactNode;
  edit: (draft: V, set: (v: V) => void) => ReactNode;
  onSave: (value: V) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<V | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await onSave(draft as V);
      setDraft(null);
      setError("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="border-t border-border py-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {!readOnly && draft === null && (
          <Button size="sm" variant="quiet" onClick={() => setDraft(structuredClone(value))}>
            {empty ? "Add" : "Edit"}
          </Button>
        )}
      </div>
      {draft === null ? (
        empty ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <div className="text-sm">{view(value)}</div>
        )
      ) : (
        <div>
          {edit(draft, setDraft)}
          <ErrorText>{error}</ErrorText>
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant="primary" onClick={save} disabled={saving}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => (setDraft(null), setError(""))}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/* ── Field renderers ───────────────────────────────────────── */

const ExternalLink = ({ href }: { href: string }) =>
  /^https?:\/\//.test(href) ? (
    <a href={href} target="_blank" rel="noreferrer" className="break-all text-accent hover:underline">
      {href}
    </a>
  ) : (
    <span className="break-all">{href}</span>
  );

function ContextView({ items }: { items: ContextPoint[] }) {
  return (
    <ul className="space-y-2">
      {items.map((c, i) => (
        <li key={i}>
          <Linkify text={c.point} />
          {(c.from || c.link) && (
            <div className="mt-0.5 text-xs text-muted-foreground">
              {c.from}
              {c.from && c.link && " · "}
              {c.link && <ExternalLink href={c.link} />}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function ContextEdit({ items, set }: { items: ContextPoint[]; set: (v: ContextPoint[]) => void }) {
  return (
    <ListEditor
      items={items}
      onChange={set}
      blank={(): ContextPoint => ({ point: "" })}
      addLabel="Context point"
      render={(c, setC) => (
        <div className="space-y-1.5">
          <Textarea rows={2} placeholder="Point" value={c.point} onChange={(e) => setC({ ...c, point: e.target.value })} />
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <Input placeholder="From (who / where)" value={c.from ?? ""} onChange={(e) => setC({ ...c, from: e.target.value })} />
            <Input placeholder="Link" value={c.link ?? ""} onChange={(e) => setC({ ...c, link: e.target.value })} />
          </div>
        </div>
      )}
    />
  );
}

function StringsEdit({ items, set, label, placeholder }: { items: string[]; set: (v: string[]) => void; label: string; placeholder: string }) {
  return (
    <ListEditor
      items={items}
      onChange={set}
      blank={() => ""}
      addLabel={label}
      render={(s, setS) => <Input placeholder={placeholder} value={s} onChange={(e) => setS(e.target.value)} />}
    />
  );
}

function ScenariosView({ items }: { items: Scenario[] }) {
  return (
    <ol className="space-y-3">
      {items.map((s, i) => (
        <li key={i} className="grid grid-cols-[52px_1fr] gap-x-2 gap-y-0.5">
          <span className="text-muted-foreground">Given</span>
          <span>{s.given}</span>
          <span className="text-muted-foreground">When</span>
          <span>{s.when}</span>
          <span className="text-muted-foreground">Then</span>
          <span>{s.then}</span>
        </li>
      ))}
    </ol>
  );
}

function ScenariosEdit({ items, set }: { items: Scenario[]; set: (v: Scenario[]) => void }) {
  return (
    <ListEditor
      items={items}
      onChange={set}
      blank={() => ({ given: "", when: "", then: "" })}
      addLabel="Scenario"
      render={(s, setS) => (
        <div className="space-y-1.5">
          {(["given", "when", "then"] as const).map((k) => (
            <Input key={k} placeholder={k[0].toUpperCase() + k.slice(1)} value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value })} />
          ))}
        </div>
      )}
    />
  );
}

/* ── Per-schema layout ─────────────────────────────────────── */

export function DetailFields({
  kind,
  detail,
  showProposal,
  readOnly = false,
  onSave,
}: {
  kind: Kind;
  detail: Detail;
  showProposal?: boolean;
  readOnly?: boolean;
  onSave: (detail: Detail) => Promise<unknown>;
}) {
  const put = <K extends keyof Detail>(key: K) => (value: Detail[K]) => onSave({ ...detail, [key]: value });

  const text = (key: "description" | "notes" | "repo" | "source_link" | "trigger", title: string, multiline: boolean, link = false) => (
    <Section
      key={key}
      title={title}
      value={detail[key] ?? ""}
      empty={!detail[key]}
      readOnly={readOnly}
      view={(v) => (link ? <ExternalLink href={v} /> : <p className="whitespace-pre-wrap"><Linkify text={v} /></p>)}
      edit={(v, set) =>
        multiline ? <Textarea rows={5} value={v} onChange={(e) => set(e.target.value)} /> : <Input value={v} onChange={(e) => set(e.target.value)} />
      }
      onSave={put(key)}
    />
  );
  const context = (
    <Section
      key="context"
      title="Context"
      value={detail.context ?? []}
      empty={!detail.context?.length}
      readOnly={readOnly}
      view={(v) => <ContextView items={v} />}
      edit={(v, set) => <ContextEdit items={v} set={set} />}
      onSave={put("context")}
    />
  );
  const strings = (key: "links" | "recipients", title: string, label: string, placeholder: string) => (
    <Section
      key={key}
      title={title}
      value={detail[key] ?? []}
      empty={!detail[key]?.length}
      readOnly={readOnly}
      view={(v) => (
        <ul className="space-y-1">
          {v.map((s, i) => (
            <li key={i}>{key === "links" ? <ExternalLink href={s} /> : s}</li>
          ))}
        </ul>
      )}
      edit={(v, set) => <StringsEdit items={v} set={set} label={label} placeholder={placeholder} />}
      onSave={put(key)}
    />
  );

  if (kind === "project") return <>{[context, text("repo", "Repository", false, true)]}</>;
  if (kind === "action") {
    return (
      <>
        {[
          text("notes", "Notes", true),
          text("source_link", "Source", false, true),
          strings("recipients", "Recipients", "Recipient", "Name or email"),
          text("trigger", "Trigger", false),
        ]}
      </>
    );
  }
  return (
    <>
      {text("description", "Description", true)}
      <Section
        title="Test scenarios"
        value={detail.test_scenarios ?? []}
        empty={!detail.test_scenarios?.length}
        readOnly={readOnly}
        view={(v) => <ScenariosView items={v} />}
        edit={(v, set) => <ScenariosEdit items={v} set={set} />}
        onSave={put("test_scenarios")}
      />
      {context}
      {strings("links", "Links", "Link", "https://…")}
      {kind === "requirement" && showProposal && (
        <Section<Proposal>
          title="Proposal"
          value={detail.proposal ?? {}}
          empty={!detail.proposal}
          readOnly={readOnly}
          view={(p) => (
            <div className="space-y-1.5">
              {p.proposed_by && <div><span className="text-muted-foreground">Proposed by </span>{p.proposed_by}</div>}
              {!!p.options?.length && (
                <ol className="list-decimal space-y-0.5 pl-5">
                  {p.options.map((o, i) => (
                    <li key={i}>{o}</li>
                  ))}
                </ol>
              )}
              {p.preference && <div><span className="text-muted-foreground">Preference </span>{p.preference}</div>}
            </div>
          )}
          edit={(p, set) => (
            <div className="space-y-3">
              <div>
                <Label>Proposed by</Label>
                <Input value={p.proposed_by ?? ""} onChange={(e) => set({ ...p, proposed_by: e.target.value })} />
              </div>
              <div>
                <Label>Options</Label>
                <StringsEdit items={p.options ?? []} set={(options) => set({ ...p, options })} label="Option" placeholder="Option" />
              </div>
              <div>
                <Label>Preference</Label>
                <Input value={p.preference ?? ""} onChange={(e) => set({ ...p, preference: e.target.value })} />
              </div>
            </div>
          )}
          onSave={put("proposal")}
        />
      )}
    </>
  );
}
