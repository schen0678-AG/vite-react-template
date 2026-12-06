// Settings: contacts and groups, writing style, agents and their online
// status, install keys for the skills pack, and (admin only) user management with read-only "view as".

import { useState } from "react";
import { toast } from "sonner";
import { InlineText } from "../components/common";
import { errorText, pa, setViewAs, useApi } from "../lib/api";
import type { Contact } from "../lib/types";
import { cn, shortDate } from "../lib/utils";
import { Button, Checkbox, ConfirmDialog, Dialog, ErrorText, Input, Label, Select, Textarea } from "../ui";
import { useMe } from "../lib/me";

/* ── Contacts ──────────────────────────────────────────────── */

function ContactRow({ c, readOnly }: { c: Contact; readOnly: boolean }) {
  const [deleting, setDeleting] = useState(false);
  const save = (field: keyof Contact) => (value: string) => pa("POST", "/contacts", { id: c.id, [field]: value });
  return (
    <li className="border-b border-border py-3">
      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[1fr_1fr_120px]">
        <InlineText className="font-medium" value={c.name} readOnly={readOnly} onSave={save("name")} />
        <InlineText className="text-sm text-muted-foreground" value={c.email} placeholder="Email" readOnly={readOnly} onSave={save("email")} />
        <Select
          value={c.default_field}
          disabled={readOnly}
          aria-label="Default field in drafts"
          className="w-full"
          onChange={(e) => save("default_field")(e.target.value).catch((err) => toast(errorText(err)))}
        >
          <option value="to">To</option>
          <option value="cc">Cc</option>
          <option value="none">Not default</option>
        </Select>
      </div>
      <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
        <InlineText className="text-sm" value={c.group} placeholder="Group" readOnly={readOnly} onSave={save("group")} />
        <InlineText className="text-sm" value={c.role} placeholder="Role" readOnly={readOnly} onSave={save("role")} />
      </div>
      <InlineText
        className="mt-1 text-sm text-muted-foreground"
        value={c.card}
        multiline
        placeholder="Card: a short note of past exchanges (max 300 characters)"
        readOnly={readOnly}
        onSave={save("card")}
      />
      {!readOnly && (
        <Button size="sm" variant="quiet" className="mt-1" onClick={() => setDeleting(true)}>
          Delete
        </Button>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${c.name}?`}
        description="The contact is removed from your list."
        confirmLabel="Delete"
        onConfirm={async () => {
          try {
            await pa("DELETE", `/contacts/${c.id}`);
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
    </li>
  );
}

function Contacts({ readOnly }: { readOnly: boolean }) {
  const { data } = useApi<{ contacts: Contact[] }>("/contacts");
  const [form, setForm] = useState({ name: "", email: "", group: "" });
  const [error, setError] = useState("");
  const groups = new Map<string, Contact[]>();
  for (const c of data?.contacts ?? []) groups.set(c.group || "No group", [...(groups.get(c.group || "No group") ?? []), c]);

  const add = async () => {
    try {
      await pa("POST", "/contacts", form);
      setForm({ name: "", email: "", group: "" });
      setError("");
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div>
      {!readOnly && (
        <div className="mb-6 grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
          <Input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <Input placeholder="Group" value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value })} />
          <Button onClick={add} disabled={!form.name.trim()}>
            Add contact
          </Button>
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      {data && data.contacts.length === 0 && <p className="text-sm text-muted-foreground">No contacts yet.</p>}
      {[...groups.entries()].map(([group, contacts]) => (
        <section key={group} className="mb-6">
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{group}</h3>
          <ul>
            {contacts.map((c) => (
              <ContactRow key={c.id} c={c} readOnly={readOnly} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/* ── Writing style ─────────────────────────────────────────── */

function WritingStyle({ readOnly }: { readOnly: boolean }) {
  const { data } = useApi<{ writing_style: string }>("/settings");
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? data?.writing_style ?? "";
  return (
    <div className="max-w-2xl">
      <p className="mb-3 text-sm text-muted-foreground">How your email drafts should sound — tone, greeting, sign-off. The assistant follows it.</p>
      <Textarea rows={6} value={value} disabled={readOnly} onChange={(e) => setDraft(e.target.value)} placeholder="e.g. Short and direct. “Hi <first name>,” … “Thanks, Steven”." />
      {!readOnly && (
        <Button
          variant="primary"
          className="mt-3"
          disabled={draft === null}
          onClick={async () => {
            try {
              await pa("PUT", "/settings", { writing_style: value });
              setDraft(null);
              toast("Saved");
            } catch (err) {
              toast(errorText(err));
            }
          }}
        >
          Save
        </Button>
      )}
    </div>
  );
}

/* ── Agents ────────────────────────────────────────────────── */

// Sub agents run in the laptop container. Each has its own token (shown once,
// stored only as a hash) and an enabled switch the scheduler obeys.

interface Agent {
  id: number;
  name: string;
  target: string;
  description: string;
  enabled: boolean;
  has_token: boolean;
  last_seen: string | null;
  last_error: string | null;
  online: boolean;
  has_definition: boolean;
  definition: AgentDefinition | null;
  has_memory: boolean;
  memory_points: number;
  proposals_waiting: number;
}

// Every agent is defined by the same seven fields (FEA-057); nothing else.
interface AgentDefinition {
  role: string;
  triggers: string[];
  memory: string[];
  inputs: string[];
  outputs: string[];
  boundaries: string[];
  approved_skills: { name: string; approved_on: string }[];
}

const DEFINITION_SKELETON = `role: One sentence: the domain it owns and the judgement it gives
triggers:
  - Topics, keywords or projects that route work to it
memory:
  - What its domain memory holds
inputs:
  - Where its work comes from
outputs:
  - The formats its approved skills produce
boundaries:
  - Never sends anything; drafts only
approved_skills: []
`;

function AgentDefinitionView({ d, memoryPoints }: { d: AgentDefinition; memoryPoints: number }) {
  const rows: [string, string[]][] = [
    ["Role", [d.role]],
    ["Triggers", d.triggers],
    ["Memory", d.memory],
    ["Inputs", d.inputs],
    ["Outputs", d.outputs],
    ["Boundaries", d.boundaries],
    ["Approved skills", d.approved_skills.length ? d.approved_skills.map((s) => `${s.name} (approved ${s.approved_on})`) : ["None yet"]],
  ];
  return (
    <details className="mt-1 text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        Definition · memory {memoryPoints} {memoryPoints === 1 ? "point" : "points"}
      </summary>
      <dl className="mt-2 grid gap-x-3 gap-y-1 sm:grid-cols-[9rem_1fr]">
        {rows.map(([label, items]) => (
          <div key={label} className="contents">
            <dt className="font-medium">{label}</dt>
            <dd className="text-muted-foreground">
              {items.length === 1 ? items[0] : (
                <ul className="list-disc pl-4">
                  {items.map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/* Knowledge base (FEA-059): what the agent distilled from the Talk and its research. */

interface KbPoint {
  point: string;
  from?: string;
  link?: string;
}

function AgentKnowledgeView({ agentId, count }: { agentId: number; count: number }) {
  const [points, setPoints] = useState<KbPoint[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = () => {
    if (points) return;
    pa<{ agent: { memory: { points: KbPoint[] } | null } }>("GET", `/agents/${agentId}`).then(
      (r) => setPoints(r.agent.memory?.points ?? []),
      (err) => setFailed(errorText(err)),
    );
  };
  return (
    <details className="mt-1 text-sm" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && load()}>
      <summary className="cursor-pointer text-muted-foreground">
        Knowledge base · {count} {count === 1 ? "point" : "points"}
      </summary>
      {failed ? (
        <p className="mt-2 text-xs text-warn">{failed}</p>
      ) : !points ? (
        <p className="mt-2 text-xs text-muted-foreground">Loading…</p>
      ) : !points.length ? (
        <p className="mt-2 text-xs text-muted-foreground">Empty. @mention the agent in the chat to build it.</p>
      ) : (
        <ul className="mt-2 list-disc space-y-1 pl-4">
          {[...points].reverse().map((p, i) => (
            <li key={i}>
              {p.point}
              <span className="text-xs text-muted-foreground">
                {p.from && ` · ${p.from}`}
                {p.link && (
                  <>
                    {" · "}
                    <a href={p.link} target="_blank" rel="noreferrer" className="break-all text-accent hover:underline">
                      source
                    </a>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/* Skill approval (FEA-058): agents propose, only Steven approves, rejects or removes. */

interface SkillSpec {
  id: number;
  name: string;
  kind: "new" | "change";
  what_it_does: string;
  inputs: string[];
  outputs: string[];
  boundaries: string[];
  example: string;
  missing_note: string | null;
  created_at: string;
}

interface AgentSkills {
  approved: { name: string; approved_on: string; spec: SkillSpec | null }[];
  proposals: SkillSpec[];
  rejected: { name: string; rejected_on: string }[];
}

function SpecView({ s }: { s: SkillSpec }) {
  const rows: [string, string[]][] = [
    ["What it does", [s.what_it_does]],
    ["Inputs", s.inputs],
    ["Outputs", s.outputs],
    ["Boundaries", s.boundaries],
    ["Example", [s.example]],
  ];
  return (
    <dl className="grid gap-x-3 gap-y-1 text-sm sm:grid-cols-[7rem_1fr]">
      {rows.map(([label, items]) => (
        <div key={label} className="contents">
          <dt className="font-medium">{label}</dt>
          <dd className="text-muted-foreground">
            {items.length === 1 ? items[0] : (
              <ul className="list-disc pl-4">
                {items.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function SkillsPanel({ agentId, readOnly }: { agentId: number; readOnly: boolean }) {
  const { data, error } = useApi<AgentSkills>(`/agents/${agentId}/skills`);
  const [removing, setRemoving] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      toast(errorText(err));
    }
  };
  if (error) return <ErrorText>{errorText(error)}</ErrorText>;
  if (!data) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <div className="mt-2 grid gap-3">
      <section>
        <h4 className="text-sm font-medium">Approved</h4>
        {data.approved.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet</p>
        ) : (
          <ul>
            {data.approved.map((s) => (
              <li key={s.name} className="flex flex-wrap items-center gap-2 py-1 text-sm">
                <span>
                  {s.name} <span className="text-muted-foreground">(approved {s.approved_on})</span>
                </span>
                {!readOnly && (
                  <Button size="sm" variant="quiet" onClick={() => setRemoving(s.name)}>
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {data.proposals.length > 0 && (
        <section>
          <h4 className="text-sm font-medium">Waiting for your decision</h4>
          <ul className="grid gap-3">
            {data.proposals.map((p) => {
              const current = p.kind === "change" ? data.approved.find((s) => s.name === p.name)?.spec : null;
              return (
                <li key={p.id} className="rounded-pa border border-border p-3">
                  <div className="mb-2 text-sm font-medium">
                    {p.name} <span className="font-normal text-muted-foreground">{p.kind === "change" ? "· change to an approved skill" : "· new skill"}</span>
                  </div>
                  {p.missing_note && <p className="mb-2 text-sm text-muted-foreground">Asked for: {p.missing_note}</p>}
                  {current ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <div className="mb-1 text-xs text-muted-foreground">Now</div>
                        <SpecView s={current} />
                      </div>
                      <div>
                        <div className="mb-1 text-xs text-muted-foreground">Proposed</div>
                        <SpecView s={p} />
                      </div>
                    </div>
                  ) : (
                    <SpecView s={p} />
                  )}
                  {!readOnly && (
                    <div className="mt-2 flex gap-2">
                      <Button size="sm" variant="primary" onClick={() => run(() => pa("POST", `/agents/${agentId}/skills/proposals/${p.id}/approve`))}>
                        Approve
                      </Button>
                      <Button size="sm" onClick={() => run(() => pa("POST", `/agents/${agentId}/skills/proposals/${p.id}/reject`))}>
                        Reject
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {data.rejected.length > 0 && (
        <section>
          <h4 className="text-sm font-medium">Rejected</h4>
          <ul>
            {data.rejected.map((r) => (
              <li key={r.name} className="flex flex-wrap items-center gap-2 py-1 text-sm">
                <span>
                  {r.name} <span className="text-muted-foreground">(rejected {r.rejected_on})</span>
                </span>
                {!readOnly && (
                  <Button size="sm" variant="quiet" onClick={() => run(() => pa("DELETE", `/agents/${agentId}/skills/rejections/${encodeURIComponent(r.name)}`))}>
                    Allow resubmission
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing}?`}
        description="The agent can no longer use this skill. It can propose it again for your approval."
        confirmLabel="Remove"
        onConfirm={() => run(() => pa("DELETE", `/agents/${agentId}/skills/${encodeURIComponent(removing ?? "")}`))}
      />
    </div>
  );
}

function AgentSkillsView({ a, readOnly }: { a: Agent; readOnly: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="mt-1 text-sm" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-muted-foreground">
        Skills · {a.definition?.approved_skills.length ?? 0} approved
        {a.proposals_waiting > 0 && (
          <span className="ml-2 rounded-pa bg-warn-soft px-1.5 py-0.5 text-xs text-warn">
            {a.proposals_waiting} {a.proposals_waiting === 1 ? "proposal" : "proposals"} waiting
          </span>
        )}
      </summary>
      {open && <SkillsPanel agentId={a.id} readOnly={readOnly} />}
    </details>
  );
}

function TokenDialog({ token, onClose }: { token: string | null; onClose: () => void }) {
  return (
    <Dialog
      open={token !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Agent token"
      description="Copy it into the container's .env now — it isn't shown again. Anyone with it can read and write your Agentlytics data as this agent."
    >
      <code className="block break-all rounded-pa border border-border bg-muted p-2 text-xs">{token}</code>
      <div className="mt-4 flex justify-end gap-2">
        <Button
          onClick={() =>
            navigator.clipboard.writeText(token ?? "").then(
              () => toast("Copied"),
              () => toast("Copy failed — select the text instead"),
            )
          }
        >
          Copy
        </Button>
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </Dialog>
  );
}

function AgentRow({ a, readOnly, onToken }: { a: Agent; readOnly: boolean; onToken: (t: string) => void }) {
  const [revoking, setRevoking] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      toast(errorText(err));
    }
  };
  return (
    <li className="border-b border-border py-3">
      <div className="flex items-start gap-3">
        <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", a.online ? "bg-accent" : "bg-muted-foreground/40")} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">
            {a.name} {!a.enabled && <span className="text-xs font-normal text-muted-foreground">(off)</span>}
          </div>
          {a.description && <p className="text-sm text-muted-foreground">{a.description}</p>}
          {a.definition ? (
            <>
              <AgentDefinitionView d={a.definition} memoryPoints={a.memory_points} />
              <AgentKnowledgeView agentId={a.id} count={a.memory_points} />
              <AgentSkillsView a={a} readOnly={readOnly} />
            </>
          ) : (
            <p className="mt-1 rounded-pa bg-warn-soft px-2.5 py-1.5 text-xs text-warn">No seven-field definition yet</p>
          )}
          <InlineText
            className="text-sm text-muted-foreground"
            value={a.target}
            placeholder="Target (where it runs, e.g. laptop)"
            readOnly={readOnly}
            onSave={(target) => pa("PATCH", `/agents/${a.id}`, { target })}
          />
          {a.last_error && <p className="mt-1 rounded-pa bg-warn-soft px-2.5 py-1.5 text-xs text-warn">Last run failed: {a.last_error}</p>}
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {a.online ? "Online" : a.last_seen ? `Seen ${shortDate(a.last_seen)}` : "Never seen"}
        </span>
      </div>
      {!readOnly && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-5">
          <label className="mr-2 flex items-center gap-1.5 text-sm">
            <Checkbox checked={a.enabled} onChange={(e) => run(() => pa("PATCH", `/agents/${a.id}`, { enabled: e.target.checked }))} />
            Enabled
          </label>
          <Button
            size="sm"
            onClick={() => run(async () => onToken((await pa<{ token: string }>("POST", `/agents/${a.id}/token`)).token))}
          >
            {a.has_token ? "New token" : "Issue token"}
          </Button>
          {a.has_token && (
            <Button size="sm" variant="quiet" onClick={() => setRevoking(true)}>
              Revoke token
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title={`Revoke ${a.name}'s token?`}
        description="The container stops reaching Agentlytics as this agent until you issue a new token."
        confirmLabel="Revoke"
        onConfirm={() => run(() => pa("DELETE", `/agents/${a.id}/token`))}
      />
    </li>
  );
}

function Agents({ readOnly }: { readOnly: boolean }) {
  const { data } = useApi<{ agents: Agent[] }>("/agents");
  const blank = { name: "", target: "laptop", description: "", definition_yaml: DEFINITION_SKELETON };
  const [form, setForm] = useState(blank);
  const [error, setError] = useState("");
  const [token, setToken] = useState<string | null>(null);

  const add = async () => {
    try {
      const res = await pa<{ token: string }>("POST", "/agents", form);
      setForm(blank);
      setError("");
      setToken(res.token);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div>
      {!readOnly && (
        <div className="mb-6 grid gap-2 sm:grid-cols-[1fr_1fr_2fr_auto]">
          <Input placeholder="Name, e.g. pa-inbox" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input placeholder="Target" value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })} />
          <Input placeholder="What it does" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <Button onClick={add} disabled={!form.name.trim()}>
            Add agent
          </Button>
          <Textarea
            className="font-mono text-xs sm:col-span-4"
            rows={14}
            aria-label="Definition (the seven template fields, YAML)"
            value={form.definition_yaml}
            onChange={(e) => setForm({ ...form, definition_yaml: e.target.value })}
          />
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      {data && data.agents.length === 0 && (
        <p className="text-sm text-muted-foreground">No agents yet. Add pa-inbox, then put its token in the laptop container's .env.</p>
      )}
      <ul>
        {data?.agents.map((a) => (
          <AgentRow key={a.id} a={a} readOnly={readOnly} onToken={setToken} />
        ))}
      </ul>
      <TokenDialog token={token} onClose={() => setToken(null)} />
    </div>
  );
}

/* ── Install keys ──────────────────────────────────────────── */

// The skills pack (phase-planner, phase-executor, feature-orchestrator) is
// only downloadable with an install key. One key per machine, so a lost
// laptop can be revoked alone.

interface InstallKey {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const installCommand = (key: string) =>
  `curl -fsSL ${location.origin}/setup/install.sh | sh -s -- --key ${key} --machine work`;

function InstallKeys({ readOnly }: { readOnly: boolean }) {
  const { data } = useApi<{ keys: InstallKey[] }>("/install-keys");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<InstallKey | null>(null);

  const add = async () => {
    try {
      const res = await pa<{ key: string }>("POST", "/install-keys", { name });
      setName("");
      setError("");
      setKey(res.key);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div>
      <p className="mb-4 text-sm text-muted-foreground">
        The skills pack downloads only with an install key. Make one key per machine and revoke it when the machine is
        gone. Re-runs on the same machine reuse the saved key.
      </p>
      {!readOnly && (
        <div className="mb-6 grid gap-2 sm:grid-cols-[1fr_auto]">
          <Input placeholder="Machine name, e.g. work laptop" value={name} onChange={(e) => setName(e.target.value)} />
          <Button onClick={add} disabled={!name.trim()}>
            Create key
          </Button>
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      {data && data.keys.length === 0 && <p className="text-sm text-muted-foreground">No install keys yet.</p>}
      <ul>
        {data?.keys.map((k) => (
          <li key={k.id} className="flex flex-wrap items-center gap-3 border-b border-border py-3">
            <div className="min-w-0 flex-1">
              <div className={cn("text-sm font-medium", k.revoked_at && "text-muted-foreground line-through")}>{k.name}</div>
              <div className="text-xs text-muted-foreground">
                Created {shortDate(k.created_at)}
                {k.last_used_at ? ` · last used ${shortDate(k.last_used_at)}` : " · never used"}
                {k.revoked_at && ` · revoked ${shortDate(k.revoked_at)}`}
              </div>
            </div>
            {!readOnly && !k.revoked_at && (
              <Button size="sm" variant="quiet" onClick={() => setRevoking(k)}>
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
      <Dialog
        open={key !== null}
        onOpenChange={(open) => !open && setKey(null)}
        title="Install key"
        description="Copy the install command now — the key isn't shown again. Change --machine work to personal on a personal machine."
      >
        <code className="block break-all rounded-pa border border-border bg-muted p-2 text-xs">{installCommand(key ?? "")}</code>
        <div className="mt-4 flex justify-end gap-2">
          <Button
            onClick={() =>
              navigator.clipboard.writeText(installCommand(key ?? "")).then(
                () => toast("Copied"),
                () => toast("Copy failed — select the text instead"),
              )
            }
          >
            Copy command
          </Button>
          <Button variant="primary" onClick={() => setKey(null)}>
            Done
          </Button>
        </div>
      </Dialog>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={`Revoke the key for ${revoking?.name ?? ""}?`}
        description="That machine can no longer download the skills pack. Skills already installed there stay."
        confirmLabel="Revoke"
        onConfirm={async () => {
          if (!revoking) return;
          await pa("DELETE", `/install-keys/${revoking.id}`).catch((err) => toast(errorText(err)));
        }}
      />
    </div>
  );
}

/* ── Users (admin) ─────────────────────────────────────────── */

interface User {
  id: string;
  email: string;
  name: string;
  role: "admin" | "user";
  onboarded_at: string | null;
}

function Users({ selfId }: { selfId: string }) {
  const { data } = useApi<{ users: User[] }>("/users");
  const [form, setForm] = useState({ email: "", name: "", role: "user" });
  const [error, setError] = useState("");
  return (
    <div>
      <div className="mb-6 grid gap-2 sm:grid-cols-[1fr_1fr_110px_auto]">
        <Input placeholder="Email (their Google account)" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <Input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} className="w-full">
          <option value="user">user</option>
          <option value="admin">admin</option>
        </Select>
        <Button
          onClick={async () => {
            try {
              await pa("POST", "/users", form);
              setForm({ email: "", name: "", role: "user" });
              setError("");
            } catch (err) {
              setError(errorText(err));
            }
          }}
          disabled={!form.email.trim()}
        >
          Add user
        </Button>
        <ErrorText>{error}</ErrorText>
      </div>
      <ul>
        {data?.users.map((u) => (
          <li key={u.id} className="flex flex-wrap items-center gap-3 border-b border-border py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{u.name || u.id}</div>
              <div className="truncate text-xs text-muted-foreground">
                {u.email}
                {!u.onboarded_at && " · not signed in yet"}
              </div>
            </div>
            <Select
              value={u.role}
              disabled={u.id === selfId}
              aria-label="Role"
              onChange={(e) => pa("PATCH", `/users/${u.id}`, { role: e.target.value }).catch((err) => toast(errorText(err)))}
            >
              <option value="user">user</option>
              <option value="admin">admin</option>
            </Select>
            {u.id !== selfId && (
              <Button
                size="sm"
                onClick={() => {
                  setViewAs(u.id);
                  location.href = "/assistant";
                }}
              >
                View as
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ── Page ──────────────────────────────────────────────────── */

export default function SettingsPage() {
  const { me, readOnly } = useMe();
  const isAdmin = me.user.role === "admin";
  const tabs = [
    { id: "contacts", label: "Contacts" },
    { id: "style", label: "Writing style" },
    { id: "agents", label: "Agents" },
    { id: "install", label: "Install keys" },
    ...(isAdmin && !readOnly ? [{ id: "users", label: "Users" }] : []),
  ];
  const [tab, setTab] = useState("contacts");

  return (
    <main className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
      <h1 className="text-sm font-semibold">Settings</h1>
      <div className="mt-4 flex gap-1 overflow-x-auto border-b border-border" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "-mb-px shrink-0 border-b-2 px-3 py-2 text-sm",
              tab === t.id ? "border-accent text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="mt-6">
        {tab === "contacts" && <Contacts readOnly={readOnly} />}
        {tab === "style" && <WritingStyle readOnly={readOnly} />}
        {tab === "agents" && <Agents readOnly={readOnly} />}
        {tab === "install" && <InstallKeys readOnly={readOnly} />}
        {tab === "users" && isAdmin && <Users selfId={me.user.id} />}
      </div>
      <div className="mt-12 border-t border-border pt-4">
        <Label>Privacy</Label>
        <p className="text-sm text-muted-foreground">{me.notice}</p>
        <p className="mt-3 text-sm text-muted-foreground">
          Signed in as {me.user.email}.{" "}
          <button
            className="text-foreground underline"
            onClick={async () => {
              await fetch("/pa/logout", { method: "POST" });
              setViewAs(null);
              location.href = "/";
            }}
          >
            Sign out
          </button>
        </p>
      </div>
    </main>
  );
}
