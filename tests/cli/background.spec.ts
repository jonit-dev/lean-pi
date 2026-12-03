/**
 * PRD-052 AC-4 — what the backgrounded shell says about a command that produced
 * no output.
 *
 * `pi-patty-bg-tasks` reads an empty command log as the sentinel `(no output yet)`
 * and hands that sentinel back as the result: on success it is the whole result,
 * and on a non-zero exit it *is* the error message, so the exit code was lost and
 * "yet" read as still running. LeanPi's adapter owns the registration, so it is
 * where the report is corrected — upstream is untouched, and the exit code stays
 * upstream's to keep.
 *
 * The tool is the real bundled one, not a stand-in: the sentinel comes from the
 * package's log reader, and a fake `execute` would prove nothing about it.
 */
import { initTheme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { backgroundTasksAdapter, compactUiAdapter, type BackgroundPi } from "../../src/cli/background.js";
import { baselineToolDefinitions, EDIT_PREFERENCE } from "../../src/core/tools.js";

type BundledTool = {
	name: string;
	promptGuidelines?: string[];
	execute?: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ content?: Array<{ type?: string; text?: string }> }>;
};

const SESSION = { cwd: process.cwd(), hasUI: false, ui: {} };

/** The real package's `bash`, through the adapter that attaches it. */
async function bundledBash(argv: readonly string[] = process.argv): Promise<BundledTool> {
	const bundled = (await import("pi-patty-bg-tasks/index.ts")).default as unknown as (pi: BackgroundPi) => void;
	const tools: BundledTool[] = [];
	const starts: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const raw: Record<string, unknown> = {
		registerTool: (tool: BundledTool) => void tools.push(tool),
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => event === "session_start" && starts.push(handler),
	};
	const pi = new Proxy(raw, { get: (target, key: string) => target[key] ?? (() => undefined) });
	backgroundTasksAdapter(bundled, argv)(pi as unknown as BackgroundPi);
	for (const start of starts) await start({}, { sessionManager: { getEntries: () => [] } });
	const bash = tools.find((tool) => tool.name === "bash");
	if (bash?.execute === undefined) throw new Error("the adapter registered no bash tool with an execute");
	return bash;
}

describe("foreground bash timeouts", () => {
	it.each([
		[4200, false, 300, true],
		[2_400_000, false, 300, true],
		[60_000, false, 60, false],
		[4200, true, 4200, false],
		[2_400_000, true, 2_400_000, false],
		[0, false, 0, false],
		[undefined, false, undefined, false],
	])("forwards %s with run_in_background=%s as %s", async (timeout, background, expected, hinted) => {
		const upstream = vi.fn(async (_id, _params) => ({ content: [{ type: "text", text: "Process backgrounded as b1 (auto-backgrounded after 300s; still running)" }] }));
		const tools: BundledTool[] = [];
		const starts: Array<() => Promise<void>> = [];
		backgroundTasksAdapter((pi) => pi.registerTool({ name: "bash", execute: upstream }))({
			registerTool: (tool) => void tools.push(tool as BundledTool),
			on: (_event, start) => void starts.push(start),
		});
		await starts[0]!();
		const params = { command: "true", run_in_background: background, ...(timeout === undefined ? {} : { timeout }) };
		const result = await tools[0]!.execute!("call", params, undefined, undefined, SESSION);
		expect(upstream.mock.calls[0]?.[1]).toStrictEqual(expected === undefined ? params : { ...params, timeout: expected });
		expect(result.content?.[0]?.text?.includes("run_in_background: true")).toBe(hinted);
	});
	it("guides long waits in both the tool prompt and a real blocked-sleep error", async () => {
		const bash = await bundledBash();
		expect(bash.promptGuidelines?.join(" ")).toContain("300 seconds");
		expect(bash.promptGuidelines?.join(" ")).not.toContain("poll with an `until` loop");
		await expect(bash.execute!("blocked", { command: "sleep 5" }, undefined, undefined, SESSION))
			.rejects.toThrow(/Blocked: sleep 5.*run_in_background: true/);
	});

});

