import { PROVIDER_ID } from "../catalog.js";
import type { Message } from "../host.js";

export interface TitleModel {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface TitleHost {
  readonly agent: { get(input: { agentID: string; location: { directory: string } }): Promise<unknown> };
  readonly model?: { list(): Promise<unknown>; default(): Promise<unknown> };
  readonly experimental?: { readonly generate?: { text(input: { prompt: string; model: TitleModel }): Promise<unknown> } };
}

export interface TitleRequest {
  readonly system: readonly { readonly text: string }[];
  readonly messages: readonly Message[];
}

const TITLE_AGENT = "title";
const SMALL_FAMILIES = ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"];
const TITLE_DEADLINE_MS = 30000;
const TITLE_LIMIT = 100;
const QUOTES = /^["'`]+|["'`]+$/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrap(value: unknown): unknown {
  return isRecord(value) && "data" in value ? value.data : value;
}

function modelRef(value: unknown): TitleModel | undefined {
  if (!isRecord(value) || typeof value.providerID !== "string" || typeof value.id !== "string") return undefined;
  if (value.providerID === PROVIDER_ID) return undefined;
  return { providerID: value.providerID, id: value.id, ...(typeof value.variant === "string" ? { variant: value.variant } : {}) };
}

export async function titleModel(host: TitleHost, directory: string): Promise<TitleModel | undefined> {
  const agent = unwrap(await host.agent.get({ agentID: TITLE_AGENT, location: { directory } }).catch(() => undefined));
  const configured = isRecord(agent) ? agent.model : undefined;
  if (configured !== undefined) return modelRef(configured);
  if (host.model === undefined) return undefined;
  const fallback = unwrap(await host.model.default().catch(() => undefined));
  const base = modelRef(fallback);
  if (base === undefined) return undefined;
  const listed = unwrap(await host.model.list().catch(() => undefined));
  const models = Array.isArray(listed) ? listed.filter(isRecord) : [];
  const small = SMALL_FAMILIES.flatMap((family) => models.find((model) => model.providerID === base.providerID && model.family === family && model.status === "active") ?? [])[0];
  return modelRef(small) ?? base;
}

function textOf(message: Message): string {
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n");
}

export function titlePrompt(request: TitleRequest): string {
  const user = request.messages.filter((message) => message.role === "user").map(textOf);
  return [...request.system.map((entry) => entry.text), ...user].filter((text) => text.trim() !== "").join("\n\n");
}

export function cleanTitle(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const line = text.split("\n").map((value) => value.trim().replace(QUOTES, "").trim()).find(Boolean);
  return line === undefined ? undefined : line.slice(0, TITLE_LIMIT);
}

async function withDeadline<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined); }, TITLE_DEADLINE_MS); });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function generatedTitle(host: TitleHost, directory: string, request: TitleRequest): Promise<string | undefined> {
  const generate = host.experimental?.generate;
  if (generate === undefined) return undefined;
  const prompt = titlePrompt(request);
  if (prompt === "") return undefined;
  const remote = async (): Promise<string | undefined> => {
    const model = await titleModel(host, directory);
    if (model === undefined) return undefined;
    const result = unwrap(await generate.text({ prompt, model }));
    return cleanTitle(isRecord(result) ? result.text : undefined);
  };
  return withDeadline(remote().catch(() => undefined));
}
