import { createHash } from "node:crypto";
import type { Message, PluginContext } from "../host.js";
import { DeliveryNotRecorded, type PromptPart, type SubmittedInput } from "../types.js";

interface ContextHookInput {
  readonly sessionID: string;
  readonly system: readonly { readonly text: string }[];
  readonly messages: readonly Message[];
}

type Restore = void | (() => Promise<void>);
type HandOver = () => Promise<Restore>;

export interface RuntimeInput {
  extend(request: ContextHookInput, submitted: SubmittedInput | undefined): Promise<SubmittedInput | undefined>;
  beforeSend(sessionID: string, messageIDs: readonly string[], conversationID: string | undefined, handOver: HandOver, target: SubmittedInput): Promise<Restore>;
  afterSend(messageIDs: readonly string[]): void;
  runtimeIDs(messageIDs: readonly string[]): readonly string[];
  forget(sessionID: string): Promise<void>;
}

export class NothingToSend extends Error {
  constructor() {
    super("Nothing is left to hand to the agent.");
    this.name = "NothingToSend";
  }
}

interface RuntimeEntry {
  readonly id: string;
  readonly part: PromptPart;
  readonly memory: boolean;
}

interface Pending {
  readonly sessionID: string;
  readonly entries: readonly RuntimeEntry[];
  readonly suffixIDs: readonly string[];
  readonly context: ReadonlyMap<string, string | null>;
}

interface ContextRecord {
  readonly conversation: string | null;
  readonly blocks: Readonly<Record<string, string>>;
}

interface Delivery {
  readonly sessionID: string;
  readonly record: ContextRecord;
}

const HANDED_PREFIX = "fork-handed:";
const CONTEXT_PREFIX = "fork-context:";
const OUTPUT_HEAD = 2000;
const OUTPUT_TAIL = 8000;
const OPENCHAMBER_PREFIX = "openchamber.";
const BLOCK_START = /^<context key="([^"]+)">$/;
const BLOCK_END = "</context>";
const REMOVED_LINE = /^The context under "([^"]+)" no longer applies\. Disregard it\.$/;
const CONTEXT_HEADER = "OpenChamber context for this session. A block replaces any earlier block with the same key.";
const EXCLUDED_METADATA_KEY = "instruction";
const PAGE_ANSWER_SOURCE = "openchamber-page-answer";
const STEERING_NOTICE = "steering-interrupted";
const CHECK_IN_SOURCE = "openchamber-check-in";
const CHECK_IN_NOTE = "Your last answer was already delivered. Do not repeat it or write a new answer: only do what this message asks, then end your turn with no text.";
const BACKGROUND_DELIVERY = Symbol.for("@opencode/plugin/background-delivery");
const BACKGROUND_SOURCES = new Set(["subagent", "shell", "codemode"]);
const ADAPTER_KEY = "antigravity.adapter";
const ADAPTER_TEXT = "You are running inside OpenChamber, a chat app, through its Antigravity extension. Your Markdown reply is rendered there, UI blocks included. OpenChamber's tools reach you through the MCP server named openchamber; the OpenChamber context blocks describe how to use them, with these differences in this chat: openchamber_render is not available, because its pages cannot be shown here. To ask the user anything, including a choice that sets the direction of the work, end your reply with a UI block (Choice and Input fields, or a Card per decision with a Button per option); the answer arrives as your next message. Do not use your own ask_question tool. For an HTML mockup, write it to a file in the project and show it with the openchamber tool's file.open action. Messages from OpenChamber, such as answers to your UI blocks, results of sessions you started, and a command the user ran from your reply with its output, arrive as your next prompt.";
const ADAPTER_BLOCK = `<context key="${ADAPTER_KEY}">\n${ADAPTER_TEXT}\n${BLOCK_END}`;
const MEMORY_BLOCK = /^<hindsight_(?:pages|page_refresh|memory|session_context)>/;
const LOCKS = Symbol.for("openchamber.antigravity.fork.runtime-input-locks");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordList(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.data)) return value.data;
  return undefined;
}

