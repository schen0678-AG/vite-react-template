import { useMemo, useState } from "react";
import { localDay } from "./mathTypes";
import type { CheckpointItem, Badge } from "./mathTypes";

type Mark = "correct" | "incorrect";

interface CompleteResult {
  perfect: boolean;
  bonusCents: number;
  walletCents: number;
  newBadges: Badge[];
}

export default function CheckpointReview({
  sessionId,
  items,
  questionIds,
  onContinue,
  onExit,
}: {
  sessionId: number;
  items: CheckpointItem[];
  questionIds: number[];
  onContinue: (r: { walletCents: number }) => void;
  onExit: () => void;
}) {
  // Marks: confidently-graded items are fixed; ambiguous ones start unmarked.
  const [marks, setMarks] = useState<Record<number, Mark>>(() => {
    const m: Record<number, Mark> = {};
    for (const it of items) {
      if (it.result === "correct") m[it.questionId] = "correct";
      else if (it.result === "incorrect") m[it.questionId] = "incorrect";
    }
    return m;
  });
  const [completing, setCompleting] = useState(false);
  const [complete, setComplete] = useState<CompleteResult | null>(null);

  const allResolved = useMemo(
    () => items.every((it) => marks[it.questionId] !== undefined),
    [items, marks],
  );
  const score = useMemo(
    () => items.filter((it) => marks[it.questionId] === "correct").length,
    [items, marks],
  );

  const selfMark = async (it: CheckpointItem, mark: Mark) => {
    setMarks((prev) => ({ ...prev, [it.questionId]: mark }));
    try {
      await fetch("/api/math/mark", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: it.attemptId, isCorrect: mark === "correct" }),
      });
    } catch {
      /* best-effort; the mark still shows locally */
    }
  };

  const finishSet = async () => {
    setCompleting(true);
    try {
      const res = await fetch("/api/math/set/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, questionIds, day: localDay() }),
      });
      setComplete((await res.json()) as CompleteResult);
    } catch {
      setComplete({ perfect: false, bonusCents: 0, walletCents: 0, newBadges: [] });
    } finally {
      setCompleting(false);
    }
  };

  if (complete) {
    return (
      <ScoreSummary
        score={score}
        total={items.length}
        result={complete}
        onNext={() => onContinue({ walletCents: complete.walletCents })}
        onExit={onExit}
      />
    );
  }

  return (
    <div className="math-checkpoint">
      <h2 className="math-checkpoint-title">Let's check your answers 🔍</h2>
      <p className="math-checkpoint-sub">
        {score} of {items.length} correct so far.
        {!allResolved && " Tap ✅ or ❌ on the ones we couldn't auto-check."}
      </p>

      {items.map((it) => (
        <ReviewCard key={it.questionId} item={it} mark={marks[it.questionId]} onSelfMark={selfMark} />
      ))}

      {allResolved ? (
        <button className="math-start-btn" onClick={finishSet} disabled={completing}>
          {completing ? "Checking…" : "See my score 🎉"}
        </button>
      ) : (
        <p className="math-q-hint-note">Mark the ✅ / ❌ ones above to see your score.</p>
      )}
    </div>
  );
}

/* ── one reviewed question ── */

function ReviewCard({
  item, mark, onSelfMark,
}: {
  item: CheckpointItem; mark: Mark | undefined; onSelfMark: (it: CheckpointItem, m: Mark) => void;
}) {
  const needsSelfMark = item.result === "ambiguous" && mark === undefined;
  const isCorrect = mark === "correct";
  const showSolution = mark === "incorrect";

  return (
    <div className={`math-review-card ${mark ? (isCorrect ? "ok" : "bad") : "pending"}`}>
      <div className="math-review-head">
        <span className="category-badge math-topic-badge">{item.topic}</span>
        {mark && <span className="math-review-mark">{isCorrect ? "✅" : "❌"}</span>}
      </div>

      {item.image && <img className="math-q-image" src={item.image} alt="Question figure" />}
      <p className="math-review-q">{item.questionText}</p>

      <div className="math-review-answers">
        <div>
          <span className="math-review-label">Your answer</span>
          <span className={`math-review-value ${mark === "incorrect" ? "wrong" : ""}`}>
            {item.givenAnswer || "—"}
          </span>
        </div>
        {(item.result !== "correct") && (
          <div>
            <span className="math-review-label">Correct answer</span>
            <span className="math-review-value right">{item.correctAnswer}</span>
          </div>
        )}
      </div>

      {needsSelfMark && (
        <div className="math-selfmark">
          <span>Did you get this right?</span>
          <button className="math-selfmark-btn yes" onClick={() => onSelfMark(item, "correct")}>✅ Yes</button>
          <button className="math-selfmark-btn no" onClick={() => onSelfMark(item, "incorrect")}>❌ No</button>
        </div>
      )}

      {showSolution && (
        <div className="math-solution">
          <div className="math-solution-title">👩‍🏫 How to do it</div>
          <p className="math-solution-text">{item.workedSolution}</p>
          <ExplainBox questionId={item.questionId} />
        </div>
      )}
    </div>
  );
}

/* ── "I'm still confused" → the only metered call ── */

function ExplainBox({ questionId }: { questionId: number }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const ask = async () => {
    if (!text.trim() || loading) return;
    setLoading(true);
    setError("");
    setAnswer("");
    try {
      const res = await fetch("/api/math/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ questionId, question: text.trim(), day: localDay() }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      if (!res.ok) setError(data.error || "Couldn't get help right now.");
      else setAnswer(data.answer || "");
    } catch {
      setError("Couldn't get help right now.");
    } finally {
      setLoading(false);
    }
  };

  if (!open) {
    return (
      <button className="math-explain-toggle" onClick={() => setOpen(true)}>
        🙋 I'm still confused — ask the teacher
      </button>
    );
  }

  return (
    <div className="math-explain">
      <textarea
        className="math-explain-input"
        rows={2}
        placeholder="What part is confusing? e.g. 'Why do we divide by 3?'"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button className="math-next-btn small" onClick={ask} disabled={loading || !text.trim()}>
        {loading ? "Thinking…" : "Ask 👩‍🏫"}
      </button>
      {error && <p className="math-explain-error">{error}</p>}
      {answer && (
        <div className="math-explain-answer">
          <span aria-hidden>👩‍🏫 </span>{answer}
        </div>
      )}
    </div>
  );
}

/* ── end-of-set score ── */

function ScoreSummary({
  score, total, result, onNext, onExit,
}: {
  score: number; total: number; result: CompleteResult; onNext: () => void; onExit: () => void;
}) {
  const perfect = score === total;
  return (
    <div className="math-score">
      <div className="math-score-emoji" aria-hidden>{perfect ? "🎉" : score >= total * 0.6 ? "😃" : "💪"}</div>
      <h2 className="math-score-title">
        {perfect ? "Perfect set!" : score >= total * 0.6 ? "Great work!" : "Good effort!"}
      </h2>
      <div className="math-score-big">{score} / {total}</div>

      {result.bonusCents > 0 && (
        <div className="math-score-bonus">💰 Perfect-set bonus earned!</div>
      )}
      {result.newBadges.length > 0 && (
        <div className="math-score-badges">
          {result.newBadges.map((b) => (
            <span key={b.code} className="math-badge-chip">{b.emoji} {b.name}</span>
          ))}
        </div>
      )}

      <div className="math-score-actions">
        <button className="math-start-btn" onClick={onNext}>Next 5 questions →</button>
        <button className="math-start-btn secondary" onClick={onExit}>Stop for today</button>
      </div>
    </div>
  );
}
