# Fork rules (Fundryi/openchamber-plugins)

Owner decision 2026-12-10: Antigravity chats get OpenChamber parity. These rules replace the parts of [`antigravity.md`](antigravity.md) they name; everything else there still holds.

## Keeping the rebase small

- Fork behaviour lives in new files: `plugins/antigravity/src/bridge/` and `plugins/antigravity/src/plugin/fork/`, tests in `plugins/antigravity/tests/fork/`. The first fork commit also added `src/plugin/acp/openchamber-mcp.ts` and `tests/acp/openchamber-mcp.test.ts`; they stay where they are.
- Upstream files get hook points of a few lines only, no refactors or moved code. On a rebase conflict, keep upstream's change and re-add the hook line. Current hook points:
  - `types.ts`: `newSession`/`resumeSession` take the owning session id; `TurnObserver.beforePrompt` takes the conversation id; `onDispatched`.
  - `acp/client.ts`: `mcpServers` from `openchamberServers` (`acp/openchamber-mcp.ts`, a fork file) in `session/new` and `session/resume`; ACP `plan` updates.
  - `acp/session.ts`: passes the session id to `newSession`/`resumeSession` and `conversation.sessionId` to `beforePrompt`; calls `onDispatched` after the prompt request is sent.
  - `language-model.ts`: `Dependencies.renderer`, the `beforeSend` conversation id, `afterSend`, and `NothingToSend` rendered as the no-input notice.
  - `setup.ts`: creates the fork and `runtime`; passes the link env to the CLI; wires `renderer`, `beforeSend` and `afterSend`; in the scoped `context` hook notes the offered tools and wraps `submittedFor` with `runtime.extend`; the `title` hook tries `generatedTitle` before `localTitle`; a deleted session is forgotten in `calls` and `runtime`; cleanup closes the link.
  - `handoff.ts`: `isForkRow` in `isTool`.
  - `tooling/plugins/antigravity.ts` (and its test): builds and checks `dist/plugin/openchamber-bridge.js`.

## OpenChamber tools (replaces "This plugin's own provider does not offer OpenChamber's agent tools to the CLI")

- The CLI gets a stdio MCP server `openchamber` (`src/bridge/main.ts`, from `acp/openchamber-mcp.ts`) that forwards calls to OpenChamber's agent-tool endpoint.
- The bridge and the extension talk over a loopback HTTP link (`fork/link.ts`): `127.0.0.1`, random port, a random bearer token per plugin instance, handed to the bridge only in its MCP `env`. It starts on the first CLI start.
- `/begin`: the extension finds the CLI's pending `call_mcp_tool` call for that session whose `ServerName` is `openchamber`, or `openchamber_<hex>` for the second and later ACP sessions of one agy process (agy renames later copies of the server, e.g. `openchamber_63affac7`; `isOpenChamberServer` in `fork/names.ts`), with the same `ToolName` and deep-equal `Arguments`, waiting up to 2 s for the ACP update (`fork/calls.ts`). The bridge posts with that tool call id as `callID`, because OpenChamber joins secret cards on session id + call id, and the chat answers with the row's call id. Identical concurrent calls take the oldest row, since their input is the same. No match: a fresh `antigravity-<uuid>`.
- Card actions (`secret.request`, `secret.run`, `secret.forget` with `saved`) need a claimed row, because a card on another id cannot be answered: without one they are refused at once, and with more than one identical candidate they are refused with "ask for one secret at a time".
- `/end`: the bridge reports OpenChamber's exact response text before it answers the CLI, so the row shows that text instead of the CLI's `MCP Tool <name>` copy. It is accepted only for a claimed (session, call id) pair, and results are kept per session; a fresh fallback id sends no `/end`.
- A new turn's renderer drops the session's pending calls and results left from earlier turns, so a cancelled turn leaves nothing behind.
- `/tools`: tool visibility fails closed. The inventory is the `tools` of the session's last `context` hook, after every plugin's hooks ran. Without `execute` in it, only the OpenChamber tools in it are shown and allowed, which can be none. With Code Mode on, `execute` is there and only the OpenChamber tools that stay direct (render, secret, workflow, image, report when granted); the others live in the Code Mode catalog. That catalog is not in `execute`'s description (a fixed text) but in the request: the system prompt's "Code Mode tools" list (`- openchamber_memory (1 tool, none shown)`), and catalog change notes that add, supersede or remove namespaces. So code mode allows the direct ones plus the listed ones; when no list can be read, the direct ones plus every tool but `openchamber_report` and `openchamber_workflow_answer`, which OpenChamber denies by default. Without an inventory (no request yet) that default applies too. When the link does not answer, `tools/list` shows that default and `tools/call` refuses. `openchamber_render` stays refused in every case.
- `secret.run` asks OpenCode's permission prompt first, the assertion OpenChamber's own tool makes (`shell`, the quoted command line, save `<program> *`; `fork/secret.ts` ports its checks), then posts. A rejection passes the user's feedback only for a typed `Tool.Error` carrying `Permission.CorrectedError`, as `permission-bridge.ts` does. The assertion has no tool `source`, because the extension does not know the assistant message id. Without the link it is refused as before.
- The CLI's MCP deadline is 180 s, absolute; progress notifications do not extend it. So a card action gets one 170 s budget across `/begin` (and the permission prompt), the POST and `/end`, and then tells the CLI to ask in text whether to show the card again.
- Pages are not offered: `openchamber_render` is left out of `tools/list`, and any `render.page` call (also through `openchamber`) is refused with a message that points to UI blocks in the reply and to `file.open` for HTML mockups. The chat draws a finished page only from the row's `state.metadata.openchamber.ok`, which a provider-run tool result cannot carry (OpenCode publishes no metadata for it), and a waiting page would hit the CLI's deadline.
- A deleted session's pending calls and offered tools are dropped (the wrapped `layer.remove` in `setup.ts`).

