import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

interface AgentTool {
  readonly name: string;
  readonly description: string;
  readonly input: unknown;
  readonly execute: (...args: unknown[]) => unknown;
}

const source = process.argv[2];
if (!source) throw new Error("Usage: bun run src/bridge/refresh-tools.ts <OpenChamber agent-tool index.js>");

const added: AgentTool[] = [];
const inert: object = new Proxy(() => {}, { get: (_target, key) => key === "then" ? undefined : inert, apply: () => inert });
const ctx = new Proxy({}, {
  get: (_target, key) => key === "tool"
    ? { transform: async (build: (tools: unknown) => void) => { build({ namespace() {}, remove() {}, add(tool: AgentTool) { added.push(tool); } }); } }
    : inert,
});
const plugin = (await import(pathToFileURL(source).href)) as { default: { setup: (context: unknown) => Promise<void> } };
await plugin.default.setup(ctx).catch(() => {});

const tools = added.map((tool) => {
  const code = tool.execute.toString();
  const aliases = Object.fromEntries([...code.matchAll(/if \(args\.action === "([^"]+)"\)\s*args\.action = "([^"]+)"/g)].map((match) => [match[1], match[2]]));
  const action = [...code.matchAll(/args\.action = "([^"]+)"/g)].map((match) => match[1]).find((value) => !Object.values(aliases).includes(value));
  const booleans = /for \(const field of (\[[^\]]*\])\)\s*\{?\s*if \(args\[field\] === "true"\)/.exec(code)?.[1];
  return { name: tool.name, description: tool.description, inputSchema: tool.input, action, aliases, booleans: booleans ? JSON.parse(booleans) as string[] : [] };
});
if (tools.length === 0) throw new Error("No tools found");
const home = homedir();
await writeFile(new URL("./tools.json", import.meta.url), `${JSON.stringify(tools, (_key, value: unknown) => typeof value === "string" ? value.split(home).join("~") : value, 2)}\n`);
console.log(tools.map((tool) => tool.name).join("\n"));
process.exit(0);
