// The chat assistant. Streams the reply (SSE from POST /api/pa/chat), shows
// each tool it ran as a small line, and asks for confirmation before deletes,
// merges and bulk moves. The conversation lives only in this browser tab.

import { useEffect, useRef, useState } from "react";
import { ApiError, errorText, headers, loginUrl, notifyChanged, pa } from "../lib/api";
import { Button, Textarea } from "../ui";
import { cn } from "../lib/utils";
import { Linkify } from "./common";

interface PendingCall {
  name: string;
  input: Record<string, unknown>;
}

interface ToolLine {
  name: string;
  ok: boolean;
  summary: string;
}

interface UiMessage {
  role: "user" | "assistant";
  text: string;
  tools?: ToolLine[];
  confirm?: { calls: PendingCall[]; state: "pending" | "running" | "done" | "cancelled"; result?: string };
  error?: string;
}

type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; ok: boolean; summary: string }
  | { type: "confirm"; calls: PendingCall[] }
  | { type: "error"; error: string }
  | { type: "done" };

const STORE_KEY = "pa_chat";

function load(): UiMessage[] {
  try {
    return JSON.parse(sessionStorage.getItem(STORE_KEY) ?? "[]") as UiMessage[];
  } catch {
    return [];
  }
}

const ref = (v: unknown) => String(v ?? "");

/** Plain-English description of a call waiting for confirmation. */
function describe(call: PendingCall): string {
  const i = call.input;
  switch (call.name) {
    case "merge_nodes":
      return `Merge ${(i.source_ids as unknown[] | undefined)?.map(ref).join(", ")} into ${ref(i.target_id)}`;
    case "move_node":
      return `Move ${ref(i.id)} under ${ref(i.new_parent_id)}`;
    case "delete_node":
      return `Delete ${ref(i.id)} and everything under it`;
    case "delete_action":
      return `Delete action ${ref(i.id)}`;
    case "delete_contact":
      return `Delete contact #${ref(i.id)}`;
    case "delete_draft":
      return `Discard draft #${ref(i.id)}`;
    default:
      return call.name.replace(/_/g, " ");
  }
}

/** What the server sees: the visible text turns (plus confirmation outcomes). */
function toTurns(messages: UiMessage[]) {
  return messages
    .map((m) => ({
      role: m.role,
      content: [m.text, m.confirm?.result].filter(Boolean).join("\n\n").trim(),
    }))
    .filter((m) => m.content);
}

