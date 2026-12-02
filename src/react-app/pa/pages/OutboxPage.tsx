// Outbox: ready email drafts, newest first. The website never sends email —
// Steven opens a draft in his own email client (mailto or .eml), sends it
// himself, then marks it sent (which also closes the linked action).

import { useState } from "react";
import { toast } from "sonner";
import { CodeBadge, StatusBadge } from "../components/common";
import { errorText, getViewAs, pa, useApi } from "../lib/api";
import type { Draft } from "../lib/types";
import { shortDate } from "../lib/utils";
import { Button, Card } from "../ui";
import { useMe } from "../lib/me";

async function downloadEml(draft: Draft) {
  // A plain link would miss the view-as header; fetch, then save the blob.
  const viewAs = getViewAs();
  const res = await fetch(`/api/pa/drafts/${draft.id}.eml`, {
    credentials: "same-origin",
    headers: viewAs ? { "X-PA-View-As": viewAs } : {},
  });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `${(draft.subject || "draft").replace(/[^\w .,()-]+/g, " ").trim().slice(0, 80) || "draft"}.eml`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function DraftCard({ draft, readOnly }: { draft: Draft; readOnly: boolean }) {
  const [busy, setBusy] = useState(false);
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
  const copy = () =>
    run(async () => {
      const head = [`To: ${draft.to}`, ...(draft.cc ? [`Cc: ${draft.cc}`] : []), `Subject: ${draft.subject}`];
      const text = `${head.join("\n")}\n\n${draft.body}`;
      await navigator.clipboard.writeText(text);
      toast("Copied");
    });

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {draft.action && <CodeBadge code={draft.action} />}
        {draft.status === "sent" && <StatusBadge status="sent" />}
        <span className="ml-auto">{draft.status === "sent" ? `Sent ${shortDate(draft.sent_at)}` : shortDate(draft.updated_at)}</span>
      </div>
      <h2 className="mt-2 text-base font-semibold">{draft.subject}</h2>
      <dl className="mt-2 grid grid-cols-[32px_1fr] gap-x-2 gap-y-0.5 text-sm">
        <dt className="text-muted-foreground">To</dt>
        <dd className="break-all">{draft.to}</dd>
        {draft.cc && (
          <>
            <dt className="text-muted-foreground">Cc</dt>
            <dd className="break-all">{draft.cc}</dd>
          </>
        )}
      </dl>
      <div className="mt-4 whitespace-pre-wrap border-t border-border pt-4 text-sm leading-relaxed">{draft.body}</div>
      {draft.status === "ready" && (
        <div className="mt-5 flex flex-wrap gap-2">
          {draft.mailto && (
            <a href={draft.mailto} className="inline-flex h-9 items-center rounded-pa bg-accent px-3.5 text-sm font-medium text-accent-foreground hover:opacity-90">
              Open in email app
            </a>
          )}
          <Button variant={draft.mailto ? "outline" : "primary"} disabled={busy} onClick={() => run(() => downloadEml(draft))}>
            Download .eml
          </Button>
          <Button disabled={busy} onClick={copy}>
            Copy
          </Button>
          {!readOnly && (
            <>
              <Button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await pa("POST", `/drafts/${draft.id}/sent`);
                    toast(draft.action ? `Marked sent; ${draft.action} is done` : "Marked sent");
                  })
                }
              >
                Mark sent
              </Button>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await pa("DELETE", `/drafts/${draft.id}`);
                    toast("Draft discarded", {
                      action: { label: "Undo", onClick: () => void pa("POST", `/drafts/${draft.id}/restore`).catch((e) => toast(errorText(e))) },
                    });
                  })
                }
              >
                Discard
              </Button>
            </>
          )}
        </div>
      )}
      {draft.status === "ready" && !draft.mailto && (
        <p className="mt-2 text-xs text-muted-foreground">Too long for a mail link — download the .eml and open it.</p>
      )}
    </Card>
  );
}

export default function OutboxPage() {
  const { readOnly } = useMe();
  const { data: ready } = useApi<{ drafts: Draft[] }>("/drafts");
  const [showSent, setShowSent] = useState(false);
  const { data: sent } = useApi<{ drafts: Draft[] }>(showSent ? "/drafts?status=sent" : null);

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <h1 className="text-sm font-semibold">Outbox</h1>
      <p className="mt-1 text-sm text-muted-foreground">Drafts open in your own email app. Agentlytics never sends email.</p>
      <div className="mt-6 space-y-4">
        {ready && ready.drafts.length === 0 && <p className="text-sm text-muted-foreground">No drafts waiting.</p>}
        {ready?.drafts.map((d) => <DraftCard key={d.id} draft={d} readOnly={readOnly} />)}
      </div>
      <div className="mt-10 border-t border-border pt-4">
        <button className="text-sm text-muted-foreground hover:text-foreground" onClick={() => setShowSent(!showSent)}>
          {showSent ? "Hide sent" : "Show sent"}
        </button>
        {showSent && (
          <div className="mt-4 space-y-4">
            {sent && sent.drafts.length === 0 && <p className="text-sm text-muted-foreground">Nothing sent yet.</p>}
            {sent?.drafts.map((d) => <DraftCard key={d.id} draft={d} readOnly={readOnly} />)}
          </div>
        )}
      </div>
    </main>
  );
}
