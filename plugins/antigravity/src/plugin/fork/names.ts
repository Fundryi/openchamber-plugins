export const OPENCHAMBER_SERVER = "openchamber";
const SERVER_NAME = /^openchamber(?:_[0-9a-f]+)?$/i;

export function isOpenChamberServer(name: unknown): boolean {
  return typeof name === "string" && SERVER_NAME.test(name);
}
export const TODO_TOOL = "todowrite";
