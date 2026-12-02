import { useCallback, useEffect, useState } from "react";
import { aud } from "./mathTypes";
import type { Reward, Redemption, LedgerEntry } from "./mathTypes";

const KIND_META: Record<string, { emoji: string; label: string }> = {
  earn: { emoji: "⏱", label: "Practice time" },
  bonus: { emoji: "💯", label: "Bonus" },
  streak: { emoji: "🔥", label: "Daily bonus" },
  redeem: { emoji: "🎁", label: "Redeemed" },
  adjust: { emoji: "✏️", label: "Adjustment" },
};

export default function RewardsWallet({ onChange }: { onChange: () => void }) {
  const [balance, setBalance] = useState(0);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [redemptions, setRedemptions] = useState<Redemption[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [w, r, red] = await Promise.all([
        fetch("/api/math/wallet").then((x) => x.json()),
        fetch("/api/math/rewards").then((x) => x.json()),
        fetch("/api/math/redemptions").then((x) => x.json()),
      ]);
      setBalance((w as { balanceCents: number }).balanceCents);
      setLedger((w as { ledger: LedgerEntry[] }).ledger);
      setRewards(r as Reward[]);
      setRedemptions(red as Redemption[]);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const redeem = async (reward: Reward) => {
    setMsg("");
    try {
      const res = await fetch("/api/math/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rewardId: reward.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsg((data as { error?: string }).error || "Couldn't redeem that yet.");
      } else {
        setMsg(`🎉 Requested "${reward.name}"! Ask a grown-up to approve it.`);
        await load();
        onChange();
      }
    } catch {
      setMsg("Something went wrong. Try again.");
    }
  };

  if (loading) return <p className="empty-state">Loading your wallet…</p>;

  return (
    <div className="math-rewards">
      <div className="math-wallet-hero">
        <div className="math-wallet-label">💰 My Wallet</div>
        <div className="math-wallet-amount">{aud(balance)}</div>
      </div>

      {msg && <div className="math-info-banner">{msg}</div>}

      {/* Store */}
      <section className="math-section">
        <h3 className="math-section-title">🛍️ Rewards store</h3>
        {rewards.length === 0 ? (
          <p className="math-earn-hint">No rewards yet — ask a grown-up to add some in the Grown-ups tab!</p>
        ) : (
          <div className="math-reward-grid">
            {rewards.filter((r) => r.active).map((r) => {
              const affordable = balance >= r.cost_cents;
              return (
                <div key={r.id} className={`math-reward-card ${affordable ? "ready" : ""}`}>
                  <div className="math-reward-emoji">{r.emoji}</div>
                  <div className="math-reward-name">{r.name}</div>
                  {r.description && <div className="math-reward-desc">{r.description}</div>}
                  <div className="math-reward-cost">{aud(r.cost_cents)}</div>
                  <button
                    className="math-next-btn small"
                    disabled={!affordable}
                    onClick={() => redeem(r)}
                  >
                    {affordable ? "Redeem 🎁" : "Keep saving"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Redemption status */}
      {redemptions.length > 0 && (
        <section className="math-section">
          <h3 className="math-section-title">📦 My redemptions</h3>
          {redemptions.map((r) => (
            <div key={r.id} className="math-ledger-row">
              <span>{r.name}</span>
              <span className={`math-redeem-status ${r.status}`}>{r.status}</span>
              <span>{aud(r.cost_cents)}</span>
            </div>
          ))}
        </section>
      )}

      {/* Ledger */}
      <section className="math-section">
        <h3 className="math-section-title">🧾 Recent activity</h3>
        {ledger.length === 0 ? (
          <p className="math-earn-hint">Start practising to earn your first coins! 💪</p>
        ) : (
          ledger.map((e) => {
            const meta = KIND_META[e.kind] ?? { emoji: "•", label: e.kind };
            const pos = e.amount_cents >= 0;
            return (
              <div key={e.id} className="math-ledger-row">
                <span>{meta.emoji} {e.reason || meta.label}</span>
                <span className={pos ? "math-amt pos" : "math-amt neg"}>
                  {pos ? "+" : "−"}{aud(Math.abs(e.amount_cents))}
                </span>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