export function ChatPanel({ readOnly }: { readOnly: boolean }) {
  const [messages, setMessages] = useState<UiMessage[]>(load);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(messages));
    } catch {
      /* not persisted */
    }
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages]);

  const patchLast = (fn: (m: UiMessage) => UiMessage) =>
    setMessages((ms) => [...ms.slice(0, -1), fn(ms[ms.length - 1])]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    const history: UiMessage[] = [...messages, { role: "user", text }];
    setMessages([...history, { role: "assistant", text: "", tools: [] }]);
    setInput("");
    setBusy(true);
    let wrote = false;
    try {
      const res = await fetch("/api/pa/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ messages: toTurns(history) }),
      });
      if (res.status === 401) {
        location.href = loginUrl();
        return;
      }
      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new ApiError(res.status, data.error ?? `Chat failed (${res.status})`);
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let cut;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const line = buffer.slice(0, cut).trim();
          buffer = buffer.slice(cut + 2);
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5)) as ChatEvent;
          if (event.type === "text") patchLast((m) => ({ ...m, text: m.text + event.text }));
          else if (event.type === "tool") {
            wrote ||= event.ok;
            patchLast((m) => ({ ...m, tools: [...(m.tools ?? []), event] }));
          } else if (event.type === "confirm") patchLast((m) => ({ ...m, confirm: { calls: event.calls, state: "pending" } }));
          else if (event.type === "error") patchLast((m) => ({ ...m, error: event.error }));
        }
      }
    } catch (err) {
      patchLast((m) => ({ ...m, error: errorText(err) }));
    } finally {
      setBusy(false);
      if (wrote) notifyChanged();
    }
  };

  const confirm = async (index: number, ok: boolean) => {
    const msg = messages[index];
    if (!msg.confirm) return;
    const set = (c: UiMessage["confirm"]) => setMessages((ms) => ms.map((m, i) => (i === index ? { ...m, confirm: c } : m)));
    if (!ok) return set({ ...msg.confirm, state: "cancelled", result: "Steven cancelled this change; nothing was written." });
    set({ ...msg.confirm, state: "running" });
    try {
      const res = await pa<{ results: ToolLine[] }>("POST", "/chat/confirm", { calls: msg.confirm.calls });
      const failed = res.results.filter((r) => !r.ok);
      const result = failed.length
        ? `Confirmed. ${res.results.length - failed.length} done; failed: ${failed.map((f) => f.summary).join("; ")}`
        : `Confirmed and done: ${msg.confirm.calls.map(describe).join("; ")}.`;
      set({ ...msg.confirm, state: "done", result });
    } catch (err) {
      set({ ...msg.confirm, state: "pending", result: undefined });
      setMessages((ms) => ms.map((m, i) => (i === index ? { ...m, error: errorText(err) } : m)));
    }
  };

  return (
    <div className="flex min-h-[420px] flex-col">
      <div className="flex-1 space-y-5 pb-4">
        {messages.length === 0 && (
          <div className="py-10 text-sm text-muted-foreground">
            <p>Ask about anything you track, or tell it what changed.</p>
            <ul className="mt-3 space-y-1.5">
              <li>“What's open on UP Power?”</li>
              <li>“Ann suggested two options for the dashboard export — log it.”</li>
              <li>“Move FEA-012 under REQ-004.”</li>
            </ul>
          </div>
        )}
        {messages.map((m, i) =>
          m.role === "user" ? (
            <div key={i} className="flex justify-end">
              <div className="max-w-[85%] whitespace-pre-wrap rounded-pa bg-muted px-3.5 py-2 text-sm">{m.text}</div>
            </div>
          ) : (
            <div key={i} className="max-w-[92%] text-sm leading-relaxed">
              {!!m.tools?.length && (
                <ul className="mb-2 space-y-0.5 text-xs text-muted-foreground">
                  {m.tools.map((t, j) => (
                    <li key={j} className={cn(!t.ok && "text-warn")}>
                      {t.ok ? "✓" : "!"} {t.name.replace(/_/g, " ")} · <Linkify text={t.summary} />
                    </li>
                  ))}
                </ul>
              )}
              {m.text ? (
                <div className="whitespace-pre-wrap">
                  <Linkify text={m.text} />
                </div>
              ) : busy && i === messages.length - 1 ? (
                <span className="text-muted-foreground">Thinking…</span>
              ) : null}
              {m.confirm && (
                <div className="mt-3 rounded-pa border border-border bg-card p-3">
                  <div className="text-xs font-medium text-muted-foreground">Needs your confirmation</div>
                  <ul className="mt-1.5 space-y-1">
                    {m.confirm.calls.map((c, j) => (
                      <li key={j}>
                        <Linkify text={describe(c)} />
                      </li>
                    ))}
                  </ul>
                  {m.confirm.state === "pending" || m.confirm.state === "running" ? (
                    <div className="mt-3 flex gap-2">
                      <Button size="sm" variant="primary" disabled={m.confirm.state === "running" || readOnly} onClick={() => confirm(i, true)}>
                        Confirm
                      </Button>
                      <Button size="sm" variant="ghost" disabled={m.confirm.state === "running"} onClick={() => confirm(i, false)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">{m.confirm.result}</p>
                  )}
                </div>
              )}
              {m.error && <p className="mt-2 text-xs text-warn">{m.error}</p>}
            </div>
          ),
        )}
        <div ref={bottom} />
      </div>
      <div className="sticky bottom-0 bg-background pb-3 pt-2">
        <div className="relative">
          <Textarea
            value={input}
            disabled={readOnly}
            placeholder={readOnly ? "Chat is off while viewing another user" : "Message the assistant…"}
            rows={2}
            className="min-h-14 resize-none pr-20"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <Button size="sm" variant="primary" className="absolute bottom-2.5 right-2.5" disabled={busy || !input.trim() || readOnly} onClick={send}>
            Send
          </Button>
        </div>
        {messages.length > 0 && (
          <button className="mt-1.5 text-xs text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => setMessages([])}>
            New chat
          </button>
        )}
      </div>
    </div>
  );
}
