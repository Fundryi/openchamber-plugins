import { isDeepStrictEqual } from "node:util";

export const MATCH_BUDGET_MS = 2_000;
export const DEFAULT_HIDDEN_TOOLS: readonly string[] = ["openchamber_report", "openchamber_workflow_answer"];
const CODE_MODE_TOOL = "execute";

export interface BridgeResult { readonly text: string; readonly ok: boolean }
export type Claim = { readonly id: string } | { readonly ambiguous: true } | undefined;

interface Pending { readonly id: string; readonly tool: string; readonly args: unknown; claimed: boolean; result?: BridgeResult }
interface Turn { agent: string | undefined; tools: Readonly<Record<string, unknown>> | undefined }

export interface CallRegistry {
  turn(sessionID: string, agent: string): void;
  noteTools(sessionID: string, tools: Readonly<Record<string, unknown>> | undefined): void;
  agent(sessionID: string): string | undefined;
  allowedTools(sessionID: string, catalog: readonly string[]): readonly string[];
  add(sessionID: string, id: string, tool: string, args: unknown): void;
  claim(sessionID: string, tool: string, args: unknown, options?: { budgetMs?: number; single?: boolean; signal?: AbortSignal }): Promise<Claim>;
  finish(sessionID: string, id: string, result: BridgeResult): boolean;
  result(sessionID: string, id: string): BridgeResult | undefined;
  settle(sessionID: string, id: string): void;
  forget(sessionID: string): void;
}

export function createCallRegistry(): CallRegistry {
  const pending = new Map<string, Pending[]>();
  const turns = new Map<string, Turn>();
  const waiters = new Map<string, Set<() => void>>();
  const turnOf = (sessionID: string): Turn => {
    let turn = turns.get(sessionID);
    if (!turn) turns.set(sessionID, turn = { agent: undefined, tools: undefined });
    return turn;
  };
  const entry = (sessionID: string, id: string): Pending | undefined => pending.get(sessionID)?.find((item) => item.id === id);
  const wake = (sessionID: string): void => { for (const waiter of waiters.get(sessionID) ?? []) waiter(); };
  const take = (sessionID: string, tool: string, args: unknown, single: boolean): Claim => {
    const matches = pending.get(sessionID)?.filter((item) => !item.claimed && item.tool === tool && isDeepStrictEqual(item.args, args)) ?? [];
    if (!matches.length) return undefined;
    if (single && matches.length > 1) return { ambiguous: true };
    matches[0]!.claimed = true;
    return { id: matches[0]!.id };
  };
  return {
    turn(sessionID, agent) {
      pending.delete(sessionID);
      turnOf(sessionID).agent = agent;
    },
    noteTools(sessionID, tools) { turnOf(sessionID).tools = tools; },
    agent: (sessionID) => turns.get(sessionID)?.agent,
    allowedTools(sessionID, catalog) {
      const offered = turns.get(sessionID)?.tools;
      const known = offered === undefined ? [] : catalog.filter((name) => Object.hasOwn(offered, name));
      if (offered !== undefined && (known.length || !Object.hasOwn(offered, CODE_MODE_TOOL))) return known;
      return catalog.filter((name) => !DEFAULT_HIDDEN_TOOLS.includes(name));
    },
    add(sessionID, id, tool, args) {
      const list = pending.get(sessionID) ?? [];
      list.push({ id, tool, args, claimed: false });
      pending.set(sessionID, list);
      wake(sessionID);
    },
    claim(sessionID, tool, args, options = {}) {
      const { budgetMs = MATCH_BUDGET_MS, single = false, signal } = options;
      const found = take(sessionID, tool, args, single);
      if (found !== undefined || budgetMs <= 0) return Promise.resolve(found);
      return new Promise((resolve) => {
        const set = waiters.get(sessionID) ?? new Set();
        waiters.set(sessionID, set);
        const done = (claim: Claim): void => {
          clearTimeout(timer);
          set.delete(check);
          signal?.removeEventListener("abort", stop);
          if (!set.size) waiters.delete(sessionID);
          resolve(claim);
        };
        const check = (): void => {
          const claim = take(sessionID, tool, args, single);
          if (claim !== undefined) done(claim);
        };
        const stop = (): void => done(undefined);
        const timer = setTimeout(stop, budgetMs);
        set.add(check);
        signal?.addEventListener("abort", stop, { once: true });
      });
    },
    finish(sessionID, id, result) {
      const item = entry(sessionID, id);
      if (!item?.claimed) return false;
      item.result = result;
      return true;
    },
    result: (sessionID, id) => entry(sessionID, id)?.result,
    settle(sessionID, id) {
      const list = pending.get(sessionID)?.filter((item) => item.id !== id);
      if (list?.length) pending.set(sessionID, list);
      else pending.delete(sessionID);
    },
    forget(sessionID) {
      pending.delete(sessionID);
      turns.delete(sessionID);
    },
  };
}
