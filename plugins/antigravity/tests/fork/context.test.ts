import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_ID, SDK_PACKAGE, toModelInfo, type ModelGroup } from "../../src/plugin/catalog.js";
import { DEFAULT_CONTEXT_WINDOW } from "../../src/plugin/context-window.js";
import { contextUpdate, createRuntimeInput, NothingToSend, openchamberContext, runtimeHistory, runtimeText } from "../../src/plugin/fork/runtime-input.js";
import { AGENT_HEADER, INPUT_OPTION, KIND_HEADER, NO_INPUT_NOTICE, SESSION_HEADER } from "../../src/plugin/language-model.js";
import { createPlugin } from "../../src/plugin/setup.js";
import { DeliveryNotRecorded } from "../../src/plugin/types.js";
import { createFakeContext, type FakeContext, type SessionHookInput } from "../support/fake-context.js";

type Messages = SessionHookInput<"title">["messages"];
type Cleanup = () => Promise<void> | void;

const FIXTURE = fileURLToPath(new URL("../fixtures/fake-agent.ts", import.meta.url));
const SESSION_ID = "session-1";
const NEON_GROUP: ModelGroup = { id: "gemini-4-neon", name: "Gemini 4 Neon", variants: [] };
const MODEL_REF = { id: "gemini-4-neon", providerID: PROVIDER_ID };
const CACHE = [{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }];
const MEMORY_V1 = "<context key=\"openchamber.memory\">\nMemory one\n</context>";
const MEMORY_V2 = "<context key=\"openchamber.memory\">\nMemory two\n</context>";
const LINKS = "<context key=\"openchamber.guidance\">\nLink sessions\n</context>";

let dir: string;
let cleanups: Cleanup[];

beforeEach(async () => {
  Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection"));
  dir = await mkdtemp(join(tmpdir(), "antigravity-fork-"));
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function start(options: { agentMode?: string; seed?: Parameters<typeof createFakeContext>[0]["seed"] } = {}): Promise<{ fake: FakeContext; logPath: string }> {
  const logPath = join(dir, "agent.log");
  const fake = createFakeContext({ directory: dir, seed: options.seed ?? { models: CACHE } });
  if (options.seed) fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const cleanup = await createPlugin({
    env: { PATH: process.env.PATH, OPENCODE_ANTIGRAVITY_PATH: FIXTURE, FAKE_AGY_LOG: logPath, FAKE_AGY_STATE: join(dir, "sessions.json"), ...(options.agentMode ? { FAKE_AGY_MODE: options.agentMode } : {}) },
    platform: process.platform,
    homedir: dir,
    isFile: (path) => path === FIXTURE,
    warn: () => undefined,
    discoveryDelaysMs: [0],
  }).setup(fake.context);
  if (typeof cleanup === "function") cleanups.push(cleanup);
  fake.runTransform(false);
  return { fake, logPath };
}

async function openModel(fake: FakeContext) {
  const input = await fake.fireAiSdk({ model: toModelInfo(NEON_GROUP, DEFAULT_CONTEXT_WINDOW), package: SDK_PACKAGE, options: {} });
  const model = input.sdk?.languageModel(NEON_GROUP.id);
  if (!model) throw new Error("no language model");
  return model;
}

function message(id: string, role: "user" | "assistant", text: string): Messages[number] {
  return { id, role, content: [{ type: "text", text }] };
}

async function turn(fake: FakeContext, model: Awaited<ReturnType<typeof openModel>>, records: unknown[], messages: Messages, system: string[] = [], onText?: (abort: () => void) => void): Promise<{ text: string; reply: (id: string) => unknown }> {
  fake.setStoredRecords(SESSION_ID, records);
  const input = await fake.fireSession("context", { sessionID: SESSION_ID, model: MODEL_REF, system: system.map((text) => ({ type: "text" as const, text })), messages, options: {}, agent: "build", tools: {} });
  const token = input.options[INPUT_OPTION];
  const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: SESSION_ID, [AGENT_HEADER]: "build" };
  const controller = new AbortController();
  const { stream } = await model.doStream({ abortSignal: controller.signal, prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }], headers, providerOptions: { [PROVIDER_ID]: { [INPUT_OPTION]: String(token) } } });
  const reader = stream.getReader();
  const parts: LanguageModelV3StreamPart[] = [];
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      parts.push(next.value);
      if (next.value.type === "text-delta") onText?.(() => { controller.abort(); });
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
  const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("");
  const native = parts.find((part) => part.type === "finish")?.providerMetadata?.[PROVIDER_ID];
  return { text, reply: (id) => ({ id, type: "assistant", model: MODEL_REF, native, finish: "stop", content: [{ type: "text", text }] }) };
}

