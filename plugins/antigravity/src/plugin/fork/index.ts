import type { PluginContext } from "../host.js";
import type { Renderer } from "../language-model.js";
import { createCallRegistry, type CallRegistry } from "./calls.js";
import { createLink, type LinkHandler } from "./link.js";
import { createRowsRenderer } from "./rows.js";
import { secretCommand } from "./secret.js";

export interface Fork {
  readonly calls: CallRegistry;
  env(): Promise<Record<string, string>>;
  renderer(turn: { readonly sessionID: string; readonly agent: string; readonly directory?: string; readonly nativePlan: boolean }): Renderer;
  close(): Promise<void>;
}

type Permission = Pick<PluginContext["permission"], "assert">;
export interface ToolEndpoint { readonly url?: string | undefined; readonly token?: string | undefined }

const CARD_UNATTACHED = "Could not attach the card to this chat; try again.";
const CARD_AMBIGUOUS = "Ask for one secret at a time.";

function hasErrorName(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null
    && (("_tag" in error && error._tag === name) || ("name" in error && error.name === name));
}

function declined(error: unknown): string {
  if (hasErrorName(error, "Tool.Error") && typeof error === "object" && error !== null && "error" in error && hasErrorName(error.error, "Permission.CorrectedError")) {
    const cause = error.error as { feedback?: unknown };
    const feedback = cause.feedback ?? ("message" in error ? error.message : undefined);
    if (typeof feedback === "string") return `The user declined to run this command and said: ${feedback}`;
  }
  return "The user declined to run this command.";
}

async function forward(endpoint: ToolEndpoint, body: object, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (!endpoint.url || !endpoint.token) return {};
  try {
    const response = await fetch(endpoint.url, { method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });
    return { status: response.status, text: (await response.text()).trim() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function cardAction(input: Record<string, unknown>): boolean {
  return input.action === "secret.request" || input.action === "secret.run" || (input.action === "secret.forget" && (input.saved === true || input.saved === "true"));
}

export function linkHandler(calls: CallRegistry, permission: Permission, endpoint: ToolEndpoint = {}): LinkHandler {
  const cards = new Map<string, string | null>();
  return async (route, body, signal) => {
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : undefined;
    if (route === "/call") {
      const input = typeof body.input === "object" && body.input !== null && !Array.isArray(body.input) ? body.input as Record<string, unknown> : undefined;
      if (!sessionID || !input || typeof body.callID !== "string" || typeof body.tool !== "string") return {};
      if (body.tool === "openchamber_render" || input.action === "render.page" || !calls.allowedTools(sessionID, [body.tool]).includes(body.tool)) return { error: "This tool is not available in this chat." };
      if (cardAction(input)) {
        const key = `${sessionID}\n${body.callID}`;
        const approved = cards.get(key);
        cards.delete(key);
        const command = input.action === "secret.run" ? secretCommand({ program: input.program, args: input.args }) : undefined;
        if (approved === undefined || (command !== undefined && ("error" in command || command.line !== approved))) return { error: CARD_UNATTACHED };
      }
      return forward(endpoint, { input, sessionID, callID: body.callID, tool: body.tool }, signal);
    }
    if (route === "/tools") {
      const names = Array.isArray(body.names) ? body.names.filter((name): name is string => typeof name === "string") : [];
      return { tools: sessionID ? calls.allowedTools(sessionID, names) : [] };
    }
    if (route === "/end") {
      const accepted = sessionID !== undefined && typeof body.callID === "string" && typeof body.text === "string"
        && calls.finish(sessionID, body.callID, { text: body.text, ok: body.ok === true });
      return { accepted };
    }
    if (route !== "/begin" || !sessionID || typeof body.tool !== "string") return {};
    const card = body.card === true;
    const claim = await calls.claim(sessionID, body.tool, body.arguments, { single: card, signal });
    if (claim && "ambiguous" in claim) return { denied: CARD_AMBIGUOUS };
    const callID = claim?.id;
    if (card && callID === undefined) return { denied: CARD_UNATTACHED };
    const key = `${sessionID}\n${callID}`;
    if (body.command === undefined) {
      if (card) cards.set(key, null);
      return { callID };
    }
    const command = secretCommand(body.command);
    if ("error" in command) return { callID, denied: command.error };
    const agent = calls.agent(sessionID);
    if (!agent) return { callID, denied: "Antigravity could not tell which agent is running this turn, so the command was not approved." };
    try {
      await permission.assert({ sessionID, agent, action: "shell", resources: [command.line], save: [`${command.program} *`] });
      if (card) cards.set(key, command.line);
      return { callID };
    } catch (error) {
      return { callID, denied: declined(error) };
    }
  };
}

export function createFork(ctx: Pick<PluginContext, "permission">, endpoint: ToolEndpoint = {}): Fork {
  const calls = createCallRegistry();
  const link = createLink(linkHandler(calls, ctx.permission, endpoint));
  return {
    calls,
    env: async () => ({ HINDSIGHT_DISABLE_HOOKS: "1", ...(await link.env().catch(() => ({}))) }),
    renderer({ sessionID, agent, directory, nativePlan }) {
      calls.turn(sessionID, agent);
      return createRowsRenderer({ sessionID, calls, nativePlan, ...(directory === undefined ? {} : { directory }) });
    },
    close: () => link.close(),
  };
}
