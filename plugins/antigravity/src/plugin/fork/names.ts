import type { AgentUpdate } from "../types.js";

export const OPENCHAMBER_SERVER = "openchamber";
const SERVER_NAME = /^openchamber(?:_[0-9a-f]+)?$/i;

export function isOpenChamberServer(name: unknown): boolean {
  return typeof name === "string" && SERVER_NAME.test(name);
}
export const TODO_TOOL = "todowrite";
export const PLAN_CALL_ID = "antigravity-plan";

export function isForkRow(name: string): boolean {
  return name === TODO_TOOL || name === OPENCHAMBER_SERVER || name.startsWith(`${OPENCHAMBER_SERVER}_`);
}

export function planUpdate(entries: unknown): AgentUpdate {
  return { kind: "tool-call", call: { toolCallId: PLAN_CALL_ID, name: "plan", rawInput: { entries } } };
}
