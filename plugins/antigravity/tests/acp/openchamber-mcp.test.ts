import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startAgent } from "../../src/plugin/acp/client.js";
import { openchamberServers } from "../../src/plugin/acp/openchamber-mcp.js";
import { createCallRegistry } from "../../src/plugin/fork/calls.js";
import { linkHandler } from "../../src/plugin/fork/index.js";
import { createLink } from "../../src/plugin/fork/link.js";

const binary = fileURLToPath(new URL("../fixtures/fake-agent.ts", import.meta.url));
const bridge = fileURLToPath(new URL("../../src/bridge/main.ts", import.meta.url));
const toolEnv = {
  OPENCHAMBER_AGENT_TOOL_URL: "http://127.0.0.1:9/api/openchamber/agent-tool", OPENCHAMBER_AGENT_TOOL_TOKEN: "token-1",
  OPENCHAMBER_ANTIGRAVITY_LINK_URL: "http://127.0.0.1:8", OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN: "link-1",
};

test("offers the OpenChamber bridge only with the tool connection, the link and a session, and never hands over the tool token", () => {
  const electron = { execPath: "C:/apps/OpenCode.exe", versions: { node: "22", electron: "38" }, bridgePath: "/dist/plugin/openchamber-bridge.js" };
  expect(openchamberServers({}, "ses_1", electron)).toEqual([]);
  expect(openchamberServers({ OPENCHAMBER_AGENT_TOOL_URL: toolEnv.OPENCHAMBER_AGENT_TOOL_URL }, "ses_1", electron)).toEqual([]);
  expect(openchamberServers({ ...toolEnv, OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN: undefined }, "ses_1", electron)).toEqual([]);
  expect(openchamberServers(toolEnv, undefined, electron)).toEqual([]);
  expect(openchamberServers(toolEnv, "ses_1", electron)).toEqual([{
    name: "openchamber", command: "C:/apps/OpenCode.exe", args: ["/dist/plugin/openchamber-bridge.js"],
    env: [
      { name: "OPENCHAMBER_SESSION_ID", value: "ses_1" },
      { name: "OPENCHAMBER_ANTIGRAVITY_LINK_URL", value: "http://127.0.0.1:8" },
      { name: "OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN", value: "link-1" },
      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
    ],
  }]);
  expect(openchamberServers(toolEnv, "ses_1", { ...electron, versions: { node: "22", bun: "1.4" } })[0]?.command).toBe("node");
  expect(openchamberServers(toolEnv, "ses_1", { ...electron, versions: { node: "22" } })[0]?.command).toBe("C:/apps/OpenCode.exe");
});

test.skipIf(process.platform === "win32")("new and resumed sessions carry the bridge when the tool connection exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  const log = join(dir, "log");
  const withTools = await startAgent({ binary, cwd: dir, env: { ...process.env, ...toolEnv, FAKE_AGY_LOG: log }, clientVersion: "test", permission: async () => ({ outcome: { outcome: "cancelled" } }) });
  try {
    const session = await withTools.newSession(dir, undefined, "ses_1");
    await withTools.resumeSession(session.sessionId, dir, undefined, "ses_1");
    await withTools.newSession(dir);
  } finally {
    await withTools.close();
  }
  const records = (await readFile(log, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
  const requests = records.filter((record: { method: string }) => record.method === "session/new" || record.method === "session/resume");
  try {
    expect(requests.map((record: { method: string }) => record.method)).toEqual(["session/new", "session/resume", "session/new"]);
    for (const record of requests.slice(0, 2)) {
      const [server] = record.params.mcpServers;
      expect(record.params.mcpServers).toHaveLength(1);
      expect(server.name).toBe("openchamber");
      expect(server.args[0]).toEndWith("openchamber-bridge.js");
      expect(JSON.stringify(server.env)).not.toContain("token-1");
      expect(server.env).toContainEqual({ name: "OPENCHAMBER_SESSION_ID", value: "ses_1" });
    }
    expect(requests[2].params.mcpServers).toEqual([]);
    expect(records[0].params.envNames.filter((name: string) => /^(OPENCODE_|OPENCHAMBER_)/i.test(name))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the bridge lists OpenChamber's tools and posts calls to the agent-tool endpoint", async () => {
  const received: { headers: IncomingHttpHeaders; body: { input: Record<string, unknown>; sessionID: string; callID: string; tool: string } }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push({ headers: request.headers, body });
      const ok = body.tool !== "openchamber_usage";
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(ok ? { schemaVersion: 1, ok, action: body.input.action, data: { shown: true } } : { schemaVersion: 1, ok, action: body.input.action, error: { message: "no" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/openchamber/agent-tool`;
  const handler = linkHandler(createCallRegistry(), { assert: async () => {} }, { url, token: "token-1" });
  const link = createLink((route, body, signal) => route === "/begin" ? Promise.resolve({}) : handler(route, body, signal));
  const child = spawn(process.execPath, [bridge], { env: { ...process.env, ...(await link.env()), OPENCHAMBER_SESSION_ID: "ses_1" }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, (message: { result?: { tools?: { name: string; inputSchema: unknown }[]; content?: { text: string }[]; isError?: boolean; protocolVersion?: string } }) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
  });
  let next = 0;
  const rpc = (method: string, params: unknown) => new Promise<Parameters<NonNullable<ReturnType<typeof replies.get>>>[0]>((resolve) => {
    next += 1;
    replies.set(next, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params })}\n`);
  });
  try {
    expect((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result?.protocolVersion).toBe("2025-06-18");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const listed = (await rpc("tools/list", {})).result?.tools ?? [];
    expect(listed.map((tool) => tool.name)).toContain("openchamber_notify");
    expect(listed.map((tool) => tool.name)).not.toContain("openchamber_render");
    expect(listed.find((tool) => tool.name === "openchamber_notify")?.inputSchema).toMatchObject({ type: "object" });

    const page = await rpc("tools/call", { name: "openchamber_render", arguments: { action: "render.page", parameters: { title: "Pick", ui: "root = Stack([])" } } });
    expect(page.result?.isError).toBe(true);
    expect(page.result?.content?.[0]?.text).toContain("UI block");
    const umbrella = await rpc("tools/call", { name: "openchamber", arguments: { action: "render.page", parameters: { html: "<p>x</p>" } } });
    expect(umbrella.result?.isError).toBe(true);

    const shown = await rpc("tools/call", { name: "openchamber_notify", arguments: { action: "ignored", parameters: { title: "Pick", message: "m", showWhenFocused: "true" } } });
    expect(shown.result?.isError).toBe(false);
    expect(JSON.parse(shown.result?.content?.[0]?.text ?? "")).toMatchObject({ ok: true, action: "notify.send" });
    expect(received[0]?.headers.authorization).toBe("Bearer token-1");
    expect(received[0]?.headers["content-type"]).toBe("application/json");
    expect(received[0]?.body).toMatchObject({ sessionID: "ses_1", tool: "openchamber_notify", input: { action: "notify.send", title: "Pick", message: "m", showWhenFocused: true } });
    expect(typeof received[0]?.body.callID).toBe("string");

    const failed = await rpc("tools/call", { name: "openchamber_usage", arguments: { action: "usage.read" } });
    expect(failed.result?.isError).toBe(true);

    const refused = await rpc("tools/call", { name: "openchamber_secret", arguments: { action: "run", program: "x", inputs: [] } });
    expect(refused.result?.isError).toBe(true);
    expect(received).toHaveLength(2);
  } finally {
    child.kill();
    await link.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
