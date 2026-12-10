import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { randomUUID } from "node:crypto";
import { createRenderer, formatToolResult, type Renderer } from "../language-model.js";
import type { AgentUpdate, ToolCallReport } from "../types.js";
import type { CallRegistry } from "./calls.js";
import { OPENCHAMBER_SERVER, PLAN_CALL_ID, TODO_TOOL } from "./names.js";

const MCP_PREFIX = /^MCP Tool [^\n]*\n/;

type Status = "completed" | "failed" | "incomplete";
type Mode = { readonly type: "openchamber"; readonly tool: string; readonly args: unknown } | { readonly type: "todo" } | { readonly type: "plain" };
interface Entry { report: ToolCallReport; mode?: Mode | undefined; started?: string; settled: boolean }
export interface TodoItem { readonly content: string; readonly status: "pending" | "in_progress" | "completed" | "cancelled" }

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function todoStatus(value: unknown): TodoItem["status"] {
  const text = typeof value === "string" ? value.toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (["done", "completed", "complete", "finished", "success", "succeeded"].includes(text)) return "completed";
  if (["in_progress", "active", "running", "current", "doing", "started"].includes(text)) return "in_progress";
  if (["cancelled", "canceled", "skipped", "failed", "abandoned"].includes(text)) return "cancelled";
  return "pending";
}

export function todosFrom(items: unknown, field: "title" | "content"): TodoItem[] | undefined {
  if (!Array.isArray(items)) return undefined;
  return items.flatMap((item) => {
    const entry = record(item);
    const content = entry?.[field] ?? entry?.content ?? entry?.title ?? entry?.description;
    return typeof content === "string" && content.trim() ? [{ content: content.trim(), status: todoStatus(entry?.status) }] : [];
  });
}

export function todoSummary(todos: readonly TodoItem[]): string {
  if (!todos.length) return "Todos cleared";
  const done = todos.filter((todo) => todo.status === "completed").length;
  const active = todos.filter((todo) => todo.status === "in_progress").map((todo) => JSON.stringify(todo.content));
  return `Todos updated: ${done}/${todos.length} completed${active.length ? `. In progress: ${active.join(", ")}` : ""}`;
}

function modeOf(report: ToolCallReport, final = false): Mode | undefined {
  const input = record(report.rawInput);
  const mcp = report.name === "call_mcp_tool" || (input !== undefined && ("ServerName" in input || "ToolName" in input));
  const named = typeof input?.ServerName === "string" && typeof input.ToolName === "string";
  if (mcp && !final && (!named || (input?.ServerName === OPENCHAMBER_SERVER && !("Arguments" in input)))) return undefined;
  if (input?.ServerName === OPENCHAMBER_SERVER && typeof input.ToolName === "string") return { type: "openchamber", tool: input.ToolName, args: input.Arguments ?? {} };
  if (report.name === "update_steps" && todosFrom(input?.steps, "title")) return { type: "todo" };
  if (report.rawInput !== undefined) return { type: "plain" };
  return undefined;
}

function upstream(report: ToolCallReport, status: Status, directory: string | undefined): LanguageModelV3StreamPart[] {
  const renderer = createRenderer(directory);
  if (status === "incomplete") {
    renderer.push({ kind: "tool-call", call: { ...report, status: "pending" } });
    return renderer.end();
  }
  return renderer.push({ kind: "tool-call", call: { ...report, status } });
}

