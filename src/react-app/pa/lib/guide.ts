// Pre-sale guide (FEA-061): one outline drives both renderings, the web page
// (GuidePage.tsx) and the Word document built here in Steven's browser. The
// Word file is saved by Steven; nothing is uploaded or sent.

export type GuideArea = "savings" | "backup" | "peak-demand" | "sustainability" | "other";
export type GuideBasis = "sheet" | "memory" | "steven" | "assumption";

export interface Guide {
  customer: string;
  format: "web" | "word";
  situation: string;
  scenario: string;
  solution: string;
  benefits: { area: GuideArea; point: string; basis: GuideBasis }[];
  assumptions: string[];
  questions_to_confirm: string[];
  sources: string[];
  date: string;
}

export const AREA_LABELS: Record<GuideArea, string> = {
  savings: "Savings",
  backup: "Backup",
  "peak-demand": "Peak demand",
  sustainability: "Sustainability",
  other: "Other benefits",
};

export const BASIS_LABELS: Record<GuideBasis, string> = {
  sheet: "Confirmed",
  memory: "Knowledge base",
  steven: "From Steven",
  assumption: "Assumption",
};

export const DRAFT_NOTE = "Draft for Steven, not sent. Assumptions are marked; no prices or contract terms unless Steven supplied them.";

export interface OutlineSection {
  heading: string;
  paragraphs?: string[];
  items?: { text: string; tag?: string }[];
  numbered?: boolean;
}

/** The guide's sections in reading order (empty ones left out). */
export function guideOutline(g: Guide): OutlineSection[] {
  const out: OutlineSection[] = [
    { heading: "Your situation", paragraphs: [g.situation] },
    { heading: "Industry scenario", paragraphs: [g.scenario] },
    { heading: "Proposed solution", paragraphs: [g.solution] },
  ];
  for (const area of Object.keys(AREA_LABELS) as GuideArea[]) {
    const items = g.benefits.filter((b) => b.area === area).map((b) => ({ text: b.point, tag: BASIS_LABELS[b.basis] }));
    if (items.length) out.push({ heading: AREA_LABELS[area], items });
  }
  if (g.assumptions.length) out.push({ heading: "Assumptions", items: g.assumptions.map((text) => ({ text })) });
  if (g.questions_to_confirm.length) out.push({ heading: "Questions to confirm", items: g.questions_to_confirm.map((text) => ({ text })), numbered: true });
  if (g.sources.length) out.push({ heading: "Sources", items: g.sources.map((text) => ({ text })) });
  return out;
}

export const guideTitle = (g: Guide) => `${g.customer} - pre-sale guide`;
export const guideFileName = (g: Guide) => `${g.customer.replace(/[\\/:*?"<>|]+/g, " ").trim()} pre-sale guide ${g.date}.docx`;

/** The guide as a Word document (docx is loaded only when asked for). */
export async function guideDocx(g: Guide): Promise<ArrayBuffer> {
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import("docx");
  const children: InstanceType<typeof Paragraph>[] = [
    new Paragraph({ text: guideTitle(g), heading: HeadingLevel.TITLE }),
    new Paragraph({ children: [new TextRun({ text: `${g.date} · ${DRAFT_NOTE}`, italics: true, color: "7A5A1A" })] }),
  ];
  for (const s of guideOutline(g)) {
    children.push(new Paragraph({ text: s.heading, heading: HeadingLevel.HEADING_2 }));
    for (const p of s.paragraphs ?? []) children.push(new Paragraph({ text: p }));
    (s.items ?? []).forEach((it, i) =>
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: s.numbered ? `${i + 1}. ` : "• " }),
            new TextRun({ text: it.text }),
            ...(it.tag ? [new TextRun({ text: `  (${it.tag})`, italics: true, color: it.tag === BASIS_LABELS.assumption ? "9A6A1C" : "666666" })] : []),
          ],
        }),
      ),
    );
  }
  const doc = new Document({ creator: "Agentlytics Solar Domain Expert", title: guideTitle(g), sections: [{ children }] });
  return Packer.toArrayBuffer(doc);
}
