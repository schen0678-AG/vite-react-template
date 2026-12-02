# Exam → Practice Pack generator (run in Claude Code, on your subscription)

This turns a **screenshot of a maths exam** into a JSON "exam pack" you paste into
the app's **Grown-ups → Import** screen. It runs entirely on your Claude
subscription (Claude Code / desktop) — **it uses no metered API tokens**. The web
app never analyses the screenshot itself.

## How to use it

1. Put the exam screenshot(s) in a folder (e.g. `exam.png`, or `page1.png`,
   `page2.png`).
2. Open Claude Code in that folder and paste the **PROMPT** below, adding the
   image file name(s) at the end.
3. Claude reads the image, writes the JSON, and (for any question with a chart/
   diagram) crops that region locally with a tiny Python snippet and embeds it.
4. Copy the final JSON, open the app → **Grown-ups → Import an exam** → paste →
   **Import questions**. Done. (Or save it as `pack.json` and use *Load .json file*.)

Keep each embedded image small (the app rejects images over ~500 KB). Prefer PNG
crops no wider than ~800 px.

---

## The exam-pack JSON shape

```jsonc
{
  "title": "Year 8 Term 2 — Algebra Test",
  "subject": "Maths",
  "grade": "Year 8",
  "questions": [
    {
      "number": 1,
      "topic": "Algebra",                 // COARSE topic — this drives weak-point tracking.
                                          // Reuse the same topic names across exams
                                          // (e.g. "Algebra", "Fractions", "Geometry",
                                          // "Statistics", "Percentages", "Measurement").
      "subtopic": "Solving linear equations",
      "difficulty": "easy",               // easy | medium | hard
      "answer_type": "numeric",           // numeric | text | mc
      "options": [],                      // ONLY for answer_type "mc", e.g. ["A) 3","B) 5","C) 7"]
      "question_text": "Solve for x:  3x + 5 = 20",
      "correct_answer": "5",              // the final answer, short & clean (e.g. "5", "1/2", "12 cm", "B) 5")
      "worked_solution": "Great question! We want x on its own ... (see rules below)",
      "hint": "Undo the + 5 first, then undo the × 3.",
      "image": ""                         // "" for text-only, OR a base64 data URI (see below)
    }
  ]
}
```

---

## PROMPT (paste this into Claude Code)

> You are a **senior, experienced, and kind Year‑8 mathematics teacher** in
> Australia preparing practice material for one student. I will give you a
> screenshot of a maths exam. Read it carefully and produce a **single JSON
> object** (and nothing else) matching the schema I describe.
>
> For **every question** in the exam, create one entry with:
>
> - `number`, `topic` (coarse — reuse standard topic names so progress can be
>   tracked across exams: Algebra, Fractions, Percentages, Geometry, Measurement,
>   Statistics, Probability, Number, Ratios & Rates, Indices), `subtopic`,
>   `difficulty` (easy/medium/hard), and `answer_type` (`numeric`, `text`, or
>   `mc`).
> - `question_text`: the question rewritten cleanly as plain text. Keep the maths
>   readable (use `x`, `/` for fractions, `^` for powers, `π`, `°`). Do **not**
>   use LaTeX.
> - `options`: for multiple-choice only, the list of choices exactly as shown.
> - `correct_answer`: the correct final answer, short and clean (e.g. `5`,
>   `1/2`, `12 cm`, `B`). Solve it yourself — be certain it is right.
> - `worked_solution`: a warm, encouraging, **step‑by‑step** explanation in the
>   voice of a kind senior teacher. Explain the *why* at each step, not just the
>   how. Use simple language a 13‑year‑old understands. Point out the common
>   mistake to avoid. 3–7 short sentences. No jargon without explaining it.
> - `hint`: one short nudge that helps without giving the answer away.
> - `image`: see the rule below.
>
> **When a question depends on a picture** (a chart, diagram, geometric figure,
> number line, table of values, etc.) that you cannot fully capture in
> `question_text`, you MUST include a cropped picture of just that region so the
> student can see it. Do this by running a short local Python snippet, e.g.:
>
> ```python
> from PIL import Image
> import base64, io
> im = Image.open("exam.png")
> crop = im.crop((left, top, right, bottom))   # pixel box around THIS question's figure
> crop.thumbnail((800, 800))                    # keep it small
> buf = io.BytesIO(); crop.save(buf, format="PNG")
> print("data:image/png;base64," + base64.b64encode(buf.getvalue()).decode())
> ```
>
> Put the resulting `data:image/png;base64,...` string in that question's
> `image` field. For text‑only questions, set `image` to `""`. Keep each crop
> under ~500 KB.
>
> Output **only** the final JSON object — no commentary, no markdown fences.
>
> The screenshot(s): **exam.png**   ← (edit this to your file name(s))

---

## Tips

- If the exam spans several screenshots, run the prompt with all file names and
  ask for one combined pack, or import several packs — they all add to the same
  question bank and are graded/tracked together.
- Topics are the key to good weak‑point tracking. Keep them consistent between
  exams (always "Algebra", not sometimes "algebra" or "Linear equations").
- You can eyeball the crop box by opening the image; exact pixels don't matter,
  just capture the figure with a little margin.
- Re‑running is safe: importing again just adds another exam; delete old ones in
  the Grown‑ups tab.