export function createRowsRenderer(options: { readonly directory?: string; readonly sessionID: string; readonly calls: CallRegistry }): Renderer {
  const { directory, sessionID, calls } = options;
  const entries = new Map<string, Entry>();
  let current: { type: "text" | "reasoning"; id: string } | undefined;
  let textCount = 0;
  let reasoningCount = 0;
  const close = (): LanguageModelV3StreamPart[] => {
    if (!current) return [];
    const part: LanguageModelV3StreamPart = { type: current.type === "text" ? "text-end" : "reasoning-end", id: current.id };
    current = undefined;
    return [part];
  };
  const todoRow = (id: string, todos: readonly TodoItem[]): LanguageModelV3StreamPart[] => [...close(),
    { type: "tool-call", toolCallId: id, toolName: TODO_TOOL, input: JSON.stringify({ todos }), providerExecuted: true },
    { type: "tool-result", toolCallId: id, toolName: TODO_TOOL, result: todoSummary(todos), isError: false }];
  const call = (entry: Entry): LanguageModelV3StreamPart => {
    const mode = entry.mode;
    const id = entry.report.toolCallId;
    if (mode?.type === "openchamber") return { type: "tool-call", toolCallId: id, toolName: mode.tool, input: JSON.stringify(mode.args), providerExecuted: true };
    if (mode?.type === "todo") return { type: "tool-call", toolCallId: id, toolName: TODO_TOOL, input: JSON.stringify({ todos: todosFrom(record(entry.report.rawInput)?.steps, "title") ?? [] }), providerExecuted: true };
    return upstream(entry.report, "completed", directory).find((part) => part.type === "tool-call")!;
  };
  const result = (entry: Entry, status: Status): LanguageModelV3StreamPart => {
    const mode = entry.mode;
    const id = entry.report.toolCallId;
    const name = entry.started!;
    if (mode?.type === "openchamber") {
      const reported = calls.result(sessionID, id);
      calls.settle(sessionID, id);
      const fallback = (entry.report.content ?? []).flatMap((item) => item.type === "text" ? [item.text] : []).join("\n").replace(MCP_PREFIX, "");
      const text = reported?.text ?? (fallback || formatToolResult({ ...entry.report, toolName: name }, status, directory));
      return { type: "tool-result", toolCallId: id, toolName: name, result: text, isError: reported ? !reported.ok : status !== "completed" };
    }
    if (mode?.type === "todo") {
      const todos = todosFrom(record(entry.report.rawInput)?.steps, "title") ?? [];
      return { type: "tool-result", toolCallId: id, toolName: name, result: status === "completed" ? todoSummary(todos) : formatToolResult({ ...entry.report, toolName: name }, status, directory), isError: status !== "completed" };
    }
    const part = upstream(entry.report, status, directory).find((item) => item.type === "tool-result")!;
    return { ...part, toolName: name } as LanguageModelV3StreamPart;
  };
  const start = (entry: Entry): LanguageModelV3StreamPart[] => {
    const part = call(entry);
    entry.started = (part as { toolName: string }).toolName;
    if (entry.mode?.type === "openchamber") calls.add(sessionID, entry.report.toolCallId, entry.mode.tool, entry.mode.args);
    return [...close(), part];
  };
  const settle = (entry: Entry, status: Status): LanguageModelV3StreamPart[] => {
    entry.mode ??= modeOf(entry.report, true) ?? { type: "plain" };
    const parts = entry.started ? [...close()] : start(entry);
    entry.settled = true;
    return [...parts, result(entry, status)];
  };
  return {
    push(update: AgentUpdate) {
      if (update.kind === "message" || update.kind === "thought") {
        const type = update.kind === "message" ? "text" : "reasoning";
        const parts: LanguageModelV3StreamPart[] = [];
        if (current?.type !== type) {
          parts.push(...close());
          const id = type === "text" ? `text-${++textCount}` : `reasoning-${++reasoningCount}`;
          current = { type, id };
          parts.push({ type: type === "text" ? "text-start" : "reasoning-start", id });
        }
        parts.push({ type: type === "text" ? "text-delta" : "reasoning-delta", id: current!.id, delta: update.text });
        return parts;
      }
      const report = update.call;
      if (report.toolCallId === PLAN_CALL_ID) return todoRow(`${PLAN_CALL_ID}-${randomUUID()}`, todosFrom(record(report.rawInput)?.entries, "content") ?? []);
      let entry = entries.get(report.toolCallId);
      if (!entry) entries.set(report.toolCallId, entry = { report, settled: false });
      else if (!entry.settled) entry.report = { ...entry.report, ...report };
      if (entry.settled) return [];
      if (report.status === "completed" || report.status === "failed") return settle(entry, report.status);
      if (entry.started) return [];
      entry.mode ??= modeOf(entry.report);
      if (entry.mode?.type === "openchamber" || (entry.mode && entry.report.status === "in_progress")) return start(entry);
      return [];
    },
    end() {
      const parts = close();
      for (const entry of entries.values()) if (!entry.settled) parts.push(...settle(entry, "incomplete"));
      return parts;
    },
  };
}