describe("a command with no output (AC-4)", () => {
	it("fails with a message, and succeeds with none of the sentinel", async () => {
		const bash = await bundledBash();
		// `sh -c 'exit 3'` exits non-zero and writes nothing: exactly the shape the
		// operator met as `isError` text `(no output yet)`.
		const failed = await bash
			.execute!("call-1", { command: "sh -c 'exit 3'" }, undefined, undefined, SESSION)
			.then(() => undefined, (error: Error) => error.message);
		expect(failed).toBe("Command failed (non-zero exit) with no output");

		const done = await bash.execute!("call-2", { command: "true" }, undefined, undefined, SESSION);
		expect(done.content?.map((block) => block.text)).toEqual(["(no output)"]);
	}, 30_000);
});

/**
 * The backgrounding `bash` wins the name, so under the compact UI it used to
 * render with Pi's own row: every command printed in full, wrapped over half the
 * screen. The compact UI's `bash` row — one headline, script behind Ctrl+O — is
 * handed to it instead, through the compact UI's adapter.
 */
describe("the backgrounding bash under the compact UI", () => {
	it("renders the compact UI's one-line row, not the full command", async () => {
		initTheme("dark");
		const tools: Array<{ name: string; renderCall?: (...args: unknown[]) => { render(width: number): string[] } }> = [];
		const starts: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
		const raw: Record<string, unknown> = {
			registerTool: (tool: (typeof tools)[number]) => void tools.push(tool),
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => event === "session_start" && starts.push(handler),
			getAllTools: () => [],
		};
		const pi = new Proxy(raw, { get: (target, key: string) => target[key] ?? (() => undefined) });
		// Launch order: the background adapter ahead of the compact UI.
		const background = (await import("pi-patty-bg-tasks/index.ts")).default as unknown as (pi: BackgroundPi) => void;
		backgroundTasksAdapter(background)(pi as unknown as BackgroundPi);
		const compact = (await import("pi-claude-code-ui/extensions/index.ts")).default as unknown as (pi: unknown) => void;
		compactUiAdapter(compact)(pi);
		for (const start of starts) await start({}, { sessionManager: { getEntries: () => [] } });

		// The runtime owner is the first `bash` registered after load: the adapter's.
		const bash = tools.filter((tool) => tool.name === "bash").at(-1);
		const tail = "for w in a b c d e f g; do echo $w; done";
		const command = `cd /tmp && gh pr list --state open --json number,mergeStateStatus --limit 50 --jq '.[] | .number' | sort -n; echo "=== branches ==="; ${"x ".repeat(120)}${tail}`;
		const theme = { fg: (_key: string, text: string) => text, bg: (_key: string, text: string) => text, bold: (text: string) => text };
		const row = bash!.renderCall!({ command }, theme, { lastComponent: undefined, state: {}, argsComplete: true, expanded: false, cwd: "/tmp", toolCallId: "call-1", args: { command } });
		const text = row.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		expect(text).toContain("Bash");
		expect(text).not.toContain(command);
		expect(text.split("\n").filter((line) => line.trim() !== "")).toHaveLength(1);
	}, 30_000);
});

/**
 * Typing while a foreground `bash` runs moves it to the background. The package
 * then aborted the turn and re-sent the text as a follow-up; when that follow-up
 * reached Pi before the aborted run settled, Pi queued it behind an abort it never
 * drains, and the agent sat idle with the message lost (46 mined sessions: the
 * next request failed in 0 ms with "This operation was aborted"). The adapter
 * keeps the backgrounding and hands the typed text back to Pi as-is, so Pi
 * delivers it as the steer the user sent, after the "backgrounded" result.
 */
