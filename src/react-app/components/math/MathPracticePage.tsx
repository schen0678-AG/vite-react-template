import { useCallback, useEffect, useState } from "react";
import NavBar from "../NavBar";
import PracticeRunner from "./PracticeRunner";
import MathProfile from "./MathProfile";
import RewardsWallet from "./RewardsWallet";
import ParentPanel from "./ParentPanel";
import { aud, fmtDuration, localDay } from "./mathTypes";
import type { MathStudent, TodaySummary, Reward } from "./mathTypes";

type Tab = "home" | "practice" | "profile" | "rewards" | "parent";

const TABS: { key: Tab; label: string }[] = [
  { key: "home", label: "🏠 Home" },
  { key: "practice", label: "✏️ Practise" },
  { key: "profile", label: "📈 My Progress" },
  { key: "rewards", label: "🏆 Rewards" },
  { key: "parent", label: "⚙️ Grown-ups" },
];

export default function MathPracticePage() {
  const [student, setStudent] = useState<MathStudent | null>(null);
  const [tab, setTab] = useState<Tab>("home");
  const [reloadKey, setReloadKey] = useState(0);

  const loadStudent = useCallback(async () => {
    try {
      const res = await fetch("/api/math/student");
      if (res.ok) setStudent((await res.json()) as MathStudent);
    } catch {
      /* ignore — page still renders */
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(loadStudent, 0);
    return () => clearTimeout(t);
  }, [loadStudent]);

  const bumpReload = () => setReloadKey((k) => k + 1);

  return (
    <div className="landing piano-page math-page">
      <NavBar />
      <main className="piano-main math-main">
        <h1 className="piano-title math-title">
          <span aria-hidden>{student?.avatar ?? "🦊"}</span>{" "}
          {student ? `${student.name}'s Maths Practice` : "Maths Practice"}
        </h1>

        <div className="filter-bar math-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              className={`filter-btn ${tab === t.key ? "active" : ""}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === "home" && (
          <HomeTab
            key={reloadKey}
            onStart={() => setTab("practice")}
            onGoParent={() => setTab("parent")}
          />
        )}
        {tab === "practice" && (
          <PracticeRunner onExit={() => { setTab("home"); bumpReload(); }} />
        )}
        {tab === "profile" && <MathProfile key={reloadKey} />}
        {tab === "rewards" && <RewardsWallet key={reloadKey} onChange={bumpReload} />}
        {tab === "parent" && (
          <ParentPanel
            student={student}
            onStudentChange={loadStudent}
            onChange={bumpReload}
          />
        )}
      </main>
    </div>
  );
}

/* ── Home dashboard ────────────────────────────────────────── */

function HomeTab({ onStart, onGoParent }: { onStart: () => void; onGoParent: () => void }) {
  const [summary, setSummary] = useState<TodaySummary | null>(null);
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [s, r] = await Promise.all([
          fetch(`/api/math/summary/today?day=${localDay()}`).then((x) => x.json()),
          fetch("/api/math/rewards").then((x) => x.json()),
        ]);
        if (cancelled) return;
        setSummary(s as TodaySummary);
        setRewards(r as Reward[]);
      } catch {
        /* ignore */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (loading) return <p className="empty-state">Loading…</p>;
  if (!summary) return <p className="empty-state">Could not load your summary.</p>;

  const pct = Math.round(summary.pct * 100);
  const nextReward = [...rewards]
    .filter((r) => r.active && r.cost_cents > summary.walletCents)
    .sort((a, b) => a.cost_cents - b.cost_cents)[0];
  const progressToReward = nextReward
    ? Math.min(100, (summary.walletCents / nextReward.cost_cents) * 100)
    : 100;

  return (
    <div className="math-home">
      {/* Wallet hero */}
      <div className="math-wallet-hero">
        <div className="math-wallet-label">💰 My Wallet</div>
        <div className="math-wallet-amount">{aud(summary.walletCents)}</div>
        {summary.streakDays > 0 && (
          <div className="math-streak">🔥 {summary.streakDays}-day streak — keep it going!</div>
        )}
      </div>

      {/* Today's KPI tiles */}
      <div className="math-kpi-row">
        <KpiTile icon="⏱" color="#6366f1" label="Time today" value={fmtDuration(summary.activeSeconds)} />
        <KpiTile icon="✅" color="#10b981" label="Solved today" value={`${summary.correct}/${summary.attempted}`} />
        <KpiTile icon="◔" color="#f97316" label="Correct" value={summary.attempted ? `${pct}%` : "—"} />
        <KpiTile icon="$" color="#16a34a" label="Earned today" value={aud(summary.earnedTodayCents)} sub={`/ ${aud(summary.capCents)} cap`} />
      </div>

      {/* Next reward progress */}
      {nextReward && (
        <div className="math-next-reward">
          <div className="math-next-reward-top">
            <span>{nextReward.emoji} Saving for <strong>{nextReward.name}</strong></span>
            <span>{aud(summary.walletCents)} / {aud(nextReward.cost_cents)}</span>
          </div>
          <div className="pet-progress">
            <div className="pet-progress-bar" style={{ width: `${progressToReward}%` }} />
          </div>
        </div>
      )}

      {/* Daily focus + start */}
      {summary.hasQuestions ? (
        <>
          {summary.dailyFocusTopic && (
            <div className="math-focus-card">
              <span className="math-focus-emoji" aria-hidden>🎯</span>
              <div>
                <div className="math-focus-title">Today's focus: {summary.dailyFocusTopic}</div>
                <div className="math-focus-sub">Let's get stronger at this one today!</div>
              </div>
            </div>
          )}
          <button className="math-start-btn" onClick={onStart}>
            ▶ Start practising
          </button>
          <p className="math-earn-hint">
            You earn money for every 30 minutes you practise (reading the answers counts too!),
            plus a bonus for a perfect set of 5. 💪
          </p>
        </>
      ) : (
        <div className="math-empty-bank">
          <p>📚 No questions yet!</p>
          <p className="math-earn-hint">Ask a grown-up to import an exam first.</p>
          <button className="math-start-btn secondary" onClick={onGoParent}>Go to Grown-ups tab</button>
        </div>
      )}
    </div>
  );
}

function KpiTile({ icon, color, label, value, sub }: { icon: string; color: string; label: string; value: string; sub?: string }) {
  return (
    <div className="math-kpi" style={{ borderColor: `${color}33` }}>
      <div className="math-kpi-label">
        <span style={{ color }}>{icon}</span> {label}
      </div>
      <div className="math-kpi-value">{value}</div>
      {sub && <div className="math-kpi-sub">{sub}</div>}
    </div>
  );
}
