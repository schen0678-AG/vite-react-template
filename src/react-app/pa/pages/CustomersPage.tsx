// Customer communication sheets (FEA-060): one per customer, filled silently by
// the Solar Domain Expert's customer-sheet skill. Steven reviews and edits a
// sheet here; its unknown items plus the extra open questions are the customer
// questionnaire, which he copies or turns into an Outbox draft and sends
// himself. Nothing on this page sends anything.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Link, useLocation, useParams } from "wouter";
import { StatusBadge } from "../components/common";
import { errorText, notifyChanged, pa, useApi } from "../lib/api";
import { useMe } from "../lib/me";
import { shortDate } from "../lib/utils";
import { Button, Card, Input, Select, Textarea } from "../ui";

const SECTIONS = [
  ["site_industry", "Site and industry"],
  ["energy_use_bill", "Energy use and bill"],
  ["roof_space", "Roof and space"],
  ["operating_hours", "Operating hours"],
  ["goals", "Goals"],
  ["concerns", "Concerns"],
  ["decision_makers", "Decision makers"],
  ["stage", "Stage"],
] as const;
type Section = (typeof SECTIONS)[number][0];

interface SheetItem {
  topic: string;
  point?: string;
  status: "confirmed" | "unknown";
  question?: string;
  from: string;
  date: string;
}
interface Sheet {
  customer: string;
  sections: Record<Section, SheetItem[]>;
  open_questions: string[];
}
interface SheetSummary {
  id: number;
  customer: string;
  updated_at: string;
  confirmed: number;
  unknown: number;
  open_questions: number;
  guide_id?: number | null;
}
interface SheetView extends SheetSummary {
  sheet: Sheet;
  questionnaire: { section: string; label: string; question: string }[];
  questionnaire_text: string;
}

function SheetList() {
  const { data, error } = useApi<{ sheets: SheetSummary[] }>("/sheets");
  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <h1 className="text-sm font-semibold">Customers</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Communication sheets the Solar Domain Expert fills from your notes, emails and call summaries. Nothing is sent from here.
      </p>
      {error && <p className="mt-6 text-sm text-warn">{errorText(error)}</p>}
      <div className="mt-6 space-y-2">
        {data && data.sheets.length === 0 && (
          <p className="text-sm text-muted-foreground">No sheets yet. Mention a customer's site, bill or roof in the Talk and one appears here.</p>
        )}
        {data?.sheets.map((s) => (
          <Link key={s.id} href={`/assistant/customers/${s.id}`}>
            <Card className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 hover:border-accent">
              <span className="font-medium">{s.customer}</span>
              <span className="text-xs text-muted-foreground">
                {s.confirmed} confirmed · {s.open_questions} open {s.open_questions === 1 ? "question" : "questions"}
              </span>
              {s.guide_id && <span className="rounded-[5px] bg-accent-soft px-1.5 py-px text-[11px] font-medium text-accent">pre-sale guide</span>}
              <span className="ml-auto text-xs text-muted-foreground">{shortDate(s.updated_at)}</span>
            </Card>
          </Link>
        ))}
      </div>
    </main>
  );
}

const blankItem = (): SheetItem => ({ topic: "", status: "unknown", question: "", from: "", date: "" });

function ItemEditor({ item, onChange, onRemove }: { item: SheetItem; onChange: (i: SheetItem) => void; onRemove: () => void }) {
  return (
    <div className="space-y-2 rounded-pa border border-border p-3">
      <div className="flex gap-2">
        <Input value={item.topic} placeholder="Topic, e.g. monthly bill" onChange={(e) => onChange({ ...item, topic: e.target.value })} />
        <Select value={item.status} onChange={(e) => onChange({ ...item, status: e.target.value as SheetItem["status"] })} className="w-36">
          <option value="confirmed">confirmed</option>
          <option value="unknown">unknown</option>
        </Select>
      </div>
      {item.status === "confirmed" ? (
        <Textarea rows={2} value={item.point ?? ""} placeholder="What is confirmed" onChange={(e) => onChange({ ...item, point: e.target.value })} />
      ) : (
        <Input value={item.question ?? ""} placeholder="Question for the customer" onChange={(e) => onChange({ ...item, question: e.target.value })} />
      )}
      <Button size="sm" variant="quiet" onClick={onRemove}>
        Remove
      </Button>
    </div>
  );
}

