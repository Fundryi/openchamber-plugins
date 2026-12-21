import { expect, test } from "bun:test";
import { createCallRegistry } from "../../src/plugin/fork/calls.js";
import { createRowsRenderer } from "../../src/plugin/fork/rows.js";
import { replaceToolRunsWithText } from "../../src/plugin/handoff.js";
import type { Message } from "../../src/plugin/host.js";

const setup = (nativePlan = true) => {
  const calls = createCallRegistry();
  return { calls, renderer: createRowsRenderer({ sessionID: "ses_1", calls, directory: "/project", nativePlan }) };
};
const render = { ServerName: "openchamber", ToolName: "openchamber_render", Arguments: { action: "render.page", parameters: { title: "Pick", awaitAnswer: true } } };

test("an OpenChamber call becomes its own row as soon as its input arrives and ends with the bridge's text", async () => {
  const { calls, renderer } = setup();
  renderer.push({ kind: "message", text: "Asking" });
  const started = renderer.push({ kind: "tool-call", call: { toolCallId: "agy-1", name: "call_mcp_tool", kind: "execute", title: "MCP Tool openchamber_render", status: "pending", rawInput: render } });
  expect(started).toEqual([
    { type: "text-end", id: "text-1" },
    { type: "tool-call", toolCallId: "agy-1", toolName: "openchamber_render", input: JSON.stringify(render.Arguments), providerExecuted: true },
  ]);
  const reply = { text: "{\"schemaVersion\":1,\"ok\":false}", ok: false };
  expect(calls.finish("ses_1", "agy-1", reply)).toBe(false);
  expect(await calls.claim("ses_1", "openchamber_render", { action: "render.page", parameters: { title: "Pick", awaitAnswer: true } }, { budgetMs: 0 })).toEqual({ id: "agy-1" });
  expect(calls.finish("ses_2", "agy-1", reply)).toBe(false);
  expect(calls.finish("ses_1", "agy-1", reply)).toBe(true);
  expect(renderer.push({ kind: "tool-call-update", call: { toolCallId: "agy-1", status: "in_progress" } })).toEqual([]);
  const done = renderer.push({ kind: "tool-call-update", call: { toolCallId: "agy-1", status: "completed", content: [{ type: "text", text: "MCP Tool openchamber_render\n{}" }] } });
  expect(done).toEqual([{ type: "tool-result", toolCallId: "agy-1", toolName: "openchamber_render", result: "{\"schemaVersion\":1,\"ok\":false}", isError: true }]);
  expect(calls.result("ses_1", "agy-1")).toBeUndefined();
});

test("an MCP call waits for its server and tool name before it becomes a row", () => {
  const { renderer } = setup();
  expect(renderer.push({ kind: "tool-call", call: { toolCallId: "m", name: "call_mcp_tool", kind: "execute", title: "MCP", status: "in_progress", rawInput: { ServerName: "openchamber_63affac7" } } })).toEqual([]);
  const started = renderer.push({ kind: "tool-call-update", call: { toolCallId: "m", rawInput: { ...render, ServerName: "openchamber_63affac7" } } });
  expect(started).toEqual([{ type: "tool-call", toolCallId: "m", toolName: "openchamber_render", input: JSON.stringify(render.Arguments), providerExecuted: true }]);
  const partial = renderer.push({ kind: "tool-call", call: { toolCallId: "p", name: "call_mcp_tool", kind: "execute", title: "MCP", status: "in_progress", rawInput: { ServerName: "other" } } });
  expect(partial).toEqual([]);
  expect(renderer.push({ kind: "tool-call-update", call: { toolCallId: "p", status: "failed" } })[0]).toMatchObject({ type: "tool-call", toolName: "antigravity_execute" });
});

test("tool visibility keeps a missing inventory apart from an empty one", () => {
  const calls = createCallRegistry();
  const catalog = ["openchamber", "openchamber_report", "openchamber_image", "openchamber_memory", "openchamber_usage", "openchamber_workflow_answer"];
  expect(calls.allowedTools("ses_1", catalog)).toEqual(["openchamber", "openchamber_image", "openchamber_memory", "openchamber_usage"]);
  calls.noteTools("ses_1", { execute: {}, openchamber_report: {} });
  expect(calls.allowedTools("ses_1", catalog)).toEqual(["openchamber", "openchamber_report", "openchamber_image", "openchamber_memory", "openchamber_usage"]);
  const codeMode = "# Code Mode\n\n## Code Mode tools (call only inside `execute`)\n\n- openchamber (1 tool, none shown)\n- openchamber_memory (1 tool, none shown) // Memory\n- openchamber_usage (1 tool, none shown)\n- rea (274 tools, none shown)";
  calls.noteTools("ses_1", { execute: { description: "Run JavaScript", input: {} }, openchamber_image: {}, openchamber_report: {} }, { system: [{ text: codeMode }], messages: [] });
  expect(calls.allowedTools("ses_1", catalog)).toEqual(["openchamber", "openchamber_report", "openchamber_image", "openchamber_memory", "openchamber_usage"]);
  const removal = [{ type: "text", text: "The following tool namespaces are no longer available and must not be used: `openchamber_memory`." }];
  calls.noteTools("ses_1", { execute: {}, openchamber_image: {} }, { system: [{ text: codeMode }], messages: [{ role: "system", content: removal }] });
  expect(calls.allowedTools("ses_1", catalog)).toEqual(["openchamber", "openchamber_image", "openchamber_usage"]);
  calls.noteTools("ses_1", { execute: {} }, { system: [{ text: "- rea (274 tools, none shown)" }], messages: [{ role: "user", content: [{ type: "text", text: "- openchamber_report (1 tool, none shown)" }] }] });
  expect(calls.allowedTools("ses_1", catalog)).toEqual([]);
  calls.noteTools("ses_1", { read: {} });
  expect(calls.allowedTools("ses_1", catalog)).toEqual([]);
  calls.noteTools("ses_1", { openchamber_report: {} });
  expect(calls.allowedTools("ses_1", catalog)).toEqual(["openchamber_report"]);
});