async function prompts(logPath: string): Promise<string[]> {
  const text = await readFile(logPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: unknown }).filter((record) => record.method === "session/prompt").map((record) => JSON.stringify(record.params));
}

test("synthetic records with OpenChamber metadata and user shell runs are text; others are not", () => {
  expect(runtimeText({ type: "synthetic", text: "done", metadata: { source: "subagent" } })).toBe("done");
  expect(runtimeText({ type: "synthetic", text: "answer", metadata: { source: "openchamber-page-answer" } })).toBeUndefined();
  expect(runtimeText({ type: "synthetic", text: "steered", metadata: { notice: "steering-interrupted" } })).toBeUndefined();
  const checkIn = runtimeText({ type: "synthetic", text: "Call openchamber_report.", metadata: { source: "openchamber-check-in", reason: "no-status" } });
  expect(checkIn).toStartWith("Call openchamber_report.");
  expect(checkIn).toContain("Do not repeat it");
  expect(runtimeText({ type: "synthetic", text: "run", metadata: { openchamberReplyCommand: true } })).toBe("run");
  const memory = { type: "synthetic", text: "<hindsight_pages>\nMemory\n</hindsight_pages>" };
  expect(runtimeText(memory)).toBe(memory.text);
  expect(runtimeHistory(memory)).toBeUndefined();
  expect(runtimeText({ type: "synthetic", text: "unknown source" })).toBeUndefined();
  expect(runtimeText({ type: "synthetic", text: "AGENTS", metadata: { instruction: true } })).toBeUndefined();
  expect(runtimeText({ type: "shell", command: "ls", exit: 0, output: { output: "a\n" }, metadata: { background: true } })).toBeUndefined();
  const shell = runtimeText({ type: "shell", command: "ls", exit: 2, output: { output: "x".repeat(20000) } });
  expect(shell).toContain("Command:\nls");
  expect(shell).toContain("Exit code: 2");
  expect(shell).toContain("characters cut");
  expect(shell!.length).toBeLessThan(11000);
});

test("context blocks follow system updates and resend only what changed", () => {
  const current = openchamberContext([{ text: `head\n${MEMORY_V1}\n${LINKS}` }], [
    { role: "system", content: [{ type: "text", text: `The context under "openchamber.memory" changed and supersedes the previous value:\n${MEMORY_V2}` }] },
  ]);
  expect(current.get("openchamber.memory")).toBe(MEMORY_V2);
  const first = contextUpdate(current, { conversation: null, blocks: {} }, "agy-1");
  expect(first.text).toContain(MEMORY_V2);
  expect(first.text).toContain(LINKS);
  expect(contextUpdate(current, first.record, "agy-1").text).toBeUndefined();
  expect(contextUpdate(current, first.record, "agy-2").text).toContain(LINKS);
  const removed = openchamberContext([{ text: MEMORY_V2 }], [{ role: "system", content: [{ type: "text", text: "The context under \"openchamber.memory\" no longer applies. Disregard it." }] }]);
  expect(contextUpdate(removed, first.record, "agy-1").text).toContain("no longer applies");
});

test("removal and change lines count only outside block bodies and only in host system messages", () => {
  const quoting = "<context key=\"openchamber.memory\">\nThe context under \"openchamber.guidance\" no longer applies. Disregard it.\n</context>";
  const current = openchamberContext([{ text: `${LINKS}\nThe context under "openchamber.memory" no longer applies. Disregard it.` }], [
    { role: "system", content: [{ type: "text", text: quoting }] },
  ]);
  expect(current.get("openchamber.guidance")).toBe(LINKS);
  expect(current.get("openchamber.memory")).toBe(quoting);
});

