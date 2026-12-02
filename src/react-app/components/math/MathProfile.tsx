import { useEffect, useState } from "react";
import type { Profile } from "./mathTypes";

export default function MathProfile() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/math/profile");
        if (!cancelled) setProfile((await res.json()) as Profile);
      } catch {
        /* ignore */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (loading) return <p className="empty-state">Loading your progress…</p>;
  if (!profile) return <p className="empty-state">Could not load your progress.</p>;

  const { totals, topics, strengths, weakPoints, recentMistakes, badges, streakDays } = profile;
  const acc = Math.round(totals.accuracy * 100);

  if (totals.attempted === 0) {
    return (
      <div className="math-empty-bank">
        <p>📈 Your progress will show up here after you practise.</p>
        <p className="math-earn-hint">Head to the Practise tab to get started!</p>
      </div>
    );
  }

  return (
    <div className="math-profile">
      {/* Headline stats */}
      <div className="math-kpi-row">
        <div className="math-kpi" style={{ borderColor: "#6366f133" }}>
          <div className="math-kpi-label"><span style={{ color: "#6366f1" }}>✅</span> Total solved</div>
          <div className="math-kpi-value">{totals.correct}</div>
          <div className="math-kpi-sub">of {totals.attempted} tried</div>
        </div>
        <div className="math-kpi" style={{ borderColor: "#f9731633" }}>
          <div className="math-kpi-label"><span style={{ color: "#f97316" }}>◔</span> Accuracy</div>
          <div className="math-kpi-value">{acc}%</div>
        </div>
        <div className="math-kpi" style={{ borderColor: "#ef444433" }}>
          <div className="math-kpi-label"><span style={{ color: "#ef4444" }}>🔥</span> Streak</div>
          <div className="math-kpi-value">{streakDays}</div>
          <div className="math-kpi-sub">day{streakDays === 1 ? "" : "s"}</div>
        </div>
      </div>

      {/* Badges */}
      {badges.length > 0 && (
        <section className="math-section">
          <h3 className="math-section-title">🏅 Badges</h3>
          <div className="math-badge-shelf">
            {badges.map((b) => (
              <span key={b.code} className="math-badge-chip big" title={b.name}>{b.emoji} {b.name}</span>
            ))}
          </div>
        </section>
      )}

      {/* Strengths */}
      {strengths.length > 0 && (
        <section className="math-section">
          <h3 className="math-section-title">💪 You're strong at</h3>
          <div className="math-badge-shelf">
            {strengths.map((t) => <span key={t} className="math-strength-chip">{t}</span>)}
          </div>
        </section>
      )}

      {/* Weak points */}
      {weakPoints.length > 0 && (
        <section className="math-section">
          <h3 className="math-section-title">🎯 Let's work on</h3>
          {weakPoints.map((w) => (
            <div key={w.topic} className="math-weak-row">
              <span className="math-weak-topic">{w.topic}</span>
              <div className="pet-progress math-weak-bar">
                <div className="pet-progress-bar weak" style={{ width: `${Math.round(w.accuracy * 100)}%` }} />
              </div>
              <span className="math-weak-pct">{Math.round(w.accuracy * 100)}%</span>
            </div>
          ))}
        </section>
      )}

      {/* All topics mastery */}
      <section className="math-section">
        <h3 className="math-section-title">📚 All topics</h3>
        {topics.map((t) => (
          <div key={t.topic} className="math-weak-row">
            <span className="math-weak-topic">{t.topic}</span>
            <div className="pet-progress math-weak-bar">
              <div className="pet-progress-bar" style={{ width: `${Math.round(t.accuracy * 100)}%` }} />
            </div>
            <span className="math-weak-pct">{t.correct}/{t.attempts}</span>
          </div>
        ))}
      </section>

      {/* Recent mistakes */}
      {recentMistakes.length > 0 && (
        <section className="math-section">
          <h3 className="math-section-title">📝 Recent tricky ones</h3>
          {recentMistakes.map((m, i) => (
            <div key={i} className="math-mistake">
              <span className="category-badge math-topic-badge">{m.topic}</span>
              <p className="math-mistake-q">{m.question_text}</p>
              <p className="math-mistake-a">
                You wrote <strong className="wrong">{m.given_answer || "—"}</strong> · answer was <strong className="right">{m.correct_answer}</strong>
              </p>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