test("without a bridge report the row keeps the CLI's text without its MCP prefix", () => {
  const { renderer } = setup();
  renderer.push({ kind: "tool-call", call: { toolCallId: "agy-2", title: "x", rawInput: { ...render, ToolName: "openchamber_usage", Arguments: { action: "usage.read" } } } });
  expect(renderer.push({ kind: "tool-call-update", call: { toolCallId: "agy-2", status: "completed", content: [{ type: "text", text: "MCP Tool openchamber_usage\n{\"ok\":true}" }] } }))
    .toEqual([{ type: "tool-result", toolCallId: "agy-2", toolName: "openchamber_usage", result: "{\"ok\":true}", isError: false }]);
});

test("other tools show while they run and keep the name they started with", () => {
  const { renderer } = setup();
  expect(renderer.push({ kind: "tool-call", call: { toolCallId: "c", name: "read_file", kind: "read", title: "File", status: "pending", locations: [{ path: "/project/a" }] } })).toEqual([]);
  const running = renderer.push({ kind: "tool-call-update", call: { toolCallId: "c", status: "in_progress", rawInput: { Path: "/project/a" } } });
  expect(running).toEqual([{ type: "tool-call", toolCallId: "c", toolName: "antigravity_read", input: JSON.stringify({ summary: "a", tool: "read_file", arguments: { Path: "/project/a" } }), providerExecuted: true }]);
  const done = renderer.push({ kind: "tool-call-update", call: { toolCallId: "c", kind: "other", status: "completed", content: [{ type: "text", text: "contents" }] } });
  expect(done).toHaveLength(1);
  expect(done[0]).toMatchObject({ type: "tool-result", toolCallId: "c", toolName: "antigravity_read", isError: false });
  expect((done[0] as { result: string }).result).toContain("contents");
});

test("steps and plans become the session's task list and unfinished calls end as incomplete", () => {
  const { renderer } = setup();
  renderer.push({ kind: "tool-call", call: { toolCallId: "s", name: "update_steps", kind: "other", title: "Steps", status: "in_progress", rawInput: { steps: [{ status: "done", title: "Read" }, { status: "pending", title: "Write" }] } } });
  const steps = renderer.push({ kind: "tool-call-update", call: { toolCallId: "s", status: "completed" } });
  expect(steps).toEqual([{ type: "tool-result", toolCallId: "s", toolName: "todowrite", result: "Todos updated: 1/2 completed", isError: false }]);
  const plan = renderer.push({ kind: "plan", entries: [{ content: "Ship", status: "in_progress", priority: "high" }] });
  expect(plan[0]).toMatchObject({ type: "tool-call", toolName: "todowrite", input: JSON.stringify({ todos: [{ content: "Ship", status: "in_progress" }] }), providerExecuted: true });
  expect(plan[1]).toMatchObject({ type: "tool-result", toolName: "todowrite", result: "- In progress: Ship" });
  renderer.push({ kind: "tool-call", call: { toolCallId: "open", title: "MCP", rawInput: render } });
  const end = renderer.end();
  expect(end).toHaveLength(1);
  expect(end[0]).toMatchObject({ type: "tool-result", toolCallId: "open", toolName: "openchamber_render", isError: true });
});

test("steps stay a plain tool row when the task list is not offered", () => {
  const { renderer } = setup(false);
  const steps = renderer.push({ kind: "tool-call", call: { toolCallId: "s", name: "update_steps", kind: "other", title: "Steps", status: "in_progress", rawInput: { steps: [{ status: "done", title: "Read" }] } } });
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ type: "tool-call", toolName: "antigravity_other" });
});

test("other providers get OpenChamber and task rows as text", () => {
  const messages: Message[] = [{ role: "assistant", metadata: { acpBackend: "antigravity" }, content: [
    { type: "tool-call", id: "a", name: "openchamber_usage", input: { action: "usage.read" }, providerExecuted: true },
    { type: "tool-result", id: "a", name: "openchamber_usage", result: { type: "content", value: [{ type: "text", text: "{}" }] }, providerExecuted: true },
    { type: "tool-call", id: "n", name: "openchamber_usage", input: {}, providerExecuted: false },
  ] }];
  expect(replaceToolRunsWithText(messages)[0]?.content).toEqual([
    { type: "text", text: "Antigravity tool openchamber_usage ({\"action\":\"usage.read\"}) result:\n{}" },
    { type: "tool-call", id: "n", name: "openchamber_usage", input: {}, providerExecuted: false },
  ]);
});
