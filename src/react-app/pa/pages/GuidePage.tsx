// Pre-sale benefit and solution guide (FEA-061), drafted by the Solar Domain
// Expert's presale-guide skill for one customer. Shown as a web page; the same
// guide downloads as a Word document built in this browser. Nothing on this
// page sends anything.

import { useState } from "react";
import { toast } from "sonner";
import { Link, useLocation, useParams } from "wouter";
import { errorText, pa, useApi } from "../lib/api";
import { BASIS_LABELS, DRAFT_NOTE, guideDocx, guideFileName, guideOutline, type Guide } from "../lib/guide";
import { useMe } from "../lib/me";
import { cn, shortDate } from "../lib/utils";
import { Button, Card } from "../ui";

interface GuideView {
  id: number;
  customer_sheet_id: number;
  customer: string;
  format: "web" | "word";
  updated_at: string;
  guide: Guide;
}

async function download(g: Guide) {
  const buf = await guideDocx(g);
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = guideFileName(g);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function GuidePage() {
  const params = useParams<{ id: string }>();
  const sheetId = Number(params.id);
  const { readOnly } = useMe();
  const [, navigate] = useLocation();
  const [busy, setBusy] = useState(false);
  const { data, error } = useApi<GuideView>(Number.isInteger(sheetId) ? `/sheets/${sheetId}/guide` : null);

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

  const back = (
    <Link href={`/assistant/customers/${sheetId}`} className="text-sm text-muted-foreground hover:text-foreground">
      ← Customer sheet
    </Link>
  );
  if (error) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
        {back}
        <p className="mt-4 text-sm text-muted-foreground">
          {error.status === 404 ? 'No pre-sale guide yet. Ask in the Talk: "@Solar Expert prepare the pre-sale guide for this customer".' : errorText(error)}
        </p>
      </main>
    );
  }
  if (!data) return <main className="mx-auto max-w-3xl px-4 py-6 text-sm text-muted-foreground sm:px-6">Loading…</main>;
  const g = data.guide;

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      {back}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-semibold">{g.customer}: pre-sale guide</h1>
        <span className="text-xs text-muted-foreground">drafted {shortDate(data.updated_at)}</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant={g.format === "word" ? "primary" : undefined} disabled={busy} onClick={() => run(() => download(g))}>
            Download Word
          </Button>
          {!readOnly && (
            <Button
              size="sm"
              variant="quiet"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await pa("DELETE", `/guides/${data.id}`);
                  navigate(`/assistant/customers/${sheetId}`);
                })
              }
            >
              Delete
            </Button>
          )}
        </div>
      </div>
      <p className="mt-2 rounded-pa bg-warn-soft px-3 py-2 text-xs text-warn">{DRAFT_NOTE}</p>

      <div className="mt-6 space-y-6">
        {guideOutline(g).map((s) => (
          <section key={s.heading}>
            <h2 className="text-sm font-semibold">{s.heading}</h2>
            {s.paragraphs?.map((p, i) => (
              <p key={i} className="mt-2 whitespace-pre-line text-sm">
                {p}
              </p>
            ))}
            {s.items && (
              <Card className="mt-2 p-4">
                {(() => {
                  const List = s.numbered ? "ol" : "ul";
                  return (
                    <List className={cn("space-y-1.5 pl-5 text-sm", s.numbered ? "list-decimal" : "list-disc")}>
                      {s.items.map((it, i) => (
                        <li key={i}>
                          {it.text}{" "}
                          {it.tag && (
                            <span
                              className={cn(
                                "ml-1 inline-flex rounded-[5px] px-1.5 py-px text-[11px] font-medium",
                                it.tag === BASIS_LABELS.assumption ? "bg-warn-soft text-warn" : "bg-accent-soft text-accent",
                              )}
                            >
                              {it.tag}
                            </span>
                          )}
                        </li>
                      ))}
                    </List>
                  );
                })()}
              </Card>
            )}
          </section>
        ))}
      </div>
    </main>
  );
}
