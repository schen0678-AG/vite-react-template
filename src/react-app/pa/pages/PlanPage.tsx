// Plan viewer: /plans/REQ-xxx renders the requirement's HTML plan (written by
// plan-writer in phase 5) in a sandboxed frame, with a download button.

import { Link, useParams } from "wouter";
import { useApi } from "../lib/api";
import { hrefFor, shortDate } from "../lib/utils";
import { Button } from "../ui";
import { CodeBadge } from "../components/common";

interface PlanResponse {
  requirement: { code: string; title: string };
  plan: { md: string; html: string; updated_at: string } | null;
}

export default function PlanPage() {
  const { code } = useParams<{ code: string }>();
  const { data, error } = useApi<PlanResponse>(`/plans/${encodeURIComponent(code)}`);

  const download = () => {
    if (!data?.plan) return;
    const url = URL.createObjectURL(new Blob([data.plan.html], { type: "text/html;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${data.requirement.code}-plan.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (error) {
    return <main className="mx-auto max-w-4xl px-4 py-10 text-sm text-muted-foreground sm:px-6">{error.status === 404 ? `${code} is not a requirement.` : error.message}</main>;
  }
  if (!data) return <main className="mx-auto max-w-4xl px-4 py-10 text-sm text-muted-foreground sm:px-6">Loading…</main>;

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center gap-3">
        <CodeBadge code={data.requirement.code} />
        <Link href={hrefFor(data.requirement.code)} className="min-w-0 flex-1 truncate font-semibold hover:underline">
          {data.requirement.title}
        </Link>
        {data.plan && (
          <>
            <span className="text-xs text-muted-foreground">Updated {shortDate(data.plan.updated_at)}</span>
            <Button size="sm" onClick={download}>
              Download HTML
            </Button>
          </>
        )}
      </div>
      {data.plan ? (
        <iframe
          title={`${data.requirement.code} plan`}
          sandbox=""
          srcDoc={data.plan.html}
          className="mt-5 h-[calc(100dvh-10rem)] w-full rounded-pa border border-border bg-white"
        />
      ) : (
        <p className="mt-10 text-sm text-muted-foreground">No plan yet. Plans are written by the plan-writer agent.</p>
      )}
    </main>
  );
}
