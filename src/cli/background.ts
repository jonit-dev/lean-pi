/**
 * The `pi-patty-bg-tasks` adapter: its backgrounding `bash` under either UI.
 *
 * The package overrides `bash`, and so does `pi-claude-code-ui` (`--ui compact`,
 * the default). Two things in Pi's own code follow, and neither is the
 * registration refusal the old gate assumed:
 *
 * - The resource loader reports a tool name that two extensions registered while
 *   loading as an extension error (`detectExtensionConflicts`), and Pi's CLI
 *   exits 1 on any startup error. That was the launch crash. The check runs once,
 *   over what each factory registered at load.
 * - At runtime the *first* extension in load order that owns a name wins
 *   (`ExtensionRunner.getAllRegisteredTools`). Attached after the compact UI, the
 *   package's `bash` — auto-background after 120s, `run_in_background`, the
 *   Ctrl+B hint — would load and never run.
 *
 * So the factory runs against a `Proxy` that holds its `bash` back and registers
 * it on `session_start`, after the load-time check, and the launcher attaches the
 * adapter ahead of the compact UI so it is the first owner. The compact UI's
 * bash row lives on its own, shadowed definition, so `compactUiAdapter` hands it
 * over and this `bash` wears it; under `--ui plain` it keeps Pi's own rows.
 * Every other registration — `bash_bg`, `jobs`, `job_decide`, `monitor`, Ctrl+B,
 * `/bg` — forwards untouched.
 */
import { baselineToolDefinitions, normalizeTimeoutSeconds, READ_PREFERENCE, SEARCH_PREFERENCE, YIELDED_TOOL_NAMES } from "../core/tools.js";

export { MS_TIMEOUT_THRESHOLD } from "../core/tools.js";
export const MAX_FOREGROUND_TIMEOUT_SECONDS = 300;

/** `pi-patty-bg-tasks`'s report of a command log that holds nothing yet. */
const EMPTY_LOG = "(no output yet)";

/** What a command that wrote nothing actually did. */
const NO_OUTPUT = "(no output)";

interface BackgroundToolResult {
	content?: Array<{ type?: string; text?: string }>;
}

interface BackgroundTool {
	name: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	execute?: (...args: unknown[]) => Promise<BackgroundToolResult>;
	renderCall?: unknown;
	renderResult?: unknown;
}

export interface BackgroundPi {
	registerTool(tool: BackgroundTool): void;
	on(event: "session_start", handler: () => Promise<void>): void;
}

/**
 * The package reads an empty command log as the sentinel `(no output yet)` and
 * hands that sentinel straight back: on success it is the whole result, and on a
 * non-zero exit it *is* the error message — the exit code is lost and "yet" reads
 * as still running. The exit code is not recoverable here (upstream keeps it), so
 * the report says what is true instead: a non-zero exit with nothing on it.
 */
function reportEmptyOutput(tool: BackgroundTool): BackgroundTool {
	const execute = tool.execute;
	if (execute === undefined) return tool;
	return {
		...tool,
		async execute(...args: unknown[]): Promise<BackgroundToolResult> {
			try {
				const result = await execute.apply(tool, args);
				return { ...result, content: result.content?.map((block) => (block.text === EMPTY_LOG ? { ...block, text: NO_OUTPUT } : block)) };
			} catch (error) {
				if (error instanceof Error && error.message === EMPTY_LOG) throw new Error("Command failed (non-zero exit) with no output");
				throw error;
			}
		},
	};
}

function builtinToolsDisabled(argv: readonly string[]): boolean {
	return argv.includes("--no-builtin-tools") || argv.includes("-nbt");
}

function boundForegroundTimeout(tool: BackgroundTool, argv: readonly string[]): BackgroundTool {
	const execute = tool.execute;
	if (execute === undefined) return tool;
	return {
		...tool,
		promptGuidelines: [
			...(tool.promptGuidelines ?? []).filter((guideline) => !guideline.includes("poll with an `until` loop")),
			...(builtinToolsDisabled(argv) ? [] : [SEARCH_PREFERENCE, READ_PREFERENCE]),
			"Keep foreground bash timeouts at or below 300 seconds. For long builds, CI waits, or polls, use run_in_background: true with jobs action='attach', or use monitor.",
		],
		async execute(...args: unknown[]): Promise<BackgroundToolResult> {
			const params = args[1] as { timeout?: number; run_in_background?: boolean } | undefined;
			const supplied = params?.timeout;
			const foreground = params?.run_in_background !== true;
			const timeout = foreground && typeof supplied === "number" && Number.isFinite(supplied) && supplied > 0
				? normalizeTimeoutSeconds(supplied)
				: undefined;
			if (timeout !== undefined && (timeout < 1 || timeout > MAX_FOREGROUND_TIMEOUT_SECONDS || timeout !== supplied)) {
				args[1] = { ...params, timeout: Math.max(1, Math.min(timeout, MAX_FOREGROUND_TIMEOUT_SECONDS)) };
			}
			let result: BackgroundToolResult;
			try {
				result = await execute.apply(tool, args);
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("Blocked: sleep")) {
					const blocked = error.message.split(". A fixed")[0];
					throw new Error(blocked + ". For long waits, use run_in_background: true with jobs action='attach', or use monitor.", { cause: error });
				}
				throw error;
			}
			if (timeout === undefined || timeout <= MAX_FOREGROUND_TIMEOUT_SECONDS) return result;
			return {
				...result,
				content: result.content?.map((block) => block.type === "text" && block.text && /^Process backgrounded as \S+ \(auto-backgrounded after 300s\b/.test(block.text)
					? { ...block, text: block.text + "\nForeground bash is capped at 300s. For long waits, use run_in_background: true with jobs or monitor." }
					: block),
			};
		},
	};
}