function storedIDs(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function messageText(message: Message): string {
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n");
}

function messagesAfterLastAssistant(messages: readonly Message[]): readonly Message[] {
  let start = 0;
  messages.forEach((message, index) => {
    if (message.role === "assistant") start = index + 1;
  });
  return messages.slice(start);
}

function truncated(output: string): string {
  if (output.length <= OUTPUT_HEAD + OUTPUT_TAIL) return output;
  const cut = output.length - OUTPUT_HEAD - OUTPUT_TAIL;
  return `${output.slice(0, OUTPUT_HEAD)}\n[... ${cut} characters cut ...]\n${output.slice(-OUTPUT_TAIL)}`;
}

function shellText(record: Record<string, unknown>): string | undefined {
  if (typeof record.command !== "string") return undefined;
  const output = isRecord(record.output) && typeof record.output.output === "string" ? record.output.output : "";
  const exit = typeof record.exit === "number" ? String(record.exit) : "unknown";
  return [
    "The user ran this shell command in the session:",
    "",
    "Command:",
    record.command,
    "",
    `Exit code: ${exit}`,
    "",
    "Output:",
    truncated(output),
  ].join("\n");
}

function editParts(target: SubmittedInput, keep: (part: PromptPart) => boolean, prefix?: PromptPart): void {
  const parts = target.parts as PromptPart[];
  const moved = new Map<number, number>();
  const next: PromptPart[] = prefix ? [prefix] : [];
  parts.forEach((part, index) => {
    if (!keep(part)) return;
    moved.set(index, next.length);
    next.push(part);
  });
  for (const page of target.pages ?? []) (page as { partIndex: number }).partIndex = moved.get(page.partIndex) ?? page.partIndex;
  parts.splice(0, parts.length, ...next);
}

function isMemory(record: unknown): record is { readonly text: string } {
  return isRecord(record) && record.type === "synthetic" && typeof record.text === "string" && MEMORY_BLOCK.test(record.text);
}

export function runtimeText(record: unknown): string | undefined {
  if (isMemory(record)) return record.text;
  if (!isRecord(record)) return undefined;
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;
  if (record.type === "synthetic") {
    if (metadata === undefined || Object.keys(metadata).length === 0 || EXCLUDED_METADATA_KEY in metadata) return undefined;
    if (metadata.source === PAGE_ANSWER_SOURCE || metadata.notice === STEERING_NOTICE) return undefined;
    if (typeof record.text !== "string" || record.text.trim() === "") return undefined;
    return metadata.source === CHECK_IN_SOURCE ? `${record.text}\n\n${CHECK_IN_NOTE}` : record.text;
  }
  if (record.type === "shell" && metadata?.background !== true) return shellText(record);
  return undefined;
}

export function runtimeHistory(record: Record<string, unknown>): string | undefined {
  const stale = isRecord(record.metadata) && record.metadata.source === CHECK_IN_SOURCE;
  return stale || isMemory(record) ? undefined : runtimeText(record);
}

function readContext(text: string, removals: boolean, into: Map<string, string | null>): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const start = BLOCK_START.exec(line);
    if (start?.[1] !== undefined) {
      const end = lines.indexOf(BLOCK_END, index + 1);
      if (end < 0) return;
      if (start[1].startsWith(OPENCHAMBER_PREFIX)) into.set(start[1], lines.slice(index, end + 1).join("\n"));
      index = end;
      continue;
    }
    const removed = removals ? REMOVED_LINE.exec(line) : null;
    if (removed?.[1]?.startsWith(OPENCHAMBER_PREFIX)) into.set(removed[1], null);
  }
}

