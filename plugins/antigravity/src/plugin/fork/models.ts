const PICKER_NAMES: Readonly<Record<string, string>> = {
  "gemini-pro-orchestrator-neon": "Orchestrator: Neon plans, Hydrogen executes",
  "gemini-pro-orchestrator": "Orchestrator: Carbon plans, Hydrogen executes",
};

export function pickerName(modelID: string): string | undefined {
  return PICKER_NAMES[modelID];
}
