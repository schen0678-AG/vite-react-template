// Permanent per-user codes: PRJ-001 / REQ-001 / FEA-001 / ACT-001.
// D1 has no interactive transactions, so the increment is one atomic UPSERT …
// RETURNING statement — D1 serialises statements, so concurrent callers can
// never receive the same number, and numbers are never handed out twice.

export type CodeType = "project" | "requirement" | "feature" | "action";

export const CODE_PREFIX: Record<CodeType, string> = {
  project: "PRJ",
  requirement: "REQ",
  feature: "FEA",
  action: "ACT",
};

export function formatCode(type: CodeType, n: number): string {
  return `${CODE_PREFIX[type]}-${String(n).padStart(3, "0")}`;
}

export async function nextCode(db: D1Database, userId: string, type: CodeType): Promise<string> {
  const row = await db
    .prepare(
      `INSERT INTO counters (user_id, type, next_number) VALUES (?, ?, 2)
       ON CONFLICT (user_id, type) DO UPDATE SET next_number = next_number + 1
       RETURNING next_number - 1 AS n`,
    )
    .bind(userId, type)
    .first<{ n: number }>();
  if (!row) throw new Error("code generator returned no row");
  return formatCode(type, row.n);
}