type InputHandler = (event: unknown, ctx: object) => Promise<{ action?: string } | undefined>;

/**
 * Typing while a foreground `bash` runs backgrounds it — the package keeps that.
 * It then aborts the turn and re-sends the text as a follow-up. When the re-send
 * reaches Pi before the aborted run settles, Pi queues it behind an abort it never
 * drains: the next request fails at once ("This operation was aborted") and the
 * agent sits idle with the message lost. The package's own Ctrl+B path refuses to
 * abort for this reason. Backgrounding already makes `bash` return, so the abort
 * and the re-send are dropped and the input goes back to Pi unchanged, which
 * delivers it as the steer the user typed. The handler is synchronous up to the
 * re-send, so `steering` covers exactly that call.
 */
function steerWithoutAbort(handler: InputHandler, steering: { on: boolean }): InputHandler {
	return async (event, ctx) => {
		const noAbort = new Proxy(ctx, {
			get: (target, property) => {
				if (property === "abort") return () => undefined;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		steering.on = true;
		let pending: ReturnType<InputHandler>;
		try {
			pending = handler(event, noAbort);
		} finally {
			steering.on = false;
		}
		const result = await pending;
		return result?.action === "handled" ? { action: "continue" } : result;
	};
}

export function backgroundTasksAdapter(bundled: (pi: BackgroundPi) => void, argv: readonly string[] = process.argv): (pi: BackgroundPi) => void {
	return (pi: BackgroundPi) => {
		let bash: BackgroundTool | undefined;
		const steering = { on: false };
		const proxy = new Proxy(pi, {
			get(target, property) {
				if (property === "on") {
					return (event: string, handler: InputHandler) =>
						(target.on as (event: string, handler: InputHandler) => void)(event, event === "input" ? steerWithoutAbort(handler, steering) : handler);
				}
				if (property === "sendUserMessage" && steering.on) return () => undefined;
				if (property === "registerTool") {
					return (tool: BackgroundTool) => {
						if (tool.name === "bash") {
							bash = tool;
							return;
						}
						target.registerTool(tool);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		bundled(proxy);
		pi.on("session_start", async () => {
			if (bash !== undefined) pi.registerTool({ ...boundForegroundTimeout(reportEmptyOutput(bash), argv), ...compactBashRow() });
		});
	};
}

/**
 * The compact UI's own `bash` row, handed from its adapter to this one.
 *
 * The backgrounding `bash` wins the name, and with it the row: Pi draws a tool
 * with the definition that runs, so the compact UI's row sat on a shadowed
 * definition and every command printed in full. The compact UI loads after this
 * adapter, so its row is stashed at load and picked up on `session_start`.
 */
const COMPACT_BASH_ROW = Symbol.for("leanpi:compact-bash-row");

type Row = Pick<BackgroundTool, "renderCall" | "renderResult">;

function compactBashRow(): Row | undefined {
	return (globalThis as Record<symbol, Row | undefined>)[COMPACT_BASH_ROW];
}

/**
 * The compact UI's `read`, `edit` and `write` with Pi's own prompt text.
 *
 * The package copies `promptSnippet` from `createReadTool()`, which has none, and
 * Pi lists only tools with a snippet in `<tools>`. Live Studio build-main-4 saw no
 * `edit` or `write` there and edited files through shell heredocs instead.
 */
function withPromptText(tool: BackgroundTool, argv: readonly string[]): BackgroundTool {
	// A `--no-builtin-tools` turn (Studio's plan turn) keeps them out of the prompt.
	if (builtinToolsDisabled(argv)) return tool;
	if (!YIELDED_TOOL_NAMES.includes(tool.name) || tool.promptSnippet) return tool;
	const own = baselineToolDefinitions(process.cwd()).find((definition) => definition.name === tool.name);
	return { ...tool, promptSnippet: own?.promptSnippet, promptGuidelines: own?.promptGuidelines };
}

/** Runs `pi-claude-code-ui` unchanged, keeping a copy of its `bash` row. */
export function compactUiAdapter<Pi extends { registerTool(tool: BackgroundTool): void }>(bundled: (pi: Pi) => void, argv: readonly string[] = process.argv): (pi: Pi) => void {
	return (pi: Pi) => {
		const proxy = new Proxy(pi, {
			get(target, property) {
				if (property === "registerTool") {
					return (tool: BackgroundTool) => {
						if (tool.name === "bash") (globalThis as Record<symbol, Row>)[COMPACT_BASH_ROW] = { renderCall: tool.renderCall, renderResult: tool.renderResult };
						target.registerTool(withPromptText(tool, argv));
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		bundled(proxy);
	};
}
