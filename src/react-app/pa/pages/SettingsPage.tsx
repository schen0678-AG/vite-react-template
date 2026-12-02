// Settings: contacts and groups, writing style, agents and their online
// status, and (admin only) user management with read-only "view as".

import { useState } from "react";
import { toast } from "sonner";
import { InlineText } from "../components/common";
import { errorText, pa, setViewAs, useApi } from "../lib/api";
import type { Contact } from "../lib/types";
import { cn, shortDate } from "../lib/utils";
import { Button, ConfirmDialog, ErrorText, Input, Label, Select, Textarea } from "../ui";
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

interface Agent {
  id: number;
  name: string;
  target: string;
  description: string;
  enabled: boolean;
  last_seen: string | null;
  online: boolean;
}

function Agents() {
  const { data } = useApi<{ agents: Agent[] }>("/agents");
  if (data && data.agents.length === 0) {
    return <p className="text-sm text-muted-foreground">No agents registered yet. Agents run in the laptop container (phase 4).</p>;
  }
  return (
    <ul>
      {data?.agents.map((a) => (
        <li key={a.id} className="flex items-start gap-3 border-b border-border py-3">
          <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", a.online ? "bg-accent" : "bg-muted-foreground/40")} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">
              {a.name} {!a.enabled && <span className="text-xs font-normal text-muted-foreground">(disabled)</span>}
            </div>
            {a.description && <p className="text-sm text-muted-foreground">{a.description}</p>}
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">{a.online ? "Online" : a.last_seen ? `Seen ${shortDate(a.last_seen)}` : "Never seen"}</span>
        </li>
      ))}
    </ul>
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
        {tab === "agents" && <Agents />}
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