## Tool rows (replaces "Tool names are fixed")

- `fork/rows.ts` renders the turn. Text and reasoning work as upstream; each tool's input and result come from upstream's own renderer.
- A call to server `openchamber` (or `openchamber_<hex>`) becomes a row named after its `ToolName`, input the CLI's `Arguments`, output the bridge's text, error from `ok`. It is emitted as soon as `ServerName`, `ToolName` and `Arguments` are known, so the row exists while the call waits. An MCP call with only part of that input waits, at the latest until it ends, so it can still become an OpenChamber row.
- Every other tool is emitted when the CLI reports `in_progress` (its input is then final) and its result when it ends. OpenCode rejects a second `tool-call` for an id and a changed tool name, so a row keeps the name it started with.
- `update_steps` and ACP `plan` updates become `todowrite` rows with `{ todos: [{ content, status }] }`. OpenCode 2 has no plugin API or route that writes a session's todo list; its list is the newest `todowrite` row.
- OpenCode does not run or validate a provider-run call whose name matches a registered tool.
- `handoff.ts` rewrites these rows (provider-run, named `todowrite`, `openchamber` or `openchamber_*`) to text for other providers, like `antigravity_*` rows.

## Context: runtime messages, OpenChamber context, titles

Code: `src/plugin/fork/runtime-input.ts`, `src/plugin/fork/title.ts`. Test: `tests/fork/context.test.ts`.

### Runtime messages

- Besides the user's own messages, the CLI gets the messages after its last reply that OpenChamber and OpenCode add while it works: a `synthetic` record whose `metadata` is non-empty and has no `instruction` key (page answers, child-session results, subagent and background results, check-ins, waits, UI-block answers, Run-button notes and continuations, notices), and a `shell` record that is not `metadata.background` (the user's Run-button command), sent as command, exit code and output. Output over 10,000 characters keeps the first 2,000 and the last 8,000.
- Not sent: metadata-less synthetic records (the Hindsight plugin's `<hindsight_pages>`; agy has its own Hindsight hook), the `instruction` key (OpenCode's AGENTS.md text), background shells (the agent's own).
- Runtime messages go first in the prompt, then the user's parts. A turn started only by runtime messages prompts the CLI; the "only answers messages you send" notice stays for requests with nothing to send.
- At most once, like the outbox: right before the prompt, under a per-session lock on `globalThis` (shared by every plugin instance in the process), the plugin reads the claimed ids in `fork-handed:<sessionID>`, drops records already claimed, hands over the outbox, then writes its claims. If nothing deliverable is left (no user part, no unclaimed record), it hands over nothing and the turn ends with the no-input notice, so no empty or context-only prompt is sent. A failed outbox handover leaves the records unclaimed; a failed claim write fails the turn with `DeliveryNotRecorded`, as upstream treats a failed handover.
- Claims are pruned only for ids that are no longer after the last assistant message of the request, never by count.
- Cross-process races (two OpenCode processes on one storage) are out of scope: the lock is per process.
- The records are matched by id against the request messages, because OpenCode turns `synthetic` and non-background `shell` records into user messages with the record's id (`KP` in the OpenCode server bundle).

### OpenChamber context

- OpenCode puts the session instruction entries into the system prompt as `<context key="...">` blocks (the epoch's initial values, `InstructionState.initial`) and appends a change as a `system` message: `The context under "<key>" changed and supersedes the previous value:` plus the new block, or `... no longer applies. Disregard it.` (`session.instructions.updated`).
- The plugin reads every `openchamber.*` block from the request's system prompt and system messages in source order, the last one per key winning. A removal line counts only in a standalone system message and outside any block body. It sends them as one text part before the rest of the prompt: all of them on the first prompt of each agy conversation, afterwards only keys whose text changed, and a removal line for a dropped key.
- A fixed adapter block under key `antigravity.adapter` travels with them (`ADAPTER_TEXT` in `runtime-input.ts`). It tells agy it runs in OpenChamber, that `openchamber_render` is unavailable in this chat, to ask through a UI block at the end of the reply instead of its own `ask_question`, to show HTML mockups as project files via the `openchamber` tool's `file.open`, and that OpenChamber messages arrive as its next prompt. It never changes, so it goes out once per agy conversation. It goes out only when the request carries at least one `openchamber.*` block, so an OpenCode without OpenChamber gets nothing. It replaces a private agy hook the owner removes.
- Storage key `fork-context:<sessionID>` holds `{ conversation, blocks: { key: sha256 } }`. The conversation id is the ACP session id the prompt actually goes to, passed in from the dispatch path; a different stored id counts as a new agy conversation. The snapshot is written only after the prompt was dispatched, so a cancel before dispatch leaves the blocks eligible. A failed context read or write does not fail the turn, so context is sent at least once rather than lost.

### Titles

- The title hook asks another provider's model through `ctx.experimental.generate.text` with the title request's system text and user text, so OpenChamber's title prompt (`TITLE_SYSTEM_PROMPT`, set on the `title` agent) names the chat.
- Model choice follows OpenCode's `selectTitle` with the session provider replaced: the `title` agent's configured model; else the default model's provider's small model (families `gpt-luna`, `gemini-flash-lite`, `gemini-flash`, `claude-haiku`); else the default model.
- A title request never reaches the CLI: any choice on the `antigravity` provider, no `generate` API, an error, an empty answer or 30 s without one (one deadline around model lookup and generation together) falls back to the local title (`side-requests.ts`).
