// Home: the chat assistant, with a short overview beside it — open items per
// project, proposed requirements awaiting a decision, recent updates.

import { useState } from "react";
import { Link } from "wouter";
import { toast } from "sonner";
import { ChatPanel } from "../components/ChatPanel";
import { CodeBadge, StatusBadge } from "../components/common";
import { errorText, pa, useApi } from "../lib/api";
import { parseDetail, stringifyDetail } from "../lib/detail";
import type { Context, NodeDetail, NodeSummary } from "../lib/types";
import { hrefFor, shortDate } from "../lib/utils";
import { Button, ConfirmDialog, SectionTitle } from "../ui";
import { useMe } from "../lib/me";

function Proposed({ item, readOnly }: { item: NodeSummary; readOnly: boolean }) {
  const [rejecting, setRejecting] = useState(false);
  const accept = async () => {
    try {
      // Accept → active; the proposal block is only allowed while proposed.
      const node = await pa<NodeDetail>("GET", `/nodes/${item.code}`);
      const detail = parseDetail(node.detail_yaml);
      delete detail.proposal;
      await pa("PATCH", `/nodes/${item.code}`, { status: "active", detail_yaml: stringifyDetail(detail) });
      toast(`${item.code} accepted`);
    } catch (err) {
      toast(errorText(err));
    }
  };
  return (
    <li className="py-2.5">
      <div className="flex items-start gap-2">
        <CodeBadge code={item.code} />
        <Link href={hrefFor(item.code)} className="min-w-0 flex-1 text-sm hover:underline">
          {item.title}
        </Link>
      </div>
      {item.summary && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{item.summary}</p>}
      {!readOnly && (
        <div className="mt-2 flex gap-2">
          <Button size="sm" variant="primary" onClick={accept}>
            Accept
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRejecting(true)}>
            Reject
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={rejecting}
        onOpenChange={setRejecting}
        title={`Reject ${item.code}?`}
        description="The requirement is deleted (it can be restored by asking the assistant)."
        confirmLabel="Reject"
        onConfirm={async () => {
          try {
            await pa("DELETE", `/nodes/${item.code}`);
            toast(`${item.code} rejected`);
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
    </li>
  );
}

function Overview({ ctx, readOnly }: { ctx: Context; readOnly: boolean }) {
  const openByProject = new Map<string, number>();
  for (const a of ctx.open_actions) {
    const key = a.project ?? "No project";
    openByProject.set(key, (openByProject.get(key) ?? 0) + 1);
  }
  return (
    <div className="space-y-8">
      <section>
        <SectionTitle action={<Link href="/assistant/actions" className="text-xs text-muted-foreground hover:text-foreground">All actions</Link>}>
          Open actions
        </SectionTitle>
        {ctx.open_actions.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing open.</p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {[...openByProject.entries()].map(([project, n]) => (
              <li key={project} className="flex justify-between gap-3">
                <span className="truncate text-muted-foreground">{project.replace(/^PRJ-\d+ /, "")}</span>
                <span className="tabular-nums">{n}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <SectionTitle>Awaiting your decision</SectionTitle>
        {ctx.proposed_requirements.length === 0 ? (
          <p className="text-sm text-muted-foreground">No proposals.</p>
        ) : (
          <ul className="divide-y divide-border">
            {ctx.proposed_requirements.map((r) => (
              <Proposed key={r.code} item={r} readOnly={readOnly} />
            ))}
          </ul>
        )}
      </section>

      <section>
        <SectionTitle>Recently updated</SectionTitle>
        <ul className="space-y-2">
          {ctx.recently_updated.map((n) => (
            <li key={n.code} className="flex items-center gap-2 text-sm">
              <CodeBadge code={n.code} />
              <Link href={hrefFor(n.code)} className="min-w-0 flex-1 truncate hover:underline">
                {n.title}
              </Link>
              {n.status !== "active" && <StatusBadge status={n.status} />}
              <span className="shrink-0 text-xs text-muted-foreground">{shortDate(n.updated_at)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export default function HomePage() {
  const { readOnly } = useMe();
  const { data: ctx } = useApi<Context>("/context");
  return (
    <main className="mx-auto grid max-w-6xl gap-10 px-4 pt-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_300px]">
      <ChatPanel readOnly={readOnly} />
      <aside className="pb-10 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto">
        {ctx ? <Overview ctx={ctx} readOnly={readOnly} /> : <p className="text-sm text-muted-foreground">Loading…</p>}
      </aside>
    </main>
  );
}
