import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const LINK_URL_ENV = "OPENCHAMBER_ANTIGRAVITY_LINK_URL";
export const LINK_TOKEN_ENV = "OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN";
const BODY_LIMIT = 8 * 1024 * 1024;

export type LinkHandler = (route: string, body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

export interface Link {
  env(): Promise<Record<string, string>>;
  close(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export function createLink(handler: LinkHandler): Link {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  let started: Promise<{ server: Server; url: string }> | undefined;
  const start = (): Promise<{ server: Server; url: string }> => new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const reply = (status: number, value: unknown): void => {
        if (response.writableEnded) return;
        response.statusCode = status;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(value));
      };
      const given = Buffer.from(request.headers.authorization ?? "");
      if (request.method !== "POST" || given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(401, { error: "unauthorized" });
      const controller = new AbortController();
      response.on("close", () => { if (!response.writableEnded) controller.abort(); });
      void readBody(request).then(async (text) => {
        const body: unknown = JSON.parse(text);
        if (typeof body !== "object" || body === null || Array.isArray(body)) return reply(400, { error: "bad request" });
        reply(200, await handler(new URL(request.url ?? "/", "http://127.0.0.1").pathname, body as Record<string, unknown>, controller.signal));
      }).catch(() => reply(400, { error: "bad request" }));
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
  return {
    async env() {
      const { url } = await (started ??= start());
      return { [LINK_URL_ENV]: url, [LINK_TOKEN_ENV]: token };
    },
    async close() {
      const current = started;
      started = undefined;
      if (!current) return;
      const { server } = await current.catch(() => ({ server: undefined }));
      if (server) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    },
  };
}
