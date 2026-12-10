import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createInterface } from "node:readline";
import catalog from "./tools.json" with { type: "json" };

interface ToolEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly action?: string;
  readonly aliases: Readonly<Record<string, string>>;
  readonly booleans: readonly string[];
}

type Args = Record<string, unknown>;
type Envelope = { schemaVersion: 1; ok: boolean; action: string; data?: unknown; error?: unknown };

const tools = catalog as readonly ToolEntry[];
const PROTOCOL_VERSION = "2025-06-18";
const url = process.env.OPENCHAMBER_AGENT_TOOL_URL;
const token = process.env.OPENCHAMBER_AGENT_TOOL_TOKEN;
const sessionID = process.env.OPENCHAMBER_SESSION_ID;
const running = new Map<string | number, AbortController>();

const isRecord = (value: unknown): value is Args => value !== null && typeof value === "object" && !Array.isArray(value);
const send = (message: object): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const failure = (action: unknown, error: object): Envelope => ({ schemaVersion: 1, ok: false, action: typeof action === "string" ? action : "unknown", error });

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function revive(args: Args, tool: ToolEntry): void {
  if (typeof args.link === "string") {
    const revived = parseJson(args.link);
    if (isRecord(revived)) args.link = revived;
  }
  if (tool.action !== undefined && typeof args.action === "string" && args.action.trim().startsWith("{")) {
    const revived = parseJson(args.action);
    if (isRecord(revived)) {
      const { parameters, ...fields } = revived;
      for (const [field, value] of Object.entries({ ...fields, ...(isRecord(parameters) ? parameters : {}) })) {
        if (!Object.hasOwn(args, field)) args[field] = value;
      }
    }
  }
}

function prepare(tool: ToolEntry, input: unknown): { args: Args } | { error: Envelope } {
  const { action: requested, parameters, ...flattened } = isRecord(input) ? input : {};
  const args: Args = { ...flattened, ...(isRecord(parameters) ? parameters : {}), action: requested };
  revive(args, tool);
  if (tool.action !== undefined) args.action = tool.action;
  if (typeof args.action === "string" && Object.hasOwn(tool.aliases, args.action)) args.action = tool.aliases[args.action];
  for (const field of tool.booleans) {
    if (args[field] === "true") args[field] = true;
    else if (args[field] === "false") args[field] = false;
  }
  const badParameters = parameters != null && !isRecord(parameters);
  const conflicting = isRecord(parameters) && Object.hasOwn(parameters, "action") && parameters.action !== requested && parameters.action !== args.action;
  if (badParameters || conflicting) {
    return { error: failure(args.action, { message: badParameters ? "parameters must be an object." : "parameters.action conflicts with action. Put action beside parameters once.", kind: "usage" }) };
  }
  if (args.action === "secret.run") {
    return { error: failure(args.action, { message: "This agent cannot ask the user to approve a command, so secret.run is unavailable; use secret.request", kind: "runtime" }) };
  }
  return { args };
}

function post(body: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url ?? "");
    const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      signal,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8").trim() }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function callTool(name: unknown, input: unknown, signal: AbortSignal): Promise<{ text: string; ok: boolean }> {
  const tool = tools.find((entry) => entry.name === name);
  const result = (envelope: Envelope) => ({ text: JSON.stringify(envelope), ok: envelope.ok });
  if (!tool) return result(failure(undefined, { message: `Unknown tool ${String(name)}`, kind: "usage" }));
  const prepared = prepare(tool, input);
  if ("error" in prepared) return result(prepared.error);
  const { args } = prepared;
  if (!url || !token || !sessionID) return result(failure(args.action, { message: "OpenChamber managed tool connection is unavailable" }));
  try {
    const response = await post(JSON.stringify({ input: args, sessionID, callID: `antigravity-${randomUUID()}`, tool: tool.name }), signal);
    const parsed = parseJson(response.text);
    if (isRecord(parsed) && parsed.schemaVersion === 1 && typeof parsed.ok === "boolean" && typeof parsed.action === "string") return { text: response.text, ok: parsed.ok };
    return result(failure(args.action, {
      message: response.status === 401 ? "OpenChamber did not accept this tool's credentials. Try again; if it repeats, tell the user that restarting OpenChamber usually fixes it." : "OpenChamber returned an invalid response",
      kind: "runtime", status: response.status,
    }));
  } catch (error) {
    return result(failure(args.action, { message: error instanceof Error ? error.message : String(error), kind: "runtime" }));
  }
}

async function handle(message: Args): Promise<void> {
  const { id, method, params } = message;
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
  if (method === "notifications/cancelled") {
    if (isRecord(params) && (typeof params.requestId === "string" || typeof params.requestId === "number")) running.get(params.requestId)?.abort();
    return;
  }
  if (id === undefined || id === null) return;
  if (method === "initialize") {
    const requested = isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
    return reply({ protocolVersion: requested, capabilities: { tools: {} }, serverInfo: { name: "openchamber", version: "1.0.0" } });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (method === "tools/call" && isRecord(params) && (typeof id === "string" || typeof id === "number")) {
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const outcome = await callTool(params.name, params.arguments, controller.signal);
      if (!controller.signal.aborted) reply({ content: [{ type: "text", text: outcome.text }], isError: !outcome.ok });
    } finally {
      running.delete(id);
    }
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = parseJson(line);
  if (isRecord(message)) void handle(message);
  else send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
});
lines.on("close", () => process.exit(0));
