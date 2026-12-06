// Guards the MCP tool definitions. claude.ai treats a changed definition
// (description, input schema or annotations) as a new tool and asks for
// approval again (commit 435fb9f), so they must not change by accident.
// If a change is intended, update TOOL_DEFS_HASH in the same commit.

import { beforeAll, expect, it } from "vitest";
import { client, tokenFor } from "./helpers";

const TOOL_DEFS_HASH = "9a0a8029ce4995a8e46fecb1fc9b551415d58bd43455afd45d6bb522b30096dc";

let steven: ReturnType<typeof client>;
beforeAll(async () => {
  steven = client(await tokenFor("steven"));
});

it("keeps every MCP tool definition byte-identical", async () => {
  const res = await steven.request("tools/list");
  const { tools } = ((await res.json()) as { result: { tools: { name: string }[] } }).result;
  const text = JSON.stringify([...tools].sort((a, b) => a.name.localeCompare(b.name)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  expect(hash).toBe(TOOL_DEFS_HASH);
});
