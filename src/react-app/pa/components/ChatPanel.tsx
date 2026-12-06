// The chat assistant. Streams the reply (SSE from POST /api/pa/chat), shows
// each tool it ran as a small line. Nothing waits for confirmation: deletes,
// merges and moves run directly (FEA-030). The conversation lives only in this
// browser tab.

import { useEffect, useRef, useState } from "react";
import { ApiError, errorText, headers, loginUrl, notifyChanged } from "../lib/api";
import { Button, Textarea } from "../ui";
import { cn } from "../lib/utils";
import { Linkify } from "./common";

interface ToolLine {
  name: string;
  ok: boolean;
  summary: string;
}

interface UiMessage {
  role: "user" | "assistant";
  text: string;
  tools?: ToolLine[];
  error?: string;
}

type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; ok: boolean; summary: string }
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

/** What the server sees: the visible text turns. */
function toTurns(messages: UiMessage[]) {
  return messages.map((m) => ({ role: m.role, content: m.text.trim() })).filter((m) => m.content);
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
          } else if (event.type === "error") patchLast((m) => ({ ...m, error: event.error }));
        }
      }
    } catch (err) {
      patchLast((m) => ({ ...m, error: errorText(err) }));
    } finally {
      setBusy(false);
      if (wrote) notifyChanged();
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
