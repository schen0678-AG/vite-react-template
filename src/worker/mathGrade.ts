// Deterministic, zero-token answer grading for the maths practice app.
//
// gradeAnswer returns:
//   "correct"    — confidently equal to the predefined answer
//   "incorrect"  — confidently different (only for numeric / multiple-choice,
//                  where equality is well-defined)
//   "ambiguous"  — can't be sure (worded/algebraic answers, parse failures) →
//                  the UI shows the correct answer and the kid self-confirms.
//
// The bias is deliberate: never mark a text answer "incorrect" automatically,
// because "the perimeter is 12 cm" vs "12cm" vs "12 centimetres" are all right.
// When in doubt we return "ambiguous" and let her check honestly.

export type GradeResult = "correct" | "incorrect" | "ambiguous";
export type AnswerType = "numeric" | "text" | "mc";

const NUM_TOLERANCE = 1e-6;

// Strip decoration humans and models add around answers.
function clean(raw: string): string {
  return (raw ?? "")
    .toString()
    .trim()
    .toLowerCase()
    .replace(/^(the\s+)?(answer|result|solution)\s*(is|=|:)\s*/i, "")
    .replace(/[a-z]+\s*=\s*/i, "") // drop a leading "x =" / "y ="
    .replace(/\s+/g, " ")
    .trim();
}

// Remove spaces, common units, currency and thousands separators so
// "1,200 cm" and "1200cm" compare equal as strings/numbers.
function stripUnitsAndSpace(s: string): string {
  return s
    .replace(/[,\s]/g, "")
    .replace(/(cm|mm|km|kg|ml|litres?|l|metres?|m|dollars?|\$|%|units?|degrees?|°)$/i, "");
}

// Parse a plain number OR a simple fraction "a/b" into a float. Returns null
// if it isn't cleanly numeric.
function toNumber(s: string): number | null {
  const t = stripUnitsAndSpace(s).replace(/^\+/, "");
  if (t === "") return null;

  const frac = t.match(/^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/);
  if (frac) {
    const denom = parseFloat(frac[2]);
    if (denom === 0) return null;
    return parseFloat(frac[1]) / denom;
  }

  if (/^-?\d+(?:\.\d+)?$/.test(t)) return parseFloat(t);
  return null;
}

// A "±" answer like "±4" or "+/-4" expands to two acceptable values.
function plusMinusValues(s: string): number[] | null {
  const m = clean(s).match(/^(?:±|\+\/-|\+-)\s*(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return [v, -v];
}

export function gradeAnswer(
  givenRaw: string,
  correctRaw: string,
  answerType: AnswerType,
): GradeResult {
  const given = clean(givenRaw);
  const correct = clean(correctRaw);

  if (given === "") return "ambiguous"; // blank → let her review
  if (given === correct) return "correct"; // exact textual match, any type

  // Multiple choice: match by option letter/value, else it's simply wrong.
  if (answerType === "mc") {
    const g = given.replace(/[).\s]/g, "");
    const c = correct.replace(/[).\s]/g, "");
    return g === c ? "correct" : "incorrect";
  }

  // ± answers (both signs acceptable).
  const pm = plusMinusValues(correctRaw);
  if (pm) {
    const gn = toNumber(given);
    if (gn !== null && pm.some((v) => Math.abs(v - gn) < NUM_TOLERANCE)) return "correct";
  }

  // Pure numeric comparison (handles fractions/decimals/units).
  const gNum = toNumber(given);
  const cNum = toNumber(correct);
  if (gNum !== null && cNum !== null) {
    return Math.abs(gNum - cNum) < NUM_TOLERANCE ? "correct" : "incorrect";
  }

  // Unit/space-insensitive string equality (e.g. "12 cm" vs "12cm").
  if (stripUnitsAndSpace(given) === stripUnitsAndSpace(correct)) return "correct";

  // A numeric target but a non-numeric answer, or two worded answers that
  // don't match textually → we can't be certain. Let her self-confirm.
  return "ambiguous";
}
