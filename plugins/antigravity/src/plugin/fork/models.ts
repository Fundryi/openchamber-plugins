const PICKER_NAMES: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Gemini 4 Neon (flagship)",
  "gemini-4-carbon": "Gemini 4 Carbon (frontier)",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen (fast, every plan)",
  "gemini-helium": "Gemini Helium",
  "gemini-pro-orchestrator-neon": "Orchestrator: Neon plans, Hydrogen executes",
  "gemini-pro-orchestrator": "Orchestrator: Carbon plans, Hydrogen executes",
};

export function pickerName(modelID: string): string | undefined {
  return PICKER_NAMES[modelID];
}
