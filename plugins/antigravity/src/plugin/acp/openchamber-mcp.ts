import type { McpServerStdio } from "@agentclientprotocol/sdk";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BRIDGE_FILE = "openchamber-bridge.js";

export interface BridgeRuntime {
  readonly execPath: string;
  readonly versions: Readonly<Record<string, string | undefined>>;
  readonly bridgePath: string;
}

const defaultRuntime = (): BridgeRuntime => ({
  execPath: process.execPath,
  versions: process.versions,
  bridgePath: join(dirname(fileURLToPath(import.meta.url)), BRIDGE_FILE),
});

export function openchamberServers(env: Readonly<Record<string, string | undefined>>, sessionID: string | undefined, runtime: BridgeRuntime = defaultRuntime()): McpServerStdio[] {
  const url = env.OPENCHAMBER_AGENT_TOOL_URL;
  const token = env.OPENCHAMBER_AGENT_TOOL_TOKEN;
  if (!url || !token || !sessionID) return [];
  const electron = runtime.versions.electron !== undefined;
  const command = electron || runtime.versions.bun === undefined ? runtime.execPath : "node";
  const values: Record<string, string | undefined> = {
    OPENCHAMBER_AGENT_TOOL_URL: url,
    OPENCHAMBER_AGENT_TOOL_TOKEN: token,
    OPENCHAMBER_SESSION_ID: sessionID,
    OPENCHAMBER_ANTIGRAVITY_LINK_URL: env.OPENCHAMBER_ANTIGRAVITY_LINK_URL,
    OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN: env.OPENCHAMBER_ANTIGRAVITY_LINK_TOKEN,
    ELECTRON_RUN_AS_NODE: electron ? "1" : undefined,
    SystemRoot: env.SystemRoot,
  };
  const entries = Object.entries(values).flatMap(([name, value]) => value === undefined ? [] : [{ name, value }]);
  return [{ name: "openchamber", command, args: [runtime.bridgePath], env: entries }];
}
