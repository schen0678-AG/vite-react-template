// Execution Pipeline (FEA-065): read-only view of the pipeline works the
// pipeline-agent keeps (FEA-062/063). Work and Personal sections, projects
// under each, works with label, summary, the ordered items and the
// feature-orchestrator command to run the whole work as one task.

import { useState } from "react";
import { toast } from "sonner";
import { Link } from "wouter";
import { CodeBadge, StatusBadge } from "../components/common";
import { errorText, useApi } from "../lib/api";
import type { PipelineGroup, PipelineItem, PipelineLabel, PipelineOverview, PipelineWork } from "../lib/types";
import { cn } from "../lib/utils";
import { Button, Card, Checkbox, Empty, ErrorText, Select } from "../ui";

const GROUP_TITLE: Record<PipelineGroup, string> = { work: "Work", personal: "Personal", nowhere: "Not tagged" };

const LABEL_TEXT: Record<PipelineLabel, string> = {
  bug: "Quick bug",
  "low-risk": "Low risk",
  "large-feature": "Large feature",
};

const badge = "inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-px text-[11px] font-medium leading-4";

function LabelChip({ label }: { label: PipelineLabel }) {
  return (
    <span className={cn(badge, label === "large-feature" ? "bg-warn-soft text-warn" : "bg-accent-soft text-accent")}>
      {LABEL_TEXT[label]}
    </span>
  );
}

const PLAN_TEXT: Record<PipelineItem["plan"], string> = { ready: "plan ready", draft: "plan draft", none: "no plan" };

function PlanChip({ plan }: { plan: PipelineItem["plan"] }) {
  return (
    <span
      className={cn(
        badge,
        plan === "ready" ? "bg-accent-soft text-accent" : plan === "draft" ? "bg-warn-soft text-warn" : "border border-border text-muted-foreground",
      )}
    >
      {PLAN_TEXT[plan]}
    </span>
  );
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied. Paste it into Claude Code to start the feature orchestrator.");
  } catch (err) {
    toast(`Could not copy: ${errorText(err)}`);
  }
}

function WorkCard({ work }: { work: PipelineWork }) {
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{work.title}</h3>
        <LabelChip label={work.label} />
        {work.ready && <span className={cn(badge, "bg-accent-soft text-accent")}>Ready to run</span>}
      </div>
      {work.summary && <p className="mt-1 text-sm text-muted-foreground">{work.summary}</p>}
      <ol className="mt-3 space-y-1.5">
        {work.items.map((item, i) => (
          <li key={item.code} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="w-4 text-right text-xs text-muted-foreground">{i + 1}</span>
            <CodeBadge code={item.code} />
            <span className="min-w-0 flex-1 break-words">{item.title}</span>
            <StatusBadge status={item.status} />
            <PlanChip plan={item.plan} />
          </li>
        ))}
      </ol>
      <div className="mt-3 flex items-center gap-2 rounded-pa bg-muted px-2.5 py-1.5">
        <code className="min-w-0 flex-1 truncate font-mono text-xs" title={work.run_command}>
          {work.run_command}
        </code>
        <Button size="sm" variant="ghost" onClick={() => void copy(work.run_command)}>
          Copy
        </Button>
      </div>
    </Card>
  );
}

export default function PipelinePage() {
  const { data, error } = useApi<PipelineOverview>("/pipeline");
  const [label, setLabel] = useState<PipelineLabel | "all">("all");
  const [readyOnly, setReadyOnly] = useState(false);

  const keep = (w: PipelineWork) => (label === "all" || w.label === label) && (!readyOnly || w.ready);
  const groups = (data?.groups ?? [])
    .map((g) => ({
      ...g,
      projects: g.projects.map((p) => ({ ...p, works: p.works.filter(keep) })).filter((p) => p.works.length),
    }))
    .filter((g) => g.projects.length || g.group !== "nowhere");
  const total = data?.groups.reduce((n, g) => n + g.projects.reduce((m, p) => m + p.works.length, 0), 0) ?? 0;

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-sm font-semibold">Execution Pipeline</h1>
        <div className="flex items-center gap-3">
          <Select aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value as PipelineLabel | "all")}>
            <option value="all">All labels</option>
            <option value="bug">Quick bug</option>
            <option value="low-risk">Low risk</option>
            <option value="large-feature">Large feature</option>
          </Select>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={readyOnly} onChange={(e) => setReadyOnly(e.target.checked)} />
            Ready to run only
          </label>
        </div>
      </div>
      <p className="mb-6 text-xs text-muted-foreground">
        Open work grouped by the pipeline agent. Copy a work's command into Claude Code to run it with the feature orchestrator.
      </p>
      {error && <ErrorText>{errorText(error)}</ErrorText>}
      {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {data && total === 0 && <Empty>The pipeline agent has not grouped anything yet.</Empty>}
      {data &&
        total > 0 &&
        groups.map((g) => (
          <section key={g.group} className="mb-8">
            <h2 className="mb-3 text-sm font-semibold text-foreground">{GROUP_TITLE[g.group]}</h2>
            {g.projects.length === 0 && <p className="text-sm text-muted-foreground">Nothing here.</p>}
            {g.projects.map((p) => (
              <div key={p.code} className="mb-5">
                <div className="mb-2 flex items-center gap-2">
                  <CodeBadge code={p.code} />
                  <Link href={`/assistant/projects/${p.code}`} className="text-sm font-medium hover:underline">
                    {p.title}
                  </Link>
                </div>
                <div className="space-y-3">
                  {p.works.map((w) => (
                    <WorkCard key={w.id} work={w} />
                  ))}
                </div>
              </div>
            ))}
          </section>
        ))}
    </main>
  );
}