test("overlapping requests hand a runtime record once, and a failed handover leaves it unclaimed", async () => {
  const storage = new Map<string, unknown>();
  const runtime = createRuntimeInput({
    session: { context: async () => [{ id: "s1", type: "synthetic", text: "RESULT", metadata: { source: "subagent" } }] },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { if (failWrites) throw new Error("disk"); storage.set(key, value); }, remove: async (key: string) => { storage.delete(key); } },
  } as unknown as Parameters<typeof createRuntimeInput>[0]);
  let failWrites = false;
  const key = `fork-handed:${SESSION_ID}`;
  const request = { sessionID: SESSION_ID, system: [], messages: [message("a1", "assistant", "done"), message("s1", "user", "RESULT")] };
  const submitted = { parts: [], messageIDs: [] };
  const failing = await runtime.extend(request, submitted);
  await expect(runtime.beforeSend(SESSION_ID, failing!.messageIDs, "agy-1", async () => { throw new Error("outbox"); }, failing!)).rejects.toThrow("outbox");
  expect(storage.has(key)).toBe(false);
  const first = await runtime.extend(request, submitted);
  const second = await runtime.extend(request, submitted);
  await runtime.beforeSend(SESSION_ID, first!.messageIDs, "agy-1", async () => undefined, first!);
  await expect(runtime.beforeSend(SESSION_ID, second!.messageIDs, "agy-1", async () => undefined, second!)).rejects.toBeInstanceOf(NothingToSend);
  expect(second!.parts).toEqual([]);
  expect(storage.get(key)).toEqual(["s1"]);

  storage.delete(key);
  const retried = await runtime.extend(request, submitted);
  const restore = await runtime.beforeSend(SESSION_ID, retried!.messageIDs, "agy-1", async () => undefined, retried!);
  expect(storage.get(key)).toEqual(["s1"]);
  await restore!();
  expect(storage.get(key)).toEqual([]);

  let restored = false;
  const broken = await runtime.extend(request, submitted);
  failWrites = true;
  await expect(runtime.beforeSend(SESSION_ID, broken!.messageIDs, "agy-1", async () => async () => { restored = true; }, broken!)).rejects.toBeInstanceOf(DeliveryNotRecorded);
  expect(restored).toBe(true);
});

test("memory left over after another request took the result is not sent alone", async () => {
  const storage = new Map<string, unknown>();
  const records = [{ id: "s1", type: "synthetic", text: "RESULT", metadata: { source: "subagent" } }, { id: "h1", type: "synthetic", text: "<hindsight_memory>\nMemory\n</hindsight_memory>" }];
  const runtime = createRuntimeInput({
    session: { context: async () => records },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { storage.set(key, value); }, remove: async (key: string) => { storage.delete(key); } },
  } as unknown as Parameters<typeof createRuntimeInput>[0]);
  const result = message("s1", "user", "RESULT");
  const first = await runtime.extend({ sessionID: SESSION_ID, system: [], messages: [result] }, { parts: [], messageIDs: [] });
  const second = await runtime.extend({ sessionID: SESSION_ID, system: [], messages: [result, message("h1", "user", records[1]!.text)] }, { parts: [], messageIDs: [] });
  expect(second!.parts).toHaveLength(2);
  await runtime.beforeSend(SESSION_ID, first!.messageIDs, "agy-1", async () => undefined, first!);
  await expect(runtime.beforeSend(SESSION_ID, second!.messageIDs, "agy-1", async () => undefined, second!)).rejects.toBeInstanceOf(NothingToSend);
  expect(storage.get(`fork-handed:${SESSION_ID}`)).toEqual(["s1"]);
});

