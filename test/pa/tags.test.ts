// FEA-031 tags: tags live in detail_yaml, nodes.tags mirrors them, get_node
// shows effective tags with inheritance, search filters with `tag:<name>`,
// and the website saves through PUT /nodes/:ref/tags. Covers the checks of
// the design doc's Phase 1 tab.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { effectiveTags, splitTagQuery, tagInfo } from "../../src/worker/pa/tags";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, client, tokenFor } from "./helpers";

const USER = "tagger";

interface NodeOut {
  code: string;
  detail_yaml: string;
  content_hash: string | null;
  tags: string[];
  effective_tags: string[];
  runs_on: string;
  risk: string;
}
interface SearchOut {
  total: number;
  projects: { code: string }[];
  requirements: { code: string }[];
  features: { code: string; tags: string[]; effective_tags: string[] }[];
  actions: unknown[];
}

let mcp: ReturnType<typeof client>;

async function create(type: string, title: string, parent: string | null, yaml = "") {
  const res = await mcp.json<{ node: NodeOut }>("create_node", {
    type,
    title,
    ...(parent ? { parent_id: parent } : {}),
    ...(yaml ? { detail_yaml: yaml } : {}),
  });
  return res.node;
}

const getNode = (code: string) => mcp.json<NodeOut>("get_node", { id: code });

beforeAll(async () => {
  await addUser(USER, "tagger@example.com");
  mcp = client(await tokenFor(USER));
});

describe("tag rules", () => {
  it("unions free tags and lets the most specific level win a reserved pair", () => {
    expect(effectiveTags([["risk:high", "bug"], [], ["work", "risk:low", "pa"]])).toEqual([
      "bug",
      "pa",
      "risk:high",
      "work",
    ]);
  });

  it("runs nowhere without work/personal and defaults to risk:high", () => {
    const info = tagInfo("[]", '["bug"]', null);
    expect(info.runs_on).toBe("nowhere");
    expect(info.risk).toBe("risk:high");
  });

  it("splits tag: tokens out of a search string", () => {
    expect(splitTagQuery("battery tag:bug  tag:risk:low")).toEqual({ text: "battery", tags: ["bug", "risk:low"] });
  });
});

describe("tags through MCP", () => {
  let prj: NodeOut;
  let req: NodeOut;
  let fea: NodeOut;
  let bare: NodeOut;
  let bareFea: NodeOut;

  beforeAll(async () => {
    prj = await create("project", "Work POC", null, "tags: [work, risk:low]\n");
    req = await create("requirement", "Loader", prj.code, "description: Load files\n");
    fea = await create("feature", "Prod switch", req.code, "description: Flip prod\ntags: [risk:high]\n");
    bare = await create("project", "Untagged", null);
    const bareReq = await create("requirement", "Something", bare.code);
    bareFea = await create("feature", "A thing", bareReq.code);
  });

  it("feature under a work + risk:low project, tagged risk:high → work, risk:high", async () => {
    const node = await getNode(fea.code);
    expect(node.tags).toEqual(["risk:high"]);
    expect(node.effective_tags).toEqual(["risk:high", "work"]);
    expect(node.runs_on).toBe("work");
    expect(node.risk).toBe("risk:high");
    // the requirement in between inherits the project's tags unchanged
    const r = await getNode(req.code);
    expect(r.effective_tags).toEqual(["risk:low", "work"]);
  });

  it("project with no work/personal tag → runs nowhere; no risk tag anywhere → risk:high", async () => {
    for (const code of [bare.code, bareFea.code]) {
      const node = await getNode(code);
      expect(node.runs_on).toBe("nowhere");
      expect(node.risk).toBe("risk:high");
    }
  });

  it("adds bug to a feature and finds it with search tag:bug (alone and with text)", async () => {
    await mcp.json("update_node", { id: bareFea.code, detail_yaml: "tags:\n  - bug\n" });
    const onlyTag = await mcp.json<SearchOut>("search", { text: "tag:bug" });
    expect(onlyTag.features.map((f) => f.code)).toEqual([bareFea.code]);
    expect(onlyTag.features[0].tags).toEqual(["bug"]);
    expect(onlyTag.actions).toEqual([]);
    const withText = await mcp.json<SearchOut>("search", { text: "thing tag:bug" });
    expect(withText.features.map((f) => f.code)).toEqual([bareFea.code]);
    const miss = await mcp.json<SearchOut>("search", { text: "thing tag:work" });
    expect(miss.total).toBe(0);
  });

  it("filters on effective tags, so inherited tags match", async () => {
    const res = await mcp.json<SearchOut>("search", { text: "tag:work tag:risk:high" });
    expect(res.features.map((f) => f.code)).toEqual([fea.code]);
    expect(res.projects).toEqual([]);
  });

  it("rejects both tags of a reserved pair on one item, and a malformed tag", async () => {
    const pair = await mcp.error("update_node", { id: prj.code, detail_yaml: "tags: [work, personal]\n" });
    expect(pair.errors).toEqual([expect.objectContaining({ field: "detail_yaml.tags" })]);
    const bad = await mcp.error("update_node", { id: prj.code, detail_yaml: "tags: [Bad Tag]\n" });
    expect(bad.errors?.[0].field).toMatch(/^detail_yaml\.tags/);
    expect((await getNode(prj.code)).tags).toEqual(["work", "risk:low"]);
  });

  it("keeps the content hash when only tags change", async () => {
    const before = (await getNode(fea.code)).content_hash;
    await mcp.json("update_node", { id: fea.code, detail_yaml: "description: Flip prod\ntags: [risk:high, bug]\n" });
    expect((await getNode(fea.code)).content_hash).toBe(before);
    await mcp.json("update_node", { id: fea.code, detail_yaml: "description: Flip prod now\ntags: [risk:high, bug]\n" });
    expect((await getNode(fea.code)).content_hash).not.toBe(before);
  });
});

describe("tags on the website", () => {
  let cookie: string;
  const web = (method: string, path: string, body?: unknown) =>
    exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: { Cookie: cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  beforeAll(async () => {
    cookie = `${SESSION_COOKIE}=${await createSession(env, USER)}`;
  });

  it("saves tags into detail_yaml without losing the other fields, and the tree shows them", async () => {
    const prj = await create("project", "Web tags", null, "repo: https://example.com/repo\n");
    let res = await web("PUT", `/nodes/${prj.code}/tags`, { tags: ["Personal", "risk:low", "personal"] });
    expect(res.status).toBe(200);
    const node = await getNode(prj.code);
    expect(node.tags).toEqual(["personal", "risk:low"]);
    expect(node.detail_yaml).toContain("repo: https://example.com/repo");

    const tree = (await (await web("GET", "/tree")).json()) as {
      projects: { code: string; tags: string[]; effective_tags: string[] }[];
    };
    const row = tree.projects.find((p) => p.code === prj.code)!;
    expect(row.tags).toEqual(["personal", "risk:low"]);
    expect(row.effective_tags).toEqual(["personal", "risk:low"]);

    res = await web("PUT", `/nodes/${prj.code}/tags`, { tags: ["work", "personal"] });
    expect(res.status).toBe(400);
    res = await web("PUT", `/nodes/${prj.code}/tags`, { tags: [] });
    expect(res.status).toBe(200);
    const cleared = await getNode(prj.code);
    expect(cleared.tags).toEqual([]);
    expect(cleared.detail_yaml).not.toContain("tags");
  });
});
