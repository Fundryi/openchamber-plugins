import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createCallRegistry } from "../../src/plugin/fork/calls.js";
import { linkHandler } from "../../src/plugin/fork/index.js";
import { createLink } from "../../src/plugin/fork/link.js";

const bridge = fileURLToPath(new URL("../../src/bridge/main.ts", import.meta.url));

type RpcReply = { result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } };

function createRpc(child: { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream }) {
  const replies = new Map<number, (message: RpcReply) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
  });
  let next = 0;
  return (method: string, params: unknown) => new Promise<RpcReply>((resolve) => {
    replies.set(++next, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params })}\n`);
  });
}

test("the bridge posts with the CLI's call id, reports its text, hides tools and asks before secret.run", async () => {
  const posted: { callID: string; tool: string; input: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      posted.push(body);
      response.end(JSON.stringify({ schemaVersion: 1, ok: true, action: body.input.action, data: { n: posted.length } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const asked: { action: string; resources: readonly string[]; save?: readonly string[]; agent?: string }[] = [];
  let answer: "allow" | "correct" = "allow";
  const calls = createCallRegistry();
  const link = createLink(linkHandler(calls, {
    assert: async (input) => {
      asked.push(input);
      if (answer === "correct") throw { _tag: "Tool.Error", error: { _tag: "Permission.CorrectedError", feedback: "use the other key" } };
    },
  }, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/t`, token: "t" }));
  calls.turn("ses_1", "build");
  calls.noteTools("ses_1", { openchamber_render: {}, openchamber_notify: {}, openchamber_secret: {}, openchamber_report: {}, read: {} });
  const env = await link.env();
  const child = spawn(process.execPath, [bridge], {
    env: { ...process.env, ...env, OPENCHAMBER_SESSION_ID: "ses_1" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const rpc = createRpc(child);
  try {
    expect(((await rpc("tools/list", {})).result?.tools ?? []).map((tool) => tool.name)).toEqual(["openchamber_report", "openchamber_notify", "openchamber_secret"]);
    calls.noteTools("ses_1", { read: {} });
    expect((await rpc("tools/list", {})).result?.tools).toEqual([]);
    expect((await rpc("tools/call", { name: "openchamber_notify", arguments: {} })).result?.isError).toBe(true);
    expect(posted).toHaveLength(0);
    calls.noteTools("ses_1", { openchamber_notify: {}, openchamber_secret: {} });

    const args = { action: "notify.send", parameters: { title: "Pick" } };
    setTimeout(() => calls.add("ses_1", "agy-7", "openchamber_notify", args), 50);
    const shown = await rpc("tools/call", { name: "openchamber_notify", arguments: args });
    expect(posted[0]?.callID).toBe("agy-7");
    expect(calls.result("ses_1", "agy-7")).toEqual({ text: shown.result?.content?.[0]?.text ?? "", ok: true });

    const request = { action: "secret.request", parameters: { label: "Token" } };
    const unattached = await rpc("tools/call", { name: "openchamber_secret", arguments: request });
    expect(unattached.result?.content?.[0]?.text).toContain("Could not attach the card");
    expect(posted).toHaveLength(1);

    const run = { action: "secret.run", parameters: { program: "gh", args: ["auth", "status"], inputs: [{ env: "GH_TOKEN", label: "Token" }] } };
    calls.add("ses_1", "agy-8", "openchamber_secret", run);
    expect((await rpc("tools/call", { name: "openchamber_secret", arguments: run })).result?.isError).toBe(false);
    expect(asked[0]).toEqual({ sessionID: "ses_1", agent: "build", action: "shell", resources: ["gh auth status"], save: ["gh *"] } as never);
    expect(posted).toHaveLength(2);
    expect(posted[1]?.callID).toBe("agy-8");

    answer = "correct";
    calls.add("ses_1", "agy-9", "openchamber_secret", run);
    const refused = await rpc("tools/call", { name: "openchamber_secret", arguments: run });
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content?.[0]?.text).toContain("use the other key");
    expect(posted).toHaveLength(2);
  } finally {
    child.kill();
    await link.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20_000);

test("the link forwards only visible tools, never pages, and card actions only after /begin", async () => {
  const calls = createCallRegistry();
  calls.noteTools("ses_1", { openchamber_notify: {}, openchamber_secret: {}, openchamber_render: {} });
  const handler = linkHandler(calls, { assert: async () => {} });
  const call = (tool: string, input: Record<string, unknown>) => handler("/call", { sessionID: "ses_1", tool, callID: "c1", input }, new AbortController().signal);
  expect(await call("openchamber_report", { action: "report.send" })).toHaveProperty("error");
  expect(await call("openchamber_render", { action: "render.page" })).toHaveProperty("error");
  expect(await call("openchamber_secret", { action: "secret.run", program: "gh", args: [] })).toHaveProperty("error");
  expect(await call("openchamber_notify", { action: "notify.send" })).toEqual({});
});

test("without an answer from the link the bridge lists the default tools and runs none", async () => {
  const child = spawn(process.execPath, [bridge], {
    env: { ...process.env, OPENCHAMBER_ANTIGRAVITY_LINK_URL: "http://127.0.0.1:9", OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN: "x", OPENCHAMBER_SESSION_ID: "ses_1" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const rpc = createRpc(child);
  try {
    const listed = ((await rpc("tools/list", {})).result?.tools ?? []).map((tool) => tool.name);
    expect(listed).toContain("openchamber_usage");
    expect(listed).not.toContain("openchamber_report");
    const call = await rpc("tools/call", { name: "openchamber_usage", arguments: { action: "usage.read" } });
    expect(call.result?.isError).toBe(true);
    expect(call.result?.content?.[0]?.text).toContain("tool list is unavailable");
  } finally {
    child.kill();
  }
}, 20_000);