describe("typing while a foreground bash runs", () => {
	it("backgrounds the command without aborting the turn or re-sending the text", async () => {
		const bundled = (await import("pi-patty-bg-tasks/index.ts")).default as unknown as (pi: BackgroundPi) => void;
		const tools: BundledTool[] = [];
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>> = {};
		const resent: unknown[] = [];
		const raw: Record<string, unknown> = {
			registerTool: (tool: BundledTool) => void tools.push(tool),
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => void (handlers[event] ??= []).push(handler),
			sendUserMessage: (...args: unknown[]) => void resent.push(args),
		};
		const pi = new Proxy(raw, { get: (target, key: string) => target[key] ?? (() => undefined) });
		backgroundTasksAdapter(bundled)(pi as unknown as BackgroundPi);
		for (const start of handlers.session_start ?? []) await start({}, { sessionManager: { getEntries: () => [] } });
		const bash = tools.filter((tool) => tool.name === "bash").at(-1)!;

		let aborted = false;
		const theme = { fg: (_key: string, text: string) => text, bold: (text: string) => text };
		const ui = new Proxy({ theme } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (() => undefined) });
		const ctx = { cwd: process.cwd(), hasUI: true, ui, abort: () => void (aborted = true), isIdle: () => false, hasPendingMessages: () => false };
		const running = bash.execute!("call-1", { command: "node -e \"setTimeout(() => {}, 30000)\"" }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 2_500));

		const results = await Promise.all((handlers.input ?? []).map((handler) => handler({ text: "ETA?", source: "interactive" }, ctx)));
		const result = await running;

		expect(result.content?.[0]?.text).toMatch(/^Process backgrounded as /);
		expect(aborted).toBe(false);
		expect(resent).toEqual([]);
		expect(results).toEqual([{ action: "continue" }]);
		const pid = /PID: (\d+)/.exec(result.content?.[0]?.text ?? "")?.[1];
		if (pid) process.kill(-Number(pid), "SIGTERM");
	}, 30_000);
});

/**
 * Live Studio build-main-1..4: `<tools>` listed `bash`, `search`, `execute`… but
 * not `read`, `edit` or `write`. The compact UI registers those three with the
 * snippet of `createReadTool()`, which has none, and Pi lists only tools with a
 * snippet, so the model took `edit` for missing and wrote files through heredocs.
 */
describe("the compact UI's read, edit and write in the system prompt", () => {
	async function prompt(argv: string[]): Promise<string> {
		const { buildSystemPrompt } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js");
		const tools: Array<{ name: string; promptSnippet?: string; promptGuidelines?: string[] }> = [];
		const raw: Record<string, unknown> = { registerTool: (tool: (typeof tools)[number]) => void tools.push(tool) };
		const pi = new Proxy(raw, { get: (target, key: string) => target[key] ?? (() => undefined) });
		const compact = (await import("pi-claude-code-ui/extensions/index.ts")).default as unknown as (pi: unknown) => void;
		compactUiAdapter(compact, argv)(pi);
		const named = tools.filter((tool) => ["read", "edit", "write", "bash"].includes(tool.name));
		return buildSystemPrompt({
			cwd: "/tmp",
			selectedTools: named.map((tool) => tool.name),
			toolSnippets: Object.fromEntries(named.filter((tool) => tool.promptSnippet).map((tool) => [tool.name, tool.promptSnippet])),
			toolGuidelines: Object.fromEntries(named.map((tool) => [tool.name, tool.promptGuidelines ?? []])),
		}) as string;
	}

	it("lists them in <tools> and asks for edit and write over shell edits", async () => {
		const text = await prompt(["--print"]);
		const tools = text.match(/<tools>[\s\S]*?<\/tools>/)![0];
		for (const name of ["read", "edit", "write"]) expect(tools).toMatch(new RegExp(`^- ${name}: `, "m"));
		expect(text).toContain(EDIT_PREFERENCE);
	}, 30_000);

	it("leaves them out under --no-builtin-tools", async () => {
		const text = await prompt(["--print", "--no-builtin-tools"]);
		const tools = text.match(/<tools>[\s\S]*?<\/tools>/)![0];
		for (const name of ["read", "edit", "write"]) expect(tools).not.toMatch(new RegExp(`^- ${name}: `, "m"));
		expect(text).not.toContain(EDIT_PREFERENCE);
	}, 30_000);
});

it("steers routine file reads and searches toward dedicated tools in both UIs", async () => {
	const baseline = baselineToolDefinitions(process.cwd());
	expect(baseline.find(({ name }) => name === "read")?.promptGuidelines?.join(" ")).toContain("read");
	expect(baseline.find(({ name }) => name === "search")?.promptGuidelines?.join(" ")).toContain("search");
	const bash = await bundledBash();
	expect(bash.promptGuidelines?.join(" ")).toContain("Use search to find text");
	expect(bash.promptGuidelines?.join(" ")).toContain("Use read to inspect files");
});

it("keeps unavailable read and search tools out of bash guidance in no-builtin-tools turns", async () => {
	const bash = await bundledBash(["--print", "-nbt"]);
	expect(bash.promptGuidelines?.join(" ")).not.toContain("Use search to find text");
	expect(bash.promptGuidelines?.join(" ")).not.toContain("Use read to inspect files");
});
