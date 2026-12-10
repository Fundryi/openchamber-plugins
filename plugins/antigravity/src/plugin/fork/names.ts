import type { AgentUpdate } from "../types.js";

export const OPENCHAMBER_SERVER = "openchamber";
export const TODO_TOOL = "todowrite";
export const PLAN_CALL_ID = "antigravity-plan";

export function isForkRow(name: string, providerExecuted: boolean | undefined): boolean {
  return providerExecuted === true && (name === TODO_TOOL || name === OPENCHAMBER_SERVER || name.startsWith(`${OPENCHAMBER_SERVER}_`));
}

export function planUpdate(entries: unknown): AgentUpdate {
  return { kind: "tool-call", call: { toolCallId: PLAN_CALL_ID, name: "plan", rawInput: { entries } } };
}