export function openchamberContext(system: readonly { readonly text: string }[], messages: readonly Message[]): Map<string, string | null> {
  const blocks = new Map<string, string | null>();
  for (const entry of system) readContext(entry.text, false, blocks);
  for (const message of messages) if (message.role === "system") readContext(messageText(message), true, blocks);
  return blocks;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function parseContextRecord(value: unknown): ContextRecord {
  if (!isRecord(value) || !isRecord(value.blocks)) return { conversation: null, blocks: {} };
  const blocks = Object.fromEntries(Object.entries(value.blocks).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return { conversation: typeof value.conversation === "string" ? value.conversation : null, blocks };
}

export function contextUpdate(current: ReadonlyMap<string, string | null>, stored: ContextRecord, conversation: string | null): { text: string | undefined; record: ContextRecord } {
  const fresh = conversation === null || stored.conversation !== conversation;
  const lines: string[] = [];
  const blocks: Record<string, string> = {};
  for (const [key, text] of current) {
    if (text === null) {
      if (!fresh && key in stored.blocks) lines.push(`The context under "${key}" no longer applies. Disregard it.`);
      continue;
    }
    blocks[key] = hash(text);
    if (fresh || stored.blocks[key] !== blocks[key]) lines.push(text);
  }
  return { text: lines.length === 0 ? undefined : [CONTEXT_HEADER, ...lines].join("\n\n"), record: { conversation, blocks } };
}

function lockTable(): Map<string, Promise<void>> {
  const existing: unknown = Reflect.get(globalThis, LOCKS);
  if (existing instanceof Map) return existing;
  const table = new Map<string, Promise<void>>();
  Reflect.set(globalThis, LOCKS, table);
  return table;
}

async function withSessionLock<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
  const table = lockTable();
  const result = (table.get(sessionID) ?? Promise.resolve()).then(task);
  const tail = result.then(() => undefined, () => undefined);
  table.set(sessionID, tail);
  void tail.then(() => {
    if (table.get(sessionID) === tail) table.delete(sessionID);
  });
  return result;
}

export function createRuntimeInput(ctx: Pick<PluginContext, "session" | "storage">): RuntimeInput {
  const pending = new WeakMap<readonly string[], Pending>();
  const deliveries = new WeakMap<readonly string[], Delivery>();

  const runtimeEntries = async (sessionID: string, suffixIDs: readonly string[], hostDeliversBackground: boolean): Promise<RuntimeEntry[]> => {
    const records = recordList(await ctx.session.context({ sessionID }));
    if (records === undefined) return [];
    const handed = new Set(storedIDs(await ctx.storage.get(HANDED_PREFIX + sessionID)));
    const byID = new Map(records.flatMap((record) => (isRecord(record) && typeof record.id === "string" ? [[record.id, record] as const] : [])));
    return suffixIDs.flatMap((id) => {
      if (handed.has(id)) return [];
      const record = byID.get(id);
      if (hostDeliversBackground && isRecord(record?.metadata) && BACKGROUND_SOURCES.has(String(record.metadata.source))) return [];
      const text = runtimeText(record);
      return text === undefined ? [] : [{ id, part: { kind: "text" as const, text }, memory: isMemory(record) }];
    });
  };

  const claimAndHandOver = async (state: Pending, handOver: HandOver, target: SubmittedInput): Promise<Restore> => {
    const key = HANDED_PREFIX + state.sessionID;
    let handed: string[];
    try {
      handed = storedIDs(await ctx.storage.get(key));
    } catch {
      throw new DeliveryNotRecorded();
    }
    const handedSet = new Set(handed);
    const fresh = state.entries.filter((entry) => !handedSet.has(entry.id));
    const stale = new Set(state.entries.filter((entry) => handedSet.has(entry.id)).map((entry) => entry.part));
    const memory = new Set(state.entries.filter((entry) => entry.memory).map((entry) => entry.part));
    if (stale.size) editParts(target, (part) => !stale.has(part));
    if (target.parts.every((part) => memory.has(part))) throw new NothingToSend();
    const restore = await handOver();
    if (fresh.length === 0) return restore;
    const freshIDs = new Set(fresh.map((entry) => entry.id));
    const suffixSet = new Set(state.suffixIDs);
    const kept = handed.filter((id) => suffixSet.has(id));
    try {
      await ctx.storage.set(key, [...kept, ...freshIDs]);
    } catch {
      await restore?.().catch(() => undefined);
      throw new DeliveryNotRecorded();
    }
    return async () => {
      await restore?.();
      await withSessionLock(state.sessionID, async () => {
        await ctx.storage.set(key, storedIDs(await ctx.storage.get(key)).filter((id) => !freshIDs.has(id)));
      });
    };
  };

  const prepareContext = async (state: Pending, conversationID: string | undefined, target: SubmittedInput): Promise<ContextRecord | undefined> => {
    if (state.context.size === 0) return undefined;
    const stored = parseContextRecord(await ctx.storage.get(CONTEXT_PREFIX + state.sessionID).catch(() => undefined));
    const update = contextUpdate(new Map([[ADAPTER_KEY, ADAPTER_BLOCK], ...state.context]), stored, conversationID ?? null);
    if (update.text !== undefined) editParts(target, () => true, { kind: "text", text: update.text });
    return update.record;
  };

  return {
    async extend(request, submitted) {
      if (submitted === undefined) return undefined;
      const suffixIDs = messagesAfterLastAssistant(request.messages).flatMap((message) => (typeof message.id === "string" ? [message.id] : []));
      const hostDeliversBackground = typeof Reflect.get(request, BACKGROUND_DELIVERY) === "function";
      const found = await runtimeEntries(request.sessionID, suffixIDs, hostDeliversBackground).catch((): RuntimeEntry[] => []);
      const entries = submitted.parts.length === 0 && found.every((entry) => entry.memory) ? [] : found;
      const parts = [...entries.map((entry) => entry.part), ...submitted.parts];
      const messageIDs = [...submitted.messageIDs];
      pending.set(messageIDs, {
        sessionID: request.sessionID, entries, suffixIDs, context: openchamberContext(request.system, request.messages),
      });
      const pages = submitted.pages?.map((page) => ({ ...page, partIndex: page.partIndex + entries.length }));
      return { ...submitted, parts, messageIDs, ...(pages ? { pages } : {}) };
    },
    async beforeSend(sessionID, messageIDs, conversationID, handOver, target) {
      const state = pending.get(messageIDs);
      if (state === undefined || state.sessionID !== sessionID) return handOver();
      pending.delete(messageIDs);
      const restore = await withSessionLock(sessionID, () => claimAndHandOver(state, handOver, target));
      const record = await prepareContext(state, conversationID, target).catch(() => undefined);
      if (record !== undefined && record.conversation !== null) deliveries.set(messageIDs, { sessionID, record });
      return restore;
    },
    runtimeIDs: (messageIDs) => pending.get(messageIDs)?.entries.map((entry) => entry.id) ?? [],
    afterSend(messageIDs) {
      const delivery = deliveries.get(messageIDs);
      if (delivery === undefined) return;
      deliveries.delete(messageIDs);
      void ctx.storage.set(CONTEXT_PREFIX + delivery.sessionID, { conversation: delivery.record.conversation, blocks: { ...delivery.record.blocks } }).catch(() => undefined);
    },
    async forget(sessionID) {
      await Promise.all([HANDED_PREFIX, CONTEXT_PREFIX].map((prefix) => ctx.storage.remove(prefix + sessionID).catch(() => undefined)));
    },
  };
}
