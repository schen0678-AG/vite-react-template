// Website REST API for Agentlytics (phase 3), mounted at /api/pa. Auth is the
// pa_sid session cookie (session.ts), not the /api/* Google ID token. Reads and
// writes go through the same tool functions as MCP (tools.ts → queries/writes),
// so validation is identical. An admin may view another user's data with the
// X-PA-View-As header — read-only: any write while viewing is refused.

import { Hono, type Context } from "hono";
import { buildEml } from "./outbox";
import { getContext, getDraft, getTree, listDrafts, parseRef } from "./queries";
import { sessionUser } from "./session";
import { ToolError, executeTool } from "./tools";
import { WriteError, createNode, setNodeTags } from "./writes";
import { registerChatRoutes } from "./chat";
import {
  AGENT_NAME_RE,
  createAgentMemory,
  issueToken,
  memoryPoints,
  parseAgentDefinition,
  revokeToken,
  sameSkills,
} from "./agents";
import { SkillError, allowResubmit, approveProposal, listSkills, rejectProposal, removeSkill } from "./skills";
import { deleteSheet, editSheet, getSheet, listSheets } from "./sheets";
import { deleteGuide, getGuide, getGuideForSheet, listGuides } from "./guides";
import { dismissFlag, listFlags } from "./coreview";
import { PIPELINE_GROUPS, pipelineOverview } from "./pipeline";
import { saveDraft } from "./writes";
import { issueInstallKey, listInstallKeys, revokeInstallKey } from "./install-keys";

export type PaVars = {
  /** Whose data this request reads / writes (the viewed user when an admin views as). */
  userId: string;
  /** The signed-in user. */
  actorId: string;
  role: "admin" | "user";
  viewingAs: string | null;
};
export type PaEnv = { Bindings: Env; Variables: PaVars };
export type PaContext = Context<PaEnv>;

export const VIEW_AS_HEADER = "X-PA-View-As";
const ADMIN_NOTICE = "An admin can view your content (read-only).";
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

export const TEMPLATES: Record<string, { label: string; projects: { title: string; summary: string }[] }> = {
  work: {
    label: "Work projects",
    projects: [
      { title: "Core work", summary: "Main deliverables and day-to-day responsibilities." },
      { title: "Team and stakeholders", summary: "People, meetings and requests from others." },
      { title: "Process improvements", summary: "Ideas to make the work faster or simpler." },
      { title: "Learning", summary: "Skills, courses and reading." },
    ],
  },
  startup: {
    label: "Startup or side business",
    projects: [
      { title: "Product", summary: "What is being built and why." },
      { title: "Customers and sales", summary: "Leads, customers and feedback." },
      { title: "Marketing", summary: "Channels, content and campaigns." },
      { title: "Operations and finance", summary: "Admin, suppliers, accounts and compliance." },
    ],
  },
  personal: {
    label: "Personal and family",
    projects: [
      { title: "Home", summary: "Repairs, upgrades and household admin." },
      { title: "Family", summary: "Plans, school and activities." },
      { title: "Health", summary: "Appointments, fitness and habits." },
      { title: "Finances", summary: "Bills, savings and paperwork." },
      { title: "Travel", summary: "Trips and bookings." },
    ],
  },
  blank: { label: "Blank", projects: [] },
};

/* ── Helpers ───────────────────────────────────────────────── */

function errorResponse(c: Context, err: unknown) {
  if (err instanceof WriteError) {
    const status = err.message.startsWith("Not found") || err.message.startsWith("No deleted") ? 404 : 400;
    return c.json(err.errors ? { error: err.message, errors: err.errors } : { error: err.message }, status);
  }
  if (err instanceof ToolError) return c.json({ error: err.message }, 404);
  throw err;
}

async function tool(c: PaContext, name: string, args: unknown = {}) {
  try {
    return c.json(await executeTool(c.env.PA_DB, c.get("userId"), name, args));
  } catch (err) {
    return errorResponse(c, err);
  }
}

async function body(c: Context): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => ({}));
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

