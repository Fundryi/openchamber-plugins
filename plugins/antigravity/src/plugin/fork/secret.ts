export type SecretCommand = { readonly program: string; readonly args: readonly string[]; readonly line: string } | { readonly error: string };

const hidden = (code: number): boolean => code < 32 || (code >= 127 && code <= 159) || code === 1564
  || (code >= 8203 && code <= 8207) || (code >= 8232 && code <= 8238) || (code >= 8288 && code <= 8297) || code === 65279;

const visible = (value: string): string => Array.from(value, (char) => {
  const code = char.codePointAt(0) ?? 0;
  return hidden(code) ? `\\u{${code.toString(16).toUpperCase().padStart(4, "0")}}` : char;
}).join("");

const word = (value: string): string => /^[A-Za-z0-9_/.,:=@%+-]+$/.test(value) ? value : `'${visible(value).replaceAll("'", "'\\''")}'`;

export function secretCommand(input: unknown): SecretCommand {
  const fields = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const program = typeof fields.program === "string" ? fields.program.trim() : "";
  if (!program) return { error: 'program is required: the executable to run, by name on PATH or by absolute path. It runs without a shell; for a script pass program "sh" (or "bash") with args ["-c", "<script>"]' };
  const args = fields.args === undefined ? [] : fields.args;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return { error: "args must be an array of strings" };
  if (args.length > 64) return { error: `args has ${args.length} entries; the limit is 64` };
  const length = program.length + args.reduce((total: number, arg: string) => total + arg.length + 1, 0);
  if (length > 32_000) return { error: `The command is ${length} characters; the limit is 32000. Put a long script in a file and run that` };
  return { program, args, line: [program, ...args].map(word).join(" ") };
}