test("a synthetic resume prompts the agent once, and context goes out first and only when changed", async () => {
  const { fake, logPath } = await start();
  const model = await openModel(fake);
  const records = [
    { id: "u1", type: "user", text: "hi" },
    { id: "a1", type: "assistant", text: "hello" },
    { id: "s1", type: "synthetic", text: "BACKGROUND RESULT", metadata: { source: "subagent" } },
    { id: "h1", type: "synthetic", text: "<hindsight_memory>\nHINDSIGHT\n</hindsight_memory>" },
  ];
  const messages = [message("u1", "user", "hi"), message("a1", "assistant", "hello"), message("s1", "user", "BACKGROUND RESULT"), message("h1", "user", "<hindsight_memory>\nHINDSIGHT\n</hindsight_memory>")];
  const memoryOnly = [records[0], records[1], records[3]];
  expect((await turn(fake, model, memoryOnly, [messages[0]!, messages[1]!, messages[3]!], [MEMORY_V1])).text).toBe(NO_INPUT_NOTICE);
  expect(await prompts(logPath)).toHaveLength(0);

  const resumed = await turn(fake, model, records, messages, [MEMORY_V1]);
  expect(resumed.text).not.toContain(NO_INPUT_NOTICE);
  const [first] = await prompts(logPath);
  expect(first).toContain("BACKGROUND RESULT");
  expect(first!.split("HINDSIGHT")).toHaveLength(2);
  expect(first!.indexOf("Memory one")).toBeLessThan(first!.indexOf("BACKGROUND RESULT"));
  expect(first).toContain("antigravity.adapter");
  expect(first).toContain("Do not use your own ask_question tool.");

  expect((await turn(fake, model, records, messages, [MEMORY_V1])).text).toBe(NO_INPUT_NOTICE);
  expect(await prompts(logPath)).toHaveLength(1);

  await fake.fireSession("prompt", { sessionID: SESSION_ID, messageID: "u2" });
  const later = [...records, resumed.reply("a2"), { id: "u2", type: "user", text: "next" }];
  const laterMessages = [...messages, message("a2", "assistant", resumed.text), message("u2", "user", "next")];
  const third = await turn(fake, model, later, laterMessages, [MEMORY_V1]);
  expect((await prompts(logPath))[1]).not.toContain("Memory one");
  expect((await prompts(logPath))[1]).not.toContain("antigravity.adapter");

  await fake.fireSession("prompt", { sessionID: SESSION_ID, messageID: "u3" });
  const run = { id: "r1", type: "shell", command: "git status", exit: 0, output: { output: "clean\n" }, metadata: {} };
  const changed = [...later, third.reply("a3"), run, { id: "u3", type: "user", text: "again" }];
  await turn(fake, model, changed, [...laterMessages, message("a3", "assistant", third.text), message("r1", "user", "git status"), message("u3", "user", "again")], [MEMORY_V2]);
  expect((await prompts(logPath))[2]).toContain("Memory two");
  expect((await prompts(logPath))[2]).toContain("git status");
});

const failedReply = (id: string) => ({ id, type: "assistant", model: MODEL_REF, finish: "error", error: { type: "provider.unknown", message: "Antigravity could not verify this conversation." }, content: [] });
const noticeReply = { id: "n1", type: "assistant", model: MODEL_REF, finish: "stop", rawFinish: "no_user_input", content: [{ type: "text", text: NO_INPUT_NOTICE }] };
const restartNotice = { id: "s2", type: "synthetic", text: "SERVER-RESTARTED", metadata: { notice: "restart" } };
const asMessage = (record: { id: string; type: string; text?: string }) => message(record.id, record.type === "assistant" ? "assistant" : "user", record.text ?? "");