/** Path refs: "REQ-001" stays a code, "12" becomes a number (tools accept both). */
function ref(raw: string): string | number {
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

const flag = (v: string | undefined) => v === "1" || v === "true";

function slug(email: string): string {
  return (
    email
      .split("@")[0]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "user"
  );
}

/* ── App ───────────────────────────────────────────────────── */

export function buildPaWeb() {
  const web = new Hono<PaEnv>();

  web.use("*", async (c, next) => {
    const me = await sessionUser(c as unknown as Context<{ Bindings: Env }>);
    if (!me) return c.json({ error: "Not signed in" }, 401);
    c.set("actorId", me.id);
    c.set("role", me.role === "admin" ? "admin" : "user");
    c.set("userId", me.id);
    c.set("viewingAs", null);
    const viewAs = c.req.header(VIEW_AS_HEADER);
    if (viewAs && viewAs !== me.id) {
      if (me.role !== "admin") return c.json({ error: "Only an admin can view another user" }, 403);
      const target = await c.env.PA_DB.prepare("SELECT id FROM users WHERE id = ?").bind(viewAs).first<{ id: string }>();
      if (!target) return c.json({ error: `Not found: user ${viewAs}` }, 404);
      if (c.req.method !== "GET") return c.json({ error: "Read-only while viewing another user" }, 403);
      c.set("userId", target.id);
      c.set("viewingAs", target.id);
    }
    await next();
  });

  const adminOnly = async (c: PaContext, next: () => Promise<void>) => {
    if (c.get("role") !== "admin") return c.json({ error: "Admin only" }, 403);
    await next();
  };

  /* Me + onboarding */

  web.get("/me", async (c) => {
    const db = c.env.PA_DB;
    const [actor, viewed] = await Promise.all([
      db.prepare("SELECT id, email, name, role, onboarded_at FROM users WHERE id = ?").bind(c.get("actorId")).first(),
      c.get("viewingAs")
        ? db.prepare("SELECT id, email, name FROM users WHERE id = ?").bind(c.get("viewingAs")).first()
        : null,
    ]);
    return c.json({
      user: actor,
      onboarded: Boolean(actor?.onboarded_at),
      viewing_as: viewed,
      notice: ADMIN_NOTICE,
      templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, label: t.label, projects: t.projects.map((p) => p.title) })),
    });
  });

  web.post("/onboarding", async (c) => {
    const db = c.env.PA_DB;
    const userId = c.get("userId");
    const { template } = await body(c);
    const chosen = typeof template === "string" ? TEMPLATES[template] : undefined;
    if (!chosen) return c.json({ error: "Validation failed", errors: [{ field: "template", reason: "unknown template" }] }, 400);
    // Claim onboarding first so a double click can't create the projects twice.
    const claimed = await db
      .prepare("UPDATE users SET onboarded_at = datetime('now') WHERE id = ? AND onboarded_at IS NULL RETURNING id")
      .bind(userId)
      .first();
    if (!claimed) return c.json({ error: "Already onboarded" }, 409);
    await db.prepare("INSERT OR IGNORE INTO settings (user_id, writing_style) VALUES (?, '')").bind(userId).run();
    const created: string[] = [];
    for (const p of chosen.projects) {
      const res = await createNode(db, userId, { type: "project", title: p.title, summary: p.summary });
      created.push(String((res.node as { code?: unknown }).code));
    }
    return c.json({ created });
  });

  /* Read */

  web.get("/context", async (c) => c.json(await getContext(c.env.PA_DB, c.get("userId"))));
  web.get("/tree", async (c) =>
    c.json(await getTree(c.env.PA_DB, c.get("userId"), { includeImplemented: flag(c.req.query("all")) })),
  );
  web.get("/search", (c) =>
    tool(c, "search", {
      text: c.req.query("q") ?? "",
      type: c.req.query("type") || undefined,
      include_closed: flag(c.req.query("include_closed")),
    }),
  );

  /* Execution Pipeline (FEA-065): read-only, grouped work / personal / nowhere -> project -> works */

  web.get("/pipeline", async (c) => {
    try {
      const works = await pipelineOverview(c.env.PA_DB, c.get("userId"));
      const groups = PIPELINE_GROUPS.map((group) => {
        const projects: { code: string; title: string; works: typeof works }[] = [];
        for (const w of works.filter((x) => x.group === group)) {
          let p = projects.find((x) => x.code === w.project.code);
          if (!p) projects.push((p = { ...w.project, works: [] }));
          p.works.push(w);
        }
        return { group, projects };
      });
      return c.json({ groups });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  /* Nodes */

  web.get("/nodes/:ref", (c) => tool(c, "get_node", { id: ref(c.req.param("ref")) }));
  web.post("/nodes", async (c) => tool(c, "create_node", await body(c)));
  web.post("/nodes/merge", async (c) => tool(c, "merge_nodes", await body(c)));
  web.patch("/nodes/:ref", async (c) => tool(c, "update_node", { ...(await body(c)), id: ref(c.req.param("ref")) }));
  web.post("/nodes/:ref/move", async (c) =>
    tool(c, "move_node", { id: ref(c.req.param("ref")), new_parent_id: (await body(c)).new_parent_id }),
  );
  // Tags editor (FEA-031). Not an MCP tool on purpose: MCP clients set tags in detail_yaml, and the
  // tool definitions stay unchanged so claude.ai keeps its approvals.
  web.put("/nodes/:ref/tags", async (c) => {
    const tags = (await body(c)).tags;
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) {
      return c.json({ error: "Validation failed", errors: [{ field: "tags", reason: "a list of strings" }] }, 400);
    }
    try {
      return c.json(await setNodeTags(c.env.PA_DB, c.get("userId"), ref(c.req.param("ref")), tags));
    } catch (err) {
      return errorResponse(c, err);
    }
  });
  web.delete("/nodes/:ref", (c) => tool(c, "delete_node", { id: ref(c.req.param("ref")) }));
  web.post("/nodes/:ref/restore", (c) => tool(c, "restore_node", { id: ref(c.req.param("ref")) }));

  /* Actions */

  web.get("/actions", (c) =>
    tool(c, "list_actions", {
      project_id: c.req.query("project") || undefined,
      include_done: flag(c.req.query("include_done")),
    }),
  );
  web.get("/actions/:ref", async (c) => {
    // get_node reads actions by ACT code only (a bare number means a node id).
    const r = parseRef(c.req.param("ref"));
    let code = c.req.param("ref");
    if (r?.by === "id") {
      const row = await c.env.PA_DB.prepare("SELECT code FROM actions WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(c.get("userId"), r.id)
        .first<{ code: string }>();
      if (!row) return c.json({ error: `Not found: action ${r.id}` }, 404);
      code = row.code;
    } else if (!/^ACT-/i.test(code)) {
      return c.json({ error: `Not found: ${code}` }, 404);
    }
    return tool(c, "get_node", { id: code });
  });
  web.post("/actions", async (c) => tool(c, "create_action", await body(c)));
  web.patch("/actions/:ref", async (c) => tool(c, "update_action", { ...(await body(c)), id: ref(c.req.param("ref")) }));
  web.delete("/actions/:ref", (c) => tool(c, "delete_action", { id: ref(c.req.param("ref")) }));
  web.post("/actions/:ref/restore", (c) => tool(c, "restore_action", { id: ref(c.req.param("ref")) }));

  /* Contacts */

  web.get("/contacts", (c) => tool(c, "get_contacts", { query: c.req.query("q"), group: c.req.query("group") }));
  web.post("/contacts", async (c) => tool(c, "upsert_contact", await body(c)));
  web.delete("/contacts/:id", (c) => tool(c, "delete_contact", { id: Number(c.req.param("id")) }));

  /* Outbox */

  web.get("/drafts", async (c) => {
    const status = c.req.query("status") === "sent" ? "sent" : "ready";
    return c.json(await listDrafts(c.env.PA_DB, c.get("userId"), status, { fullBody: true }));
  });
  web.get("/drafts/:file", async (c) => {
    const file = c.req.param("file");
    const eml = file.endsWith(".eml");
    const id = Number(eml ? file.slice(0, -4) : file);
    if (!Number.isInteger(id)) return c.json({ error: `Not found: draft ${file}` }, 404);
    const draft = await getDraft(c.env.PA_DB, c.get("userId"), id);
    if (!draft) return c.json({ error: `Not found: draft ${id}` }, 404);
    if (!eml) return c.json(draft);
    const name = (draft.subject || "draft").replace(/[^\w .,()-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "draft";
    return new Response(buildEml(draft), {
      headers: {
        "Content-Type": "message/rfc822",
        "Content-Disposition": `attachment; filename="${name}.eml"; filename*=UTF-8''${encodeURIComponent(name)}.eml`,
        "Cache-Control": "no-store",
      },
    });
  });
  web.post("/drafts/:id/sent", (c) => tool(c, "mark_draft_sent", { id: Number(c.req.param("id")) }));
  web.delete("/drafts/:id", (c) => tool(c, "delete_draft", { id: Number(c.req.param("id")) }));
  web.post("/drafts/:id/restore", (c) => tool(c, "restore_draft", { id: Number(c.req.param("id")) }));

  /* Plans (filled by plan-writer in phase 5) */

  web.get("/plans/:code", async (c) => {
    const code = c.req.param("code").toUpperCase();
    const row = await c.env.PA_DB.prepare(
      `SELECT n.code, n.title, p.md, p.html, p.updated_at
       FROM nodes n LEFT JOIN plan_docs p ON p.node_id = n.id AND p.user_id = n.user_id AND p.deleted_at IS NULL
       WHERE n.user_id = ? AND n.code = ? AND n.type = 'requirement' AND n.deleted_at IS NULL`,
    )
      .bind(c.get("userId"), code)
      .first<{ code: string; title: string; md: string | null; html: string | null; updated_at: string | null }>();
    if (!row) return c.json({ error: `Not found: ${code}` }, 404);
    return c.json({
      requirement: { code: row.code, title: row.title },
      plan: row.html !== null ? { md: row.md, html: row.html, updated_at: row.updated_at } : null,
    });
  });

  /* Settings */

  web.get("/settings", async (c) => {
    const row = await c.env.PA_DB.prepare("SELECT writing_style FROM settings WHERE user_id = ?")
      .bind(c.get("userId"))
      .first<{ writing_style: string }>();
    return c.json({ writing_style: row?.writing_style ?? "" });
  });
  web.put("/settings", async (c) => {
    const { writing_style } = await body(c);
    if (typeof writing_style !== "string" || writing_style.length > 2000) {
      return c.json(
        { error: "Validation failed", errors: [{ field: "writing_style", reason: "text, max 2,000 characters" }] },
        400,
      );
    }
    await c.env.PA_DB.prepare(
      `INSERT INTO settings (user_id, writing_style) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET writing_style = excluded.writing_style`,
    )
      .bind(c.get("userId"), writing_style.trim())
      .run();
    return c.json({ writing_style: writing_style.trim() });
  });

  web.get("/agents", async (c) => {
    const res = await c.env.PA_DB.prepare(
      `SELECT a.id, a.name, a.target, a.description, a.enabled, a.last_seen, a.last_error,
              a.token_hash IS NOT NULL AS has_token, a.definition_yaml, m.points_yaml,
              (SELECT count(*) FROM skill_proposals p WHERE p.agent_id = a.id AND p.status = 'proposed') AS proposals_waiting
       FROM agents a LEFT JOIN agent_memory m ON m.agent_id = a.id
       WHERE a.user_id = ? ORDER BY a.name`,
    )
      .bind(c.get("userId"))
      .all<{
        last_seen: string | null;
        enabled: number;
        has_token: number;
        definition_yaml: string | null;
        points_yaml: string | null;
      }>();
    const now = Date.now();
    return c.json({
      agents: res.results.map(({ definition_yaml, points_yaml, ...a }) => {
        const def = parseAgentDefinition(definition_yaml);
        return {
          ...a,
          enabled: Boolean(a.enabled),
          has_token: Boolean(a.has_token),
          online: a.last_seen ? now - Date.parse(`${a.last_seen.replace(" ", "T")}Z`) < ONLINE_WINDOW_MS : false,
          has_definition: def.ok,
          definition: def.ok ? def.data : null,
          has_memory: points_yaml !== null,
          memory_points: memoryPoints(points_yaml).length,
        };
      }),
    });
  });
  // One agent with its definition (the seven template fields) and its domain memory.
  web.get("/agents/:id", async (c) => {
    const row = await c.env.PA_DB.prepare(
      `SELECT a.id, a.name, a.target, a.description, a.enabled, a.definition_yaml, m.points_yaml
       FROM agents a LEFT JOIN agent_memory m ON m.agent_id = a.id
       WHERE a.user_id = ? AND a.id = ?`,
    )
      .bind(c.get("userId"), Number(c.req.param("id")))
      .first<{ enabled: number; definition_yaml: string | null; points_yaml: string | null }>();
    if (!row) return c.json({ error: "Not found: agent" }, 404);
    const { definition_yaml, points_yaml, ...a } = row;
    const def = parseAgentDefinition(definition_yaml);
    return c.json({
      agent: {
        ...a,
        enabled: Boolean(a.enabled),
        definition: def.ok ? def.data : null,
        memory: points_yaml === null ? null : { points: memoryPoints(points_yaml) },
      },
    });
  });
  // Registering an agent issues its token; the plaintext is returned once only.
  web.post("/agents", async (c) => {
    const db = c.env.PA_DB;
    const { name, target, description, definition_yaml } = await body(c);
    const errors = [];
    if (typeof name !== "string" || !AGENT_NAME_RE.test(name.trim())) {
      errors.push({ field: "name", reason: "lowercase letters, digits and dashes, e.g. pa-inbox" });
    }
    if (target !== undefined && typeof target !== "string") errors.push({ field: "target", reason: "must be text" });
    if (description !== undefined && typeof description !== "string") {
      errors.push({ field: "description", reason: "must be text" });
    }
    // Every agent is defined by the seven template fields (FEA-057).
    const def = parseAgentDefinition(definition_yaml);
    if (!def.ok) errors.push(...def.errors);
    if (errors.length) return c.json({ error: "Validation failed", errors }, 400);
    const userId = c.get("userId");
    const agentName = (name as string).trim();
    const [inserted] = await db.batch([
      db
        .prepare(
          `INSERT INTO agents (user_id, name, target, description, definition_yaml, created_at)
           VALUES (?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT (user_id, name) DO NOTHING RETURNING id`,
        )
        .bind(userId, agentName, ((target as string) ?? "").trim(), ((description as string) ?? "").trim(), definition_yaml as string),
      createAgentMemory(db, userId, agentName),
    ]);
    const row = (inserted.results as { id: number }[])[0];
    if (!row) return c.json({ error: `An agent named ${name} already exists` }, 409);
    const token = await issueToken(db, c.get("userId"), row.id);
    return c.json({ id: row.id, token });
  });
  web.patch("/agents/:id", async (c) => {
    const { enabled, target, description, definition_yaml } = await body(c);
    const sets: string[] = [];
    const binds: (string | number)[] = [];
    if (definition_yaml !== undefined) {
      const def = parseAgentDefinition(definition_yaml);
      if (!def.ok) return c.json({ error: "Validation failed", errors: def.errors }, 400);
      const current = await c.env.PA_DB.prepare("SELECT definition_yaml FROM agents WHERE user_id = ? AND id = ?")
        .bind(c.get("userId"), Number(c.req.param("id")))
        .first<{ definition_yaml: string | null }>();
      if (!current) return c.json({ error: "Not found: agent" }, 404);
      const old = parseAgentDefinition(current.definition_yaml);
      if (!sameSkills(old.ok ? old.data.approved_skills : [], def.data.approved_skills)) {
        return c.json(
          {
            error: "Validation failed",
            errors: [{ field: "approved_skills", reason: "skills change only through approval: Settings → Agents → Skills" }],
          },
          400,
        );
      }
      sets.push("definition_yaml = ?");
      binds.push(definition_yaml as string);
    }
    if (typeof enabled === "boolean") {
      sets.push("enabled = ?");
      binds.push(enabled ? 1 : 0);
    }
    if (typeof target === "string") {
      sets.push("target = ?");
      binds.push(target.trim());
    }
    if (typeof description === "string") {
      sets.push("description = ?");
      binds.push(description.trim());
    }
    if (!sets.length) return c.json({ error: "Nothing to update — pass enabled, target, description or definition_yaml" }, 400);
    const row = await c.env.PA_DB.prepare(
      `UPDATE agents SET ${sets.join(", ")} WHERE user_id = ? AND id = ? RETURNING id, name, target, description, enabled`,
    )
      .bind(...binds, c.get("userId"), Number(c.req.param("id")))
      .first<{ name: string; enabled: number }>();
    if (!row) return c.json({ error: "Not found: agent" }, 404);
    if (definition_yaml !== undefined) await createAgentMemory(c.env.PA_DB, c.get("userId"), row.name).run();
    return c.json({ agent: { ...row, enabled: Boolean(row.enabled) } });
  });
  web.post("/agents/:id/token", async (c) => {
    const token = await issueToken(c.env.PA_DB, c.get("userId"), Number(c.req.param("id")));
    return token ? c.json({ token }) : c.json({ error: "Not found: agent" }, 404);
  });
  web.delete("/agents/:id/token", async (c) => {
    const ok = await revokeToken(c.env.PA_DB, c.get("userId"), Number(c.req.param("id")));
    return ok ? c.json({ revoked: true }) : c.json({ error: "Not found: agent" }, 404);
  });

  /* Install keys: who may download the skills pack (/setup/claude-setup.tgz). */

  web.get("/install-keys", async (c) => c.json({ keys: await listInstallKeys(c.env.PA_DB, c.get("userId")) }));
  web.post("/install-keys", async (c) => {
    const { name } = await body(c);
    if (typeof name !== "string" || !name.trim() || name.trim().length > 60) {
      return c.json({ error: "Validation failed", errors: [{ field: "name", reason: "1-60 characters, e.g. work laptop" }] }, 400);
    }
    return c.json(await issueInstallKey(c.env.PA_DB, c.get("userId"), name.trim()));
  });
  web.delete("/install-keys/:id", async (c) => {
    const ok = await revokeInstallKey(c.env.PA_DB, c.get("userId"), Number(c.req.param("id")));
    return ok ? c.json({ revoked: true }) : c.json({ error: "Not found: install key" }, 404);
  });

  /* Skill approval (FEA-058): only the signed-in owner decides; agents only propose. */

  const skillRoute = (fn: (c: PaContext, db: D1Database, userId: string, agentId: number) => Promise<unknown>) =>
    async (c: PaContext) => {
      try {
        return c.json(await fn(c, c.env.PA_DB, c.get("userId"), Number(c.req.param("id"))));
      } catch (err) {
        if (err instanceof SkillError) {
          return c.json({ error: err.message, ...(err.errors.length ? { errors: err.errors } : {}) }, err.status);
        }
        throw err;
      }
    };
  web.get("/agents/:id/skills", skillRoute((_c, db, userId, id) => listSkills(db, userId, { id })));
  web.post(
    "/agents/:id/skills/proposals/:pid/approve",
    skillRoute((c, db, userId, id) => approveProposal(db, userId, id, Number(c.req.param("pid")))),
  );
  web.post(
    "/agents/:id/skills/proposals/:pid/reject",
    skillRoute((c, db, userId, id) => rejectProposal(db, userId, id, Number(c.req.param("pid")))),
  );
  web.delete(
    "/agents/:id/skills/rejections/:name",
    skillRoute((c, db, userId, id) => allowResubmit(db, userId, id, c.req.param("name"))),
  );
  web.delete("/agents/:id/skills/:name", skillRoute((c, db, userId, id) => removeSkill(db, userId, id, c.req.param("name"))));

  /* Customer sheets (FEA-060): Steven reviews, edits and sends; agents only fill them. */

  const sheetRoute = (fn: (c: PaContext, db: D1Database, userId: string, id: number) => Promise<unknown>) =>
    async (c: PaContext) => {
      try {
        return c.json(await fn(c, c.env.PA_DB, c.get("userId"), Number(c.req.param("id"))));
      } catch (err) {
        return errorResponse(c, err);
      }
    };
  web.get("/sheets", async (c) => c.json(await listSheets(c.env.PA_DB, c.get("userId"))));
  web.get("/sheets/:id", sheetRoute((_c, db, userId, id) => getSheet(db, userId, id)));
  web.put("/sheets/:id", sheetRoute(async (c, db, userId, id) => editSheet(db, userId, id, await body(c))));
  web.delete("/sheets/:id", sheetRoute((_c, db, userId, id) => deleteSheet(db, userId, id)));
  // Steven's own click: the questionnaire becomes an Outbox draft he sends himself.
  web.post(
    "/sheets/:id/draft",
    sheetRoute(async (c, db, userId, id) => {
      const { to, cc } = await body(c);
      const s = await getSheet(db, userId, id);
      if (!s.questionnaire_text) throw new WriteError("Validation failed: no open questions", [{ field: "questionnaire", reason: "the sheet has no open questions" }]);
      return saveDraft(db, userId, {
        to: typeof to === "string" ? to : "",
        cc: typeof cc === "string" ? cc : undefined,
        subject: `A few questions about your site - ${s.customer}`,
        body:
          "Hi,\n\nTo prepare a solar and battery proposal that fits your site, could you help us with the questions below?\n\n" +
          s.questionnaire_text +
          "\n\nThank you,\nSteven",
      });
    }),
  );

  /* Pre-sale guides (FEA-061): drafted by the Solar Domain Expert; Steven reads, downloads and deletes. No send route. */

  web.get("/guides", async (c) => c.json(await listGuides(c.env.PA_DB, c.get("userId"))));
  web.get("/guides/:id", sheetRoute((_c, db, userId, id) => getGuide(db, userId, id)));
  web.delete("/guides/:id", sheetRoute((_c, db, userId, id) => deleteGuide(db, userId, id)));
  web.get("/sheets/:id/guide", sheetRoute((_c, db, userId, id) => getGuideForSheet(db, userId, id)));

  /* Co-review flags (FEA-061): only Steven dismisses; agents have no route or tool for it. */

  web.get("/flags", async (c) => {
    const status = c.req.query("status");
    return c.json(await listFlags(c.env.PA_DB, c.get("userId"), status === "dismissed" || status === "all" ? status : "open"));
  });
  web.post("/flags/:id/dismiss", sheetRoute((_c, db, userId, id) => dismissFlag(db, userId, id)));

  /* Users (admin) */

  web.get("/users", adminOnly, async (c) => {
    const res = await c.env.PA_DB.prepare(
      "SELECT id, email, name, role, created_at, onboarded_at FROM users ORDER BY role, name, id",
    ).all();
    return c.json({ users: res.results });
  });
  web.post("/users", adminOnly, async (c) => {
    const db = c.env.PA_DB;
    const { email, name, role } = await body(c);
    const errors = [];
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      errors.push({ field: "email", reason: "not a valid email address" });
    }
    if (role !== undefined && role !== "admin" && role !== "user") errors.push({ field: "role", reason: "admin or user" });
    if (errors.length) return c.json({ error: "Validation failed", errors }, 400);
    const addr = (email as string).trim();
    const exists = await db.prepare("SELECT id FROM users WHERE lower(email) = lower(?)").bind(addr).first();
    if (exists) return c.json({ error: `${addr} is already registered` }, 409);
    const base = slug(addr);
    const taken = new Set(
      (
        await db.prepare("SELECT id FROM users WHERE id = ? OR id LIKE ?").bind(base, `${base}-%`).all<{ id: string }>()
      ).results.map((r) => r.id),
    );
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    await db.batch([
      db
        .prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)")
        .bind(id, addr, typeof name === "string" ? name.trim() : "", role ?? "user"),
      db.prepare("INSERT OR IGNORE INTO settings (user_id, writing_style) VALUES (?, '')").bind(id),
    ]);
    return c.json({ user: await db.prepare("SELECT id, email, name, role FROM users WHERE id = ?").bind(id).first() });
  });
  web.patch("/users/:id", adminOnly, async (c) => {
    const id = c.req.param("id");
    const { role } = await body(c);
    if (role !== "admin" && role !== "user") {
      return c.json({ error: "Validation failed", errors: [{ field: "role", reason: "admin or user" }] }, 400);
    }
    if (id === c.get("actorId")) return c.json({ error: "You can't change your own role" }, 400);
    const row = await c.env.PA_DB.prepare("UPDATE users SET role = ? WHERE id = ? RETURNING id, email, name, role")
      .bind(role, id)
      .first();
    return row ? c.json({ user: row }) : c.json({ error: `Not found: user ${id}` }, 404);
  });

  registerChatRoutes(web);

  return web;
}
