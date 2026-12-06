// Guards the MCP tool definitions. claude.ai treats a changed definition
// (description, input schema or annotations) as a new tool and asks for
// approval again (commit 435fb9f), so they must not change by accident.
// If a change is intended, update TOOL_DEFS_HASH in the same commit.

import { beforeAll, expect, it } from "vitest";
import { client, tokenFor } from "./helpers";

const TOOL_DEFS_HASH = "9a0a8029ce4995a8e46fecb1fc9b551415d58bd43455afd45d6bb522b30096dc";
// Tools added later are hashed on their own, so the original set above stays
// provably byte-identical (claude.ai keeps those approvals).
const ADDED_TOOL_HASHES: Record<string, string> = {
  list_pipeline_works: "e94708b77d56b70a293ab7c48dd1fc66937bcf5f31a1fb98af0efee5dfc03ad9", // FEA-065
};

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let steven: ReturnType<typeof client>;
beforeAll(async () => {
  steven = client(await tokenFor("steven"));
});

it("keeps every MCP tool definition byte-identical", async () => {
  const res = await steven.request("tools/list");
  const { tools } = ((await res.json()) as { result: { tools: { name: string }[] } }).result;
  const original = tools.filter((t) => !(t.name in ADDED_TOOL_HASHES));
  const text = JSON.stringify([...original].sort((a, b) => a.name.localeCompare(b.name)));
  expect(await sha256(text)).toBe(TOOL_DEFS_HASH);
  for (const [name, hash] of Object.entries(ADDED_TOOL_HASHES)) {
    const tool = tools.find((t) => t.name === name);
    expect(tool, name).toBeDefined();
    expect(await sha256(JSON.stringify(tool)), name).toBe(hash);
  }
});
