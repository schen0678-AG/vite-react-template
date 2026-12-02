import { useCallback, useEffect, useRef, useState } from "react";
import CheckpointReview from "./CheckpointReview";
import { aud, fmtDuration, localDay } from "./mathTypes";
import type { PracticeQuestion, CheckpointItem, SessionStart } from "./mathTypes";

const BATCH = 5;
const HEARTBEAT_SECONDS = 15; // how often we sync practice time to the server

type Phase = "loading" | "answering" | "checkpoint" | "empty" | "error";

export default function PracticeRunner({ onExit }: { onExit: () => void }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [sessionId, setSessionId] = useState<number>(0);
  const [batch, setBatch] = useState<PracticeQuestion[]>([]);
  const [idx, setIdx] = useState(0);
  const [input, setInput] = useState("");
  const [answered, setAnswered] = useState<Record<number, string>>({}); // questionId -> given
  const [checkpoint, setCheckpoint] = useState<CheckpointItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  // live counters
  const [activeSeconds, setActiveSeconds] = useState(0);
  const [earnedTodayCents, setEarnedTodayCents] = useState(0);
  const [capCents, setCapCents] = useState(1000);
  const [walletCents, setWalletCents] = useState(0);
  const [coinFlash, setCoinFlash] = useState(false);

  const unsyncedRef = useRef(0);     // seconds counted but not yet sent
  const sessionIdRef = useRef(0);
  const runningRef = useRef(false);  // true while she's actively practising

  const loadBatch = useCallback(async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/math/next?count=${BATCH}`);
      const data = (await res.json()) as { questions: PracticeQuestion[] };
      if (!data.questions || data.questions.length === 0) {
        setPhase("empty");
        return;
      }
      setBatch(data.questions);
      setIdx(0);
      setInput("");
      setAnswered({});
      setPhase("answering");
    } catch {
      setErrMsg("Couldn't load questions. Please try again.");
      setPhase("error");
    } finally {
      setBusy(false);
    }
  }, []);

  // Start the session once on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/math/session/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ day: localDay() }),
        });
        const s = (await res.json()) as SessionStart;
        if (cancelled) return;
        setSessionId(s.sessionId);
        sessionIdRef.current = s.sessionId;
        setEarnedTodayCents(s.earnedTodayCents);
        setCapCents(s.capCents);
        setWalletCents(s.walletCents);
        runningRef.current = true;
        await loadBatch();
      } catch {
        if (!cancelled) { setErrMsg("Couldn't start your session."); setPhase("error"); }
      }
    })();
    return () => { cancelled = true; };
  }, [loadBatch]);

  // Practice timer: count 1s ticks while the tab is visible, flush every 15s.
  useEffect(() => {
    const flush = async () => {
      const delta = unsyncedRef.current;
      if (delta <= 0 || !sessionIdRef.current) return;
      unsyncedRef.current = 0;
      try {
        const res = await fetch("/api/math/session/heartbeat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: sessionIdRef.current, deltaSeconds: delta }),
        });
        const d = (await res.json()) as {
          activeSeconds: number; earnedTodayCents: number; walletCents: number; justEarnedCents: number;
        };
        setActiveSeconds(d.activeSeconds);
        setEarnedTodayCents(d.earnedTodayCents);
        setWalletCents(d.walletCents);
        if (d.justEarnedCents > 0) {
          setCoinFlash(true);
          window.setTimeout(() => setCoinFlash(false), 2500);
        }
      } catch {
        unsyncedRef.current += delta; // put it back, try again next flush
      }
    };

    const id = window.setInterval(() => {
      if (!runningRef.current || document.hidden) return;
      unsyncedRef.current += 1;
      setActiveSeconds((s) => s + 1); // optimistic local tick
      if (unsyncedRef.current >= HEARTBEAT_SECONDS) flush();
    }, 1000);

    return () => {
      window.clearInterval(id);
      flush(); // flush remaining time on unmount
    };
  }, []);

  const current = batch[idx];
  const isLast = idx === batch.length - 1;

  const submitAnswer = async () => {
    if (!current || busy) return;
    setBusy(true);
    try {
      await fetch("/api/math/answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, questionId: current.id, givenAnswer: input.trim() }),
      });
      const nextAnswered = { ...answered, [current.id]: input.trim() };
      setAnswered(nextAnswered);

      if (isLast) {
        // Fetch the checkpoint review for the whole batch.
        const ids = batch.map((q) => q.id);
        const res = await fetch("/api/math/checkpoint", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, questionIds: ids }),
        });
        const data = (await res.json()) as { items: CheckpointItem[] };
        setCheckpoint(data.items);
        setPhase("checkpoint");
      } else {
        setIdx((i) => i + 1);
        setInput("");
      }
    } catch {
      setErrMsg("Couldn't save your answer. Check your connection.");
      setPhase("error");
    } finally {
      setBusy(false);
    }
  };

  const afterCheckpoint = (result: { walletCents: number }) => {
    setWalletCents(result.walletCents);
    loadBatch();
  };

  /* ── render ── */

  if (phase === "loading") return <p className="empty-state">Getting your questions ready… ✏️</p>;
  if (phase === "error") {
    return (
      <div className="math-empty-bank">
        <p>😅 {errMsg}</p>
        <button className="math-start-btn secondary" onClick={onExit}>Back home</button>
      </div>
    );
  }
  if (phase === "empty") {
    return (
      <div className="math-empty-bank">
        <p>📚 No questions to practise yet.</p>
        <p className="math-earn-hint">Ask a grown-up to import an exam in the Grown-ups tab.</p>
        <button className="math-start-btn secondary" onClick={onExit}>Back home</button>
      </div>
    );
  }

  return (
    <div className="math-runner">
      <PracticeStatusBar
        activeSeconds={activeSeconds}
        earnedTodayCents={earnedTodayCents}
        capCents={capCents}
        walletCents={walletCents}
        coinFlash={coinFlash}
      />

      {phase === "answering" && current && (
        <div className="math-q-card">
          <div className="math-q-head">
            <span className="category-badge math-topic-badge">{current.topic}</span>
            <span className="math-q-progress">Question {idx + 1} of {batch.length}</span>
          </div>

          {current.image && (
            <img className="math-q-image" src={current.image} alt="Question figure" />
          )}

          <p className="math-q-text">{current.question_text}</p>

          <AnswerInput
            question={current}
            value={input}
            onChange={setInput}
            onSubmit={submitAnswer}
          />

          <div className="math-q-actions">
            <button className="math-next-btn" onClick={submitAnswer} disabled={busy}>
              {isLast ? "Check my answers ✅" : "Next question →"}
            </button>
          </div>
          <p className="math-q-hint-note">Answer all 5, then we'll check them together — no peeking! 🙈</p>
        </div>
      )}

      {phase === "checkpoint" && (
        <CheckpointReview
          sessionId={sessionId}
          items={checkpoint}
          questionIds={batch.map((q) => q.id)}
          onContinue={afterCheckpoint}
          onExit={onExit}
        />
      )}
    </div>
  );
}

/* ── status bar ── */

function PracticeStatusBar({
  activeSeconds, earnedTodayCents, capCents, walletCents, coinFlash,
}: {
  activeSeconds: number; earnedTodayCents: number; capCents: number; walletCents: number; coinFlash: boolean;
}) {
  return (
    <div className="math-statusbar">
      <span>⏱ {fmtDuration(activeSeconds)}</span>
      <span className={coinFlash ? "math-earn-flash flash" : "math-earn-flash"}>
        $ {aud(earnedTodayCents)} <span className="math-status-dim">/ {aud(capCents)}</span>
      </span>
      <span>💰 {aud(walletCents)}</span>
    </div>
  );
}

/* ── answer input by type ── */

function AnswerInput({
  question, value, onChange, onSubmit,
}: {
  question: PracticeQuestion; value: string; onChange: (v: string) => void; onSubmit: () => void;
}) {
  if (question.answer_type === "mc" && question.options.length > 0) {
    return (
      <div className="math-mc-options">
        {question.options.map((opt, i) => (
          <button
            key={i}
            className={`math-mc-option ${value === opt ? "selected" : ""}`}
            onClick={() => onChange(opt)}
          >
            {opt}
          </button>
        ))}
      </div>
    );
  }
  return (
    <input
      className="math-answer-input"
      type="text"
      inputMode={question.answer_type === "numeric" ? "decimal" : "text"}
      placeholder="Type your answer…"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") onSubmit(); }}
      autoFocus
    />
  );
}
