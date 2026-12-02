import { useCallback, useEffect, useRef, useState } from "react";
import { aud } from "./mathTypes";
import type { MathStudent, Reward, Redemption, ExamRow } from "./mathTypes";

export default function ParentPanel({
  student, onStudentChange, onChange,
}: {
  student: MathStudent | null;
  onStudentChange: () => void;
  onChange: () => void;
}) {
  const [unlocked, setUnlocked] = useState(false);

  if (!unlocked) {
    return (
      <div className="math-gate">
        <p className="math-gate-emoji" aria-hidden>🔒</p>
        <p>This area is for grown-ups — importing exams, rewards and settings.</p>
        <button className="math-start-btn secondary" onClick={() => setUnlocked(true)}>
          I'm a grown-up — continue
        </button>
      </div>
    );
  }

  return (
    <div className="math-parent">
      <ImportExam onChange={onChange} />
      <StudentSettings student={student} onSaved={onStudentChange} />
      <RewardsManager onChange={onChange} />
      <Approvals onChange={onChange} />
    </div>
  );
}

/* ── Import exam ── */

function ImportExam({ onChange }: { onChange: () => void }) {
  const [json, setJson] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [exams, setExams] = useState<ExamRow[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadExams = useCallback(async () => {
    try {
      const res = await fetch("/api/math/exams");
      setExams((await res.json()) as ExamRow[]);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { loadExams(); }, [loadExams]);

  const importPack = async () => {
    setMsg(""); setBusy(true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      setMsg("That doesn't look like valid JSON. Paste the whole exam pack.");
      setBusy(false);
      return;
    }
    try {
      const res = await fetch("/api/math/exams/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsg((data as { error?: string }).error || "Import failed.");
      } else {
        setMsg(`✅ Imported ${(data as { count: number }).count} questions.`);
        setJson("");
        await loadExams();
        onChange();
      }
    } catch {
      setMsg("Import failed — check your connection.");
    } finally {
      setBusy(false);
    }
  };

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => setJson(String(reader.result || ""));
    reader.readAsText(f);
    e.target.value = "";
  };

  const removeExam = async (id: number) => {
    if (!confirm("Delete this exam and its questions?")) return;
    await fetch(`/api/math/exams/${id}`, { method: "DELETE" });
    await loadExams();
    onChange();
  };

  return (
    <section className="math-parent-section">
      <h3 className="math-section-title">📥 Import an exam</h3>
      <p className="math-earn-hint">
        Generate the exam pack offline in Claude Code (see <code>scripts/math-exam-prompt.md</code>),
        then paste the JSON here or load the file. No API tokens are used for this step.
      </p>
      <textarea
        className="math-explain-input tall"
        placeholder='Paste exam-pack JSON here — {"title": …, "questions": [ … ]}'
        value={json}
        onChange={(e) => setJson(e.target.value)}
      />
      <div className="math-parent-actions">
        <button className="math-next-btn small" onClick={importPack} disabled={busy || !json.trim()}>
          {busy ? "Importing…" : "Import questions"}
        </button>
        <button className="math-start-btn secondary tiny" onClick={() => fileRef.current?.click()}>
          Load .json file
        </button>
        <input ref={fileRef} type="file" accept=".json,application/json" style={{ display: "none" }} onChange={onFile} />
      </div>
      {msg && <div className="math-info-banner">{msg}</div>}

      {exams.length > 0 && (
        <div className="math-exam-list">
          {exams.map((e) => (
            <div key={e.id} className="math-ledger-row">
              <span>{e.title}</span>
              <span className="math-status-dim">{e.question_count} Qs</span>
              <button className="math-delete-x" onClick={() => removeExam(e.id)} aria-label="Delete exam">×</button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ── Student + reward settings ── */

function StudentSettings({ student, onSaved }: { student: MathStudent | null; onSaved: () => void }) {
  const [form, setForm] = useState<MathStudent | null>(student);
  const [msg, setMsg] = useState("");
  useEffect(() => { setForm(student); }, [student]);
  if (!form) return null;

  const set = (patch: Partial<MathStudent>) => setForm({ ...form, ...patch });
  const dollars = (cents: number) => (cents / 100).toString();
  const toCents = (v: string) => Math.max(0, Math.round(parseFloat(v || "0") * 100));

  const save = async () => {
    setMsg("");
    const res = await fetch("/api/math/student", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    if (res.ok) { setMsg("✅ Saved"); onSaved(); } else setMsg("Couldn't save.");
  };

  return (
    <section className="math-parent-section">
      <h3 className="math-section-title">🧒 Student & reward rule</h3>
      <div className="math-field-grid">
        <label>Name<input value={form.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label>Avatar<input value={form.avatar} onChange={(e) => set({ avatar: e.target.value })} maxLength={4} /></label>
        <label>Year<input value={form.grade} onChange={(e) => set({ grade: e.target.value })} /></label>
        <label>Minutes per block<input type="number" value={form.block_minutes} onChange={(e) => set({ block_minutes: parseInt(e.target.value || "0", 10) })} /></label>
        <label>$ per block<input type="number" step="0.5" value={dollars(form.dollars_per_block_cents)} onChange={(e) => set({ dollars_per_block_cents: toCents(e.target.value) })} /></label>
        <label>Daily cap $<input type="number" step="0.5" value={dollars(form.daily_cap_cents)} onChange={(e) => set({ daily_cap_cents: toCents(e.target.value) })} /></label>
        <label>Perfect-set bonus $<input type="number" step="0.5" value={dollars(form.perfect_set_bonus_cents)} onChange={(e) => set({ perfect_set_bonus_cents: toCents(e.target.value) })} /></label>
        <label>Daily streak bonus $<input type="number" step="0.5" value={dollars(form.streak_bonus_cents)} onChange={(e) => set({ streak_bonus_cents: toCents(e.target.value) })} /></label>
        <label>"Explain" limit / day<input type="number" value={form.daily_explain_cap} onChange={(e) => set({ daily_explain_cap: parseInt(e.target.value || "0", 10) })} /></label>
      </div>
      <div className="math-parent-actions">
        <button className="math-next-btn small" onClick={save}>Save settings</button>
        {msg && <span className="math-status-dim">{msg}</span>}
      </div>
    </section>
  );
}

/* ── Rewards catalogue ── */

function RewardsManager({ onChange }: { onChange: () => void }) {
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("🎁");
  const [cost, setCost] = useState("");
  const [desc, setDesc] = useState("");

  const load = useCallback(async () => {
    const res = await fetch("/api/math/rewards");
    setRewards((await res.json()) as Reward[]);
  }, []);
  useEffect(() => { const t = setTimeout(load, 0); return () => clearTimeout(t); }, [load]);

  const add = async () => {
    if (!name.trim() || !cost) return;
    await fetch("/api/math/rewards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(), emoji: emoji || "🎁",
        cost_cents: Math.max(0, Math.round(parseFloat(cost) * 100)),
        description: desc.trim(),
      }),
    });
    setName(""); setEmoji("🎁"); setCost(""); setDesc("");
    await load();
    onChange();
  };

  const remove = async (id: number) => {
    await fetch(`/api/math/rewards/${id}`, { method: "DELETE" });
    await load();
    onChange();
  };

  return (
    <section className="math-parent-section">
      <h3 className="math-section-title">🎁 Rewards she can redeem</h3>
      {rewards.map((r) => (
        <div key={r.id} className="math-ledger-row">
          <span>{r.emoji} {r.name}</span>
          <span className="math-status-dim">{aud(r.cost_cents)}</span>
          <button className="math-delete-x" onClick={() => remove(r.id)} aria-label="Delete reward">×</button>
        </div>
      ))}
      <div className="math-field-grid" style={{ marginTop: 10 }}>
        <label>Emoji<input value={emoji} onChange={(e) => setEmoji(e.target.value)} maxLength={4} /></label>
        <label>Reward name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. 1 hour screen time" /></label>
        <label>Cost $<input type="number" step="0.5" value={cost} onChange={(e) => setCost(e.target.value)} /></label>
        <label>Note (optional)<input value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      </div>
      <div className="math-parent-actions">
        <button className="math-next-btn small" onClick={add} disabled={!name.trim() || !cost}>Add reward</button>
      </div>
    </section>
  );
}

/* ── Approvals ── */

function Approvals({ onChange }: { onChange: () => void }) {
  const [reds, setReds] = useState<Redemption[]>([]);

  const load = useCallback(async () => {
    const res = await fetch("/api/math/redemptions");
    setReds((await res.json()) as Redemption[]);
  }, []);
  useEffect(() => { const t = setTimeout(load, 0); return () => clearTimeout(t); }, [load]);

  const decide = async (id: number, approve: boolean) => {
    await fetch(`/api/math/redemptions/${id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approve }),
    });
    await load();
    onChange();
  };

  const pending = reds.filter((r) => r.status === "requested");

  return (
    <section className="math-parent-section">
      <h3 className="math-section-title">✅ Approve redemptions</h3>
      {pending.length === 0 ? (
        <p className="math-earn-hint">No requests waiting.</p>
      ) : (
        pending.map((r) => (
          <div key={r.id} className="math-ledger-row">
            <span>{r.name} · {aud(r.cost_cents)}</span>
            <span className="math-parent-actions">
              <button className="math-selfmark-btn yes" onClick={() => decide(r.id, true)}>Approve</button>
              <button className="math-selfmark-btn no" onClick={() => decide(r.id, false)}>Deny</button>
            </span>
          </div>
        ))
      )}
    </section>
  );
}
