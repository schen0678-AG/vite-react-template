// Light sensitive-data check on every text field written through MCP
// (phase-2.md §4). Agentlytics stores distilled points and links only, so a
// phone, card, ID or account number is rejected with a clear error. It is a
// heuristic, not DLP: long business numbers (ABN, NMI) are rejected too, and
// that's accepted — link to the source system instead.

import type { FieldError } from "./validate";

// Removed before scanning: links (document links hold long digit runs), email
// addresses, ISO dates/times and Agentlytics codes.
const STRIP = [
  /\b(?:https?:\/\/|www\.)\S+/gi,
  /[^\s@]+@[^\s@]+\.[^\s@]+/g,
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?/g,
  /\b(?:PRJ|REQ|FEA|ACT)-\d+\b/gi,
];

// A number introduced by a word that names it (6+ digits). Plain "account" is
// not enough — ledger codes ("account 410000") are fine in finance mapping work.
const KEYWORD_NUMBER =
  /(?:\b(?:tfn|tax file(?: number)?|medicare|passport|licen[cs]e|bsb|ssn|social security|iban|swift|bank account|account (?:number|no\.?|#)|acct(?: no\.?)?|a\/c)(?![a-z])|身份证|账号|银行账户|护照)[^\d\n]{0,20}\d(?:[\s-]?\d){5,}/i;
const PASSPORT = /\bpassport\b[^A-Za-z0-9\n]{0,20}[A-Z]{1,2}\d{6,8}\b/i;
const IBAN = /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,4})?\b/;
const CN_ID = /\b\d{17}[\dXx]\b/;
// Digits with at most one space / dash / parenthesis pair between them. Commas
// and dots are not separators, so amounts ($1,200,000) and decimals stay apart.
const DIGIT_RUN = /\+?\(?\d(?:[ \-()]{0,2}\d)+/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

function classifyRun(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  const n = digits.length;
  if (raw.startsWith("+") && n >= 8 && n <= 15) return "a phone number";
  if (digits.startsWith("0") && n >= 9 && n <= 11) return "a phone number";
  if (n === 10 && /^1[38]00/.test(digits)) return "a phone number";
  if (n === 11 && /^1[3-9]/.test(digits)) return "a phone number";
  if (n >= 13 && n <= 19 && luhn(digits)) return "a card number";
  if (n >= 9) return "an ID or account number";
  return null;
}

/** Returns what the text looks like ("a phone number", …) or null when clean. */
export function sensitiveKind(text: string): string | null {
  let t = text;
  for (const re of STRIP) t = t.replace(re, " ");
  if (PASSPORT.test(t)) return "a passport number";
  if (KEYWORD_NUMBER.test(t)) return "an ID or account number";
  if (CN_ID.test(t)) return "an ID number";
  const iban = IBAN.exec(t);
  if (iban && iban[0].replace(/\D/g, "").length >= 8) return "a bank account number (IBAN)";
  for (const m of t.matchAll(DIGIT_RUN)) {
    const kind = classifyRun(m[0]);
    if (kind) return kind;
  }
  return null;
}

function reason(kind: string): string {
  return `looks like ${kind} — Agentlytics doesn't store personal or account data; keep it in your own mailbox or files and store a distilled point or link instead`;
}

/**
 * Checks every string inside `value` (strings, arrays, nested objects) and
 * returns one error per offending field, with paths like
 * `detail_yaml.context[0].point`.
 */
export function checkSensitive(field: string, value: unknown, out: FieldError[] = []): FieldError[] {
  if (typeof value === "string") {
    const kind = sensitiveKind(value);
    if (kind) out.push({ field, reason: reason(kind) });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => checkSensitive(`${field}[${i}]`, v, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) checkSensitive(`${field}.${k}`, v, out);
  }
  return out;
}