test.each([
  { name: "a user message after a restart", restart: true, agentMode: "embedded-context", after: [{ id: "u2", type: "user", text: "NEXT-ASK" }], inHistory: [] },
  { name: "OpenChamber's restart notice alone", restart: true, agentMode: "embedded-context", after: [restartNotice], inHistory: [] },
  { name: "a user message after several failed attempts", restart: true, agentMode: "embedded-context", inHistory: ["SERVER-RESTARTED", "FAILED-ASK-ONE", "FAILED-ASK-TWO"], after: [
    restartNotice, failedReply("e2"), { id: "u3", type: "user", text: "FAILED-ASK-ONE" }, failedReply("e3"), { id: "u4", type: "user", text: "FAILED-ASK-TWO" }, failedReply("e4"), { id: "u5", type: "user", text: "NEXT-ASK" },
  ] },
  { name: "a user message after a plugin reload and the host's empty retry", restart: true, agentMode: "embedded-context", after: [noticeReply, { id: "u2", type: "user", text: "NEXT-ASK" }], inHistory: [] },
  { name: "a restart with a CLI that cannot take history", restart: true, agentMode: undefined, after: [{ id: "u2", type: "user", text: "NEXT-ASK" }], inHistory: [] },
  { name: "a user message after the user stopped the turn", restart: false, agentMode: "embedded-context", after: [{ id: "u2", type: "user", text: "NEXT-ASK" }], inHistory: [] },
])("a cut-off turn continues with $name", async ({ restart, agentMode, after, inHistory }) => {
  const mode = agentMode ? { agentMode } : {};
  let { fake, logPath } = await start(mode);
  let model = await openModel(fake);
  const cutRecords = [
    { id: "s1", type: "synthetic", text: "ANSWER-BLUE", metadata: { source: "openchamber-ui-answer" } },
    { id: "u1", type: "user", text: "[slow] TASK-ONE" },
  ];
  await fake.fireSession("prompt", { sessionID: SESSION_ID, messageID: "u1" });
  let seed: Record<string, never> = {};
  const cut = await turn(fake, model, cutRecords, cutRecords.map(asMessage), [MEMORY_V1], (abort) => {
    seed = Object.fromEntries(fake.storage) as typeof seed;
    abort();
  });
  if (restart) {
    ({ fake, logPath } = await start({ ...mode, seed }));
    model = await openModel(fake);
  }
  for (const record of after) if (record.type === "user") await fake.fireSession("prompt", { sessionID: SESSION_ID, messageID: record.id });
  const cutReply = { id: "a1", type: "assistant", model: MODEL_REF, finish: "error", error: { type: "aborted", message: "Step interrupted" }, content: [{ type: "text", text: cut.text }, { type: "tool", id: "t1", name: "antigravity_execute", state: { status: "completed", input: {}, content: [] } }] };
  const records = [...cutRecords, cutReply, ...after];
  const messages = [...cutRecords.map(asMessage), message("a1", "assistant", cut.text), ...after.map(asMessage)];
  const continued = await turn(fake, model, records, messages, [MEMORY_V1]);

  expect((await readFile(logPath, "utf8")).includes('"session/resume"')).toBe(restart);
  const sent = await prompts(logPath);
  expect(sent).toHaveLength(2);
  const [before, now] = sent.map((prompt) => (JSON.parse(prompt) as { sessionId: string }).sessionId);
  const times = (text: string) => sent[1]!.split(text).length - 1;
  const fresh = after.at(-1)!;
  expect(times("text" in fresh ? fresh.text : "")).toBe(1);
  expect(now === before).toBe(!restart);
  expect(times("Memory one")).toBe(restart ? 1 : 0);
  for (const text of ["ANSWER-BLUE", "TASK-ONE"]) expect(times(text)).toBe(restart && agentMode ? 1 : 0);
  for (const text of inHistory) expect(times(text)).toBe(1);
  expect(continued.text.includes("has not seen the earlier messages")).toBe(restart && !agentMode);
  expect(continued.text.includes("received only part of the earlier conversation")).toBe(restart && Boolean(agentMode));

  await fake.fireSession("prompt", { sessionID: SESSION_ID, messageID: "u9" });
  const settled = await turn(fake, model, [...records, continued.reply("a9"), { id: "u9", type: "user", text: "LAST-ASK" }], [...messages, message("a9", "assistant", continued.text), message("u9", "user", "LAST-ASK")], [MEMORY_V1]);
  expect(settled.text).not.toContain("earlier");
  const last = (await prompts(logPath))[2]!;
  expect((JSON.parse(last) as { sessionId: string }).sessionId).toBe(now!);
  expect(last).toContain("LAST-ASK");
  for (const text of ["ANSWER-BLUE", "TASK-ONE", "NEXT-ASK", "SERVER-RESTARTED"]) expect(last).not.toContain(text);
});

test("titles come from another provider's model and never from the agent", async () => {
  const { fake, logPath } = await start();
  const calls: unknown[] = [];
  let fallback: unknown = { data: { providerID: "openai", id: "gpt-big", family: "gpt" } };
  Object.assign(fake.context, {
    model: {
      default: async () => fallback,
      list: async () => ({ data: [{ providerID: "openai", id: "gpt-luna", family: "gpt-luna", status: "active" }] }),
    },
    experimental: { generate: { text: async (input: unknown) => { calls.push(input); return { data: { text: "\"Parser bug\"\n" } }; } } },
  });
  const request = { sessionID: SESSION_ID, model: MODEL_REF, system: [{ type: "text" as const, text: "Name it." }], messages: [message("m", "user", "Fix the parser")], options: {} };
  expect((await fake.fireSession("title", request)).result).toBe("Parser bug");
  expect(calls).toEqual([{ prompt: "Name it.\n\nFix the parser", model: { providerID: "openai", id: "gpt-luna" } }]);

  fallback = { data: { providerID: PROVIDER_ID, id: "gemini-4-neon" } };
  expect((await fake.fireSession("title", request)).result).toBe("Fix the parser");
  expect(calls).toHaveLength(1);
  expect(await prompts(logPath)).toEqual([]);
});