function SheetDetail({ id }: { id: number }) {
  const { readOnly } = useMe();
  const [, navigate] = useLocation();
  const { data, error, reload } = useApi<SheetView>(`/sheets/${id}`);
  const [draft, setDraft] = useState<Sheet | null>(null);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(null), [id]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (error) return <main className="mx-auto max-w-3xl px-4 py-6 text-sm text-warn sm:px-6">{errorText(error)}</main>;
  if (!data) return <main className="mx-auto max-w-3xl px-4 py-6 text-sm text-muted-foreground sm:px-6">Loading…</main>;

  const editing = draft !== null;
  const sheet = draft ?? data.sheet;
  const setItems = (s: Section, items: SheetItem[]) => setDraft({ ...sheet, sections: { ...sheet.sections, [s]: items } });
  const save = () =>
    run(async () => {
      const clean: Sheet = {
        ...sheet,
        sections: Object.fromEntries(
          SECTIONS.map(([s]) => [
            s,
            sheet.sections[s]
              .filter((i) => i.topic.trim())
              .map((i) => (i.status === "confirmed" ? { ...i, question: undefined } : { ...i, point: i.point?.trim() ? i.point : undefined, question: i.question?.trim() || undefined })),
          ]),
        ) as Sheet["sections"],
        open_questions: sheet.open_questions.filter((q) => q.trim()),
      };
      await pa("PUT", `/sheets/${id}`, { sheet: clean });
      setDraft(null);
      await reload();
      toast("Sheet saved");
    });

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <Link href="/assistant/customers" className="text-sm text-muted-foreground hover:text-foreground">
        ← Customers
      </Link>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {editing ? (
          <Input value={sheet.customer} onChange={(e) => setDraft({ ...sheet, customer: e.target.value })} className="max-w-sm" />
        ) : (
          <h1 className="text-lg font-semibold">{data.customer}</h1>
        )}
        <span className="text-xs text-muted-foreground">updated {shortDate(data.updated_at)}</span>
        <Link href={`/assistant/customers/${id}/guide`} className="text-sm text-accent hover:underline">
          Pre-sale guide
        </Link>
        {!readOnly && (
          <div className="ml-auto flex gap-2">
            {editing ? (
              <>
                <Button size="sm" variant="primary" disabled={busy} onClick={save}>
                  Save
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setDraft(null)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" onClick={() => setDraft(structuredClone(data.sheet))}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await pa("DELETE", `/sheets/${id}`);
                      notifyChanged();
                      navigate("/assistant/customers");
                    })
                  }
                >
                  Delete
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      <section className="mt-6">
        <h2 className="text-sm font-semibold">Open questions for the customer</h2>
        {data.questionnaire.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nothing unknown right now.</p>
        ) : (
          <Card className="mt-2 p-4">
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              {data.questionnaire.map((q, i) => (
                <li key={i}>
                  {q.question} <span className="text-xs text-muted-foreground">({q.label})</span>
                </li>
              ))}
            </ol>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() =>
                  run(async () => {
                    await navigator.clipboard.writeText(data.questionnaire_text);
                    toast("Questionnaire copied");
                  })
                }
              >
                Copy
              </Button>
              {!readOnly && (
                <>
                  <Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="Customer email for the draft" className="h-8 max-w-64" />
                  <Button
                    size="sm"
                    disabled={busy || !to.trim()}
                    onClick={() =>
                      run(async () => {
                        await pa("POST", `/sheets/${id}/draft`, { to });
                        toast("Draft saved to the Outbox");
                      })
                    }
                  >
                    Create Outbox draft
                  </Button>
                </>
              )}
            </div>
          </Card>
        )}
      </section>

      <div className="mt-8 space-y-6">
        {SECTIONS.map(([s, label]) => (
          <section key={s}>
            <h2 className="text-sm font-semibold">{label}</h2>
            <div className="mt-2 space-y-2">
              {editing ? (
                <>
                  {sheet.sections[s].map((it, i) => (
                    <ItemEditor
                      key={i}
                      item={it}
                      onChange={(n) => setItems(s, sheet.sections[s].map((x, j) => (j === i ? n : x)))}
                      onRemove={() => setItems(s, sheet.sections[s].filter((_, j) => j !== i))}
                    />
                  ))}
                  <Button size="sm" variant="ghost" onClick={() => setItems(s, [...sheet.sections[s], blankItem()])}>
                    Add item
                  </Button>
                </>
              ) : sheet.sections[s].length === 0 ? (
                <p className="text-sm text-muted-foreground">Not discussed yet.</p>
              ) : (
                sheet.sections[s].map((it, i) => (
                  <div key={i} className="flex items-start gap-2 text-sm">
                    <StatusBadge status={it.status} />
                    <div className="min-w-0">
                      <span className="font-medium">{it.topic}:</span> {it.status === "confirmed" ? it.point : it.question}
                      <div className="text-xs text-muted-foreground">
                        {it.from}
                        {it.from.includes(it.date) ? "" : `, ${it.date}`}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        ))}
        {editing && (
          <section>
            <h2 className="text-sm font-semibold">Other open questions</h2>
            <Textarea
              className="mt-2"
              rows={4}
              value={sheet.open_questions.join("\n")}
              placeholder="One question per line"
              onChange={(e) => setDraft({ ...sheet, open_questions: e.target.value.split("\n") })}
            />
          </section>
        )}
      </div>
    </main>
  );
}

export default function CustomersPage() {
  const params = useParams<{ id?: string }>();
  const id = params.id && /^\d+$/.test(params.id) ? Number(params.id) : null;
  return id ? <SheetDetail id={id} /> : <SheetList />;
}
