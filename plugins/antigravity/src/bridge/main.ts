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

const tools = (catalog as readonly ToolEntry[]).filter((tool) => tool.name !== "openchamber_render");
const PROTOCOL_VERSION = "2025-06-18";
const sessionID = process.env.OPENCHAMBER_SESSION_ID;
const linkUrl = process.env.OPENCHAMBER_ANTIGRAVITY_LINK_URL;
const linkToken = process.env.OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN;
const linked = Boolean(linkUrl && linkToken);
const LINK_TIMEOUT_MS = 5_000;
const DEFAULT_HIDDEN = ["openchamber_report", "openchamber_workflow_answer"];
const CARD_DEADLINE_MS = 170_000;
const PAGES_REFUSED = "Pages from openchamber_render cannot be shown in an Antigravity chat. To ask the user, end your reply with a UI block (Choice and Input fields, or a Card per decision with a Button per option); the answer arrives as your next message. For an HTML mockup, write it to a file in the project and call the openchamber tool with action file.open.";
const CARD_TIMEOUT = "The user has not filled the card yet. Ask in text whether to show it again.";
const running = new Map<string | number, AbortController>();

const isRecord = (value: unknown): value is Args => value !== null && typeof value === "object" && !Array.isArray(value);
const send = (message: object): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const failure = (action: unknown, error: object): Envelope => ({ schemaVersion: 1, ok: false, action: typeof action === "string" ? action : "unknown", error });
const result = (envelope: Envelope) => ({ text: JSON.stringify(envelope), ok: envelope.ok });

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
  if (args.action === "secret.run" && (!linkUrl || !linkToken)) {
    return { error: failure(args.action, { message: "This agent cannot ask the user to approve a command, so secret.run is unavailable; use secret.request", kind: "runtime" }) };
  }
  return { args };
}

function post(address: string, bearer: string | undefined, body: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(address);
    const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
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

async function ask(route: string, body: object, signal: AbortSignal, timeoutMs: number | undefined = LINK_TIMEOUT_MS): Promise<Args | undefined> {
  if (!linkUrl || !linkToken) return undefined;
  try {
    const bounded = timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const response = await post(new URL(route, linkUrl).href, linkToken, JSON.stringify({ sessionID, ...body }), bounded);
    const parsed = parseJson(response.text);
    return response.status === 200 && isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function allowedTools(signal: AbortSignal): Promise<readonly ToolEntry[] | undefined> {
  if (!linked) return tools;
  const answer = await ask("/tools", { names: tools.map((tool) => tool.name) }, signal);
  if (!Array.isArray(answer?.tools)) return undefined;
  const allowed = answer.tools;
  return tools.filter((tool) => allowed.includes(tool.name));
}

async function callTool(name: unknown, input: unknown, signal: AbortSignal): Promise<{ text: string; ok: boolean }> {
  if (name === "openchamber_render") return result(failure("render.page", { message: PAGES_REFUSED, kind: "usage" }));
  const allowed = await allowedTools(signal);
  if (!allowed) return result(failure(undefined, { message: "OpenChamber's tool list is unavailable right now, so nothing ran. Try again.", kind: "runtime" }));
  const tool = allowed.find((entry) => entry.name === name);
  if (!tool) return result(failure(undefined, { message: `Unknown tool ${String(name)}`, kind: "usage" }));
  const prepared = prepare(tool, input);
  if ("error" in prepared) return result(prepared.error);
  const { args } = prepared;
  if (!linked || !sessionID) return result(failure(args.action, { message: "OpenChamber managed tool connection is unavailable" }));
  if (args.action === "render.page") return result(failure(args.action, { message: PAGES_REFUSED, kind: "usage" }));
  const card = args.action === "secret.request" || args.action === "secret.run" || (args.action === "secret.forget" && (args.saved === true || args.saved === "true"));
  const deadline = card ? AbortSignal.any([signal, AbortSignal.timeout(CARD_DEADLINE_MS)]) : signal;
  const timedOut = () => card && deadline.aborted && !signal.aborted;
  const secret = args.action === "secret.run";
  const begun = await ask("/begin", { tool: tool.name, arguments: input ?? {}, card, ...(secret ? { command: { program: args.program, args: args.args } } : {}) }, deadline, card ? undefined : LINK_TIMEOUT_MS);
  if (secret && timedOut()) return result(failure(args.action, { message: "The user has not answered the approval prompt yet. Ask in text whether to ask again.", kind: "runtime" }));
  if (typeof begun?.denied === "string") return result(failure(args.action, { message: begun.denied, kind: "permission" }));
  const claimed = typeof begun?.callID === "string" ? begun.callID : undefined;
  if (card && claimed === undefined) return result(failure(args.action, { message: "Could not attach the card to this chat; try again.", kind: "runtime" }));
  let outcome = await postCall(tool, args, claimed ?? `antigravity-${randomUUID()}`, deadline);
  if (timedOut()) outcome = result(failure(args.action, { message: CARD_TIMEOUT, kind: "runtime" }));
  if (claimed !== undefined) await ask("/end", { callID: claimed, ...outcome }, signal);
  return outcome;
}

async function postCall(tool: ToolEntry, args: Args, callID: string, signal: AbortSignal): Promise<{ text: string; ok: boolean }> {
  try {
    const response = await ask("/call", { input: args, callID, tool: tool.name }, signal, undefined);
    if (typeof response?.error === "string") return result(failure(args.action, { message: response.error, kind: "runtime" }));
    if (typeof response?.text !== "string" || typeof response.status !== "number") return result(failure(args.action, { message: "OpenChamber managed tool connection is unavailable", kind: "runtime" }));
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
  if (method === "tools/list") return reply({ tools: ((await allowedTools(new AbortController().signal)) ?? tools.filter((tool) => !DEFAULT_HIDDEN.includes(tool.name))).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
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
