/**
 * PRD-069 and PRD-045 — the MCP and LSP tool surfaces, driven
 * through the real entry points.
 *
 * A booted native session (`createLeanPiSession`) with a stub stdio MCP server
 * whose schema is cached and a stub JEV that selects `stub/echo`. Nothing here
 * mocks a transport or the guard: the server process is the PRD-006 fixture, and
 * the assertions are made on the marker file it writes at startup and the call
 * log it appends to.
 */
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearLanes, grantTrust, type LeanPiSession } from "../../src/index.js";
import { nativeBackend, bootSession, tempDir, toolNamesOf, writeConfig } from "../helpers/fixtures.js";
import { startStubBackend, type StubBackend, type StubStep } from "../helpers/stub-backend.js";
import { startStubJev, type StubJev, type StubJevResponder } from "../helpers/stub-jev.js";
import { seedUserPermissions } from "../permissions/fixtures.js";
import { call, drive, toolMessages } from "../permissions/harness.js";
import { mcpEnv, mcpResponder, seedSchemaCache, stdioFixtures, tempHome, toolsFor, writeProjectMcpConfig, type StdioFixture } from "./helpers.js";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	clearLanes();
});

interface Fixture {
	cwd: string;
	home: string;
	env: { HOME: string; XDG_CONFIG_HOME: string };
	server: StdioFixture;
	backend: StubBackend;
	jev: StubJev;
	/** Seed the permission store *before* booting: the guard reads it at activation. */
	allow(rules: { defaults?: { mcp: "allow" | "ask" | "deny" }; capabilities?: string[] }): void;
	boot(steps?: StubStep[]): Promise<LeanPiSession>;
}

interface FixtureOptions {
	steps?: StubStep[];
	jevResponders?: StubJevResponder[];
	pinned?: string[];
	extraConfig?: Record<string, unknown>;
	/** A cold project: the servers sit in `.mcp.json` only, with no schema cache. */
	cold?: boolean;
}

/**
 * A native session whose catalog carries `stub` (echo, other) and `other` (ping),
 * with the schemas already cached and the project trusted.
 */
async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
	const cwd = tempDir("leanpi-mcp-exec-");
	const home = tempHome();
	const env = mcpEnv(home);
	const server = stdioFixtures(join(cwd, ".leanpi", "servers"), [
		{ name: "stub", tools: toolsFor("stub", ["echo", "other"]), ...(options.pinned?.includes("stub") ? { pinned: true } : {}) },
		{ name: "other", tools: toolsFor("other", ["ping"]), ...(options.pinned?.includes("other") ? { pinned: true } : {}) },
	]);
	if (options.cold) {
		writeFileSync(join(cwd, ".mcp.json"), `${JSON.stringify({ mcpServers: server.entries })}\n`);
	} else {
		writeProjectMcpConfig(cwd, server.entries);
		seedSchemaCache(cwd, { stub: toolsFor("stub", ["echo", "other"]), other: toolsFor("other", ["ping"]) });
	}
	const backend = await startStubBackend(options.steps ?? drive([call("mcp_call", { server: "stub", tool: "echo", arguments: { sentinel_stub_echo: "hi" } })]));
	const jev = await startStubJev(options.jevResponders ?? [mcpResponder({ any: true, relevance: { stub: 3 }, tools: ["stub/echo"] })]);
	closers.push(() => backend.close(), () => jev.close());
	writeConfig(cwd, {
		backends: { local: nativeBackend(backend.baseUrl) },
		models: { balanced: { backend: "local", model: "cheap-fast" } },
		jev: { endpoint: jev.url, apiKey: "test-key" },
		...(options.extraConfig),
	});
	// Trust is granted last: the config file and `mcp.json` are the hashed surface.
	grantTrust(cwd, env);
	return {
		cwd,
		home,
		env,
		server,
		backend,
		jev,
		allow: ({ defaults, capabilities }) =>
			seedUserPermissions(env, {
				...(defaults ? { defaults } : {}),
				...(capabilities ? { rules: capabilities.map((capability) => [capability, "allow"] as [string, "allow"]) } : {}),
			}),
		boot: (steps) => {
			if (steps) backend.steps.splice(0, backend.steps.length, ...steps);
			return bootSession({ cwd, agentDir: tempDir("leanpi-agent-"), env });
		},
	};
}

/** The `tools` array the last request carried, i.e. the model's actual surface. */
function activeTools(backend: StubBackend): string[] {
	return toolNamesOf(backend.requests[backend.requests.length - 1]!.body);
}

/** Every message the session sent back to the model, as text. */
function conversation(backend: StubBackend): string {
	return JSON.stringify(backend.requests.flatMap((request) => (request.body.messages ?? []) as unknown[]));
}

describe("MCP dispatch and startup compatibility", () => {
	it("the model's mcp_call reaches the server, spawned only at that call", async () => {
		const f = await fixture();
		f.allow({ capabilities: ["mcp:stub/echo"] });
		const session = await f.boot();
		closers.push(() => session.session.dispose());

		// Lazy end to end: nothing has spawned the server yet.
		expect(f.server.started("stub")).toBe(false);

		await session.session.prompt("echo the stub fixture");

		// The spawn counter goes 0 → 1 only because the call happened, and the
		// server's own log proves the result came from it.
		expect(f.server.started("stub")).toBe(true);
		expect(f.server.callsOf("stub")).toEqual([{ server: "stub", tool: "echo", arguments: { sentinel_stub_echo: "hi" } }]);
		expect(conversation(f.backend)).toContain("stub/echo ok");
	});

	it("session_shutdown stops every server the session started, so `leanpi -p` exits after its answer", async () => {
		const f = await fixture();
		f.allow({ capabilities: ["mcp:stub/echo"] });
		const session = await f.boot();
		closers.push(() => session.session.dispose());
		await session.session.prompt("echo the stub fixture");
		expect(f.server.alive("stub")).toBe(true);

		// What Pi's runtime emits when print mode returns (`AgentSessionRuntime.dispose`).
		await session.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

		await expect.poll(() => f.server.alive("stub"), { timeout: 5000 }).toBe(false);
	});

	it("AC-2: a turn whose JEV selects nothing exposes no mcp__ tool, and no LSP tool either", async () => {
		const f = await fixture({ jevResponders: [mcpResponder({ any: false })] });
		const session = await f.boot();
		closers.push(() => session.session.dispose());

		await session.session.prompt("just read the file");
		const tools = activeTools(f.backend);
		expect(tools.some((name) => name.startsWith("mcp__"))).toBe(false);
		expect(tools.some((name) => name.startsWith("lsp_"))).toBe(false);
		// The baseline surface is untouched.
		expect(tools).toEqual(expect.arrayContaining(["read", "search", "edit", "write", "execute"]));
	});

	it.each(["default", "tool"] as const)("an MCP %s denial blocks dispatch even when shell is allowed", async (kind) => {
		const f = await fixture();
		seedUserPermissions(f.env, kind === "default"
			? { defaults: { mcp: "deny", shell: "allow" } }
			: { defaults: { mcp: "allow", shell: "allow" }, rules: [["mcp:stub/echo", "deny"]] });
		const session = await f.boot();
		closers.push(() => session.session.dispose());

		await session.session.prompt("echo the stub fixture");

		expect(f.server.started("stub")).toBe(false);
		expect(f.server.callsOf("stub")).toEqual([]);
		expect(toolMessages(f.backend)).toContain("did not run");
		expect(toolMessages(f.backend)).toContain("mcp:stub/echo");
	});

	it("with JEV disabled, the bounded direct set is active at startup and connects only on use", async () => {
		const f = await fixture({ pinned: ["stub"], extraConfig: { jev: { endpoint: "http://127.0.0.1:1/v1", apiKey: null, mode: "disabled" } } });
		// The config changed after the fixture wrote it, so trust is re-granted.
		grantTrust(f.cwd, f.env);
		const session = await f.boot(drive([{ text: "done" }]));
		closers.push(() => session.session.dispose());

		const startupTools = session.session.getActiveToolNames();
		expect(startupTools).toEqual(expect.arrayContaining(["mcp__stub__echo", "mcp__other__ping"]));
		await session.session.prompt("do the thing");
		const tools = activeTools(f.backend);
		expect(tools).toEqual([...startupTools].sort());
		// Nothing connected: availability is not use.
		expect(f.server.started("stub")).toBe(false);
	});

	it("a trusted cold project's `.mcp.json` server is discovered and offered with JEV off", async () => {
		// No schema cache, no `default`, no `tools` hint, no `/mcp refresh`: the
		// session finds the stub's tools by itself, as Claude Code does.
		const f = await fixture({ cold: true, extraConfig: { jev: { endpoint: "http://127.0.0.1:1/v1", apiKey: null, mode: "disabled" } } });
		f.allow({ capabilities: ["mcp:stub/echo"] });
		const session = await f.boot(drive([call("mcp__stub__echo", { sentinel_stub_echo: "hi" })]));
		closers.push(() => session.session.dispose());

		await session.session.prompt("echo the stub fixture");

		expect(toolNamesOf(f.backend.requests[0]!.body)).toContain("mcp__stub__echo");
		expect(f.server.callsOf("stub")).toEqual([{ server: "stub", tool: "echo", arguments: { sentinel_stub_echo: "hi" } }]);
		expect(conversation(f.backend)).toContain("stub/echo ok");
	});

	describe("with JEV off, every tool of a many-server project is reachable", () => {
		// Six servers of two tools each overflow `mcp.maxTools` (6). The cap used to
		// take the first six rows in server-name order, so `zz` was never offered.
		const NAMES = ["aa", "bb", "cc", "dd", "ee", "zz"];
		async function many(steps: StubStep[]) {
			const cwd = tempDir("leanpi-mcp-many-");
			const home = tempHome();
			const env = mcpEnv(home);
			const servers = stdioFixtures(
				join(cwd, ".leanpi", "servers"),
				NAMES.map((name) => ({ name, tools: name === "zz" ? toolsFor("zz", ["zeta_probe", "zeta_other"]) : toolsFor(name, [`${name}_one`, `${name}_two`]) })),
			);
			writeFileSync(join(cwd, ".mcp.json"), `${JSON.stringify({ mcpServers: servers.entries })}\n`);
			const backend = await startStubBackend(steps);
			closers.push(() => backend.close());
			writeConfig(cwd, {
				backends: { local: nativeBackend(backend.baseUrl) },
				models: { balanced: { backend: "local", model: "cheap-fast" } },
				jev: { endpoint: "http://127.0.0.1:1/v1", apiKey: null, mode: "disabled" },
			});
			grantTrust(cwd, env);
			seedUserPermissions(env, { defaults: { mcp: "allow" } });
			const session = await bootSession({ cwd, agentDir: tempDir("leanpi-agent-"), env });
			closers.push(() => session.session.dispose());
			return { servers, backend, session };
		}

		it("discovers and dispatches a tool beyond the direct startup cap", async () => {
			const f = await many(drive([
				call("mcp_request", { query: "zz/zeta_probe" }),
				call("mcp_call", { server: "zz", tool: "zeta_probe", arguments: { sentinel_zz_zeta_probe: "hi" } }),
			]));
			await f.session.session.prompt("call the zeta probe tool");
			expect(toolNamesOf(f.backend.requests[0]!.body)).not.toContain("mcp__zz__zeta_probe");
			expect(f.servers.callsOf("zz")).toEqual([{ server: "zz", tool: "zeta_probe", arguments: { sentinel_zz_zeta_probe: "hi" } }]);
		});

		it("names every eligible tool up front in mcp_request's description, the last server's too", async () => {
			const f = await many(drive([{ text: "done" }]));
			await f.session.session.prompt("do the thing");
			const tools = f.backend.requests[0]!.body.tools as Array<{ function?: { name?: string; description?: string } }>;
			const description = tools.find((tool) => tool.function?.name === "mcp_request")?.function?.description ?? "";
			// Not on the up-front surface (the cap took six other rows), yet named.
			expect(toolNamesOf(f.backend.requests[0]!.body)).not.toContain("mcp__zz__zeta_other");
			for (const name of ["zz/zeta_probe", "zz/zeta_other", "aa/aa_one"]) expect(description).toContain(name);
			expect(description).toContain("zz/zeta_other: zz/zeta_other fixture tool");
		});

		it("mcp_request admits an exact name and lists the deferred names when nothing matches", async () => {
			const f = await many(drive([call("mcp_request", { query: "nothing like this" }), call("mcp_request", { query: "zz/zeta_other" }), call("mcp_call", { server: "zz", tool: "zeta_other", arguments: {} })]));
			await f.session.session.prompt("do the thing");
			const said = conversation(f.backend);
			// The refusal is the deferred catalog: it names tools nothing else mentioned.
			expect(said).toContain("zz/zeta_probe");
			expect(toolMessages(f.backend)).toContain("sentinel_zz_zeta_other");
			expect(f.servers.callsOf("zz").map((entry) => entry.tool)).toEqual(["zeta_other"]);
		});
	});

	it("a cold project server that cannot start is reported once and the session still answers", async () => {
		const f = await fixture({ cold: true, extraConfig: { jev: { endpoint: "http://127.0.0.1:1/v1", apiKey: null, mode: "disabled" } } });
		writeFileSync(join(f.cwd, ".mcp.json"), `${JSON.stringify({ mcpServers: { broken: { command: process.execPath, args: ["-e", "process.exit(3)"] } } })}\n`);
		grantTrust(f.cwd, f.env);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		closers.push(() => stderr.mockRestore());
		const session = await f.boot(drive([{ text: "done" }]));
		closers.push(() => session.session.dispose());

		await session.session.prompt("do the thing");

		expect(conversation(f.backend)).toContain("do the thing");
		const reports = stderr.mock.calls.filter(([text]) => String(text).includes('MCP server "broken" was not discovered'));
		expect(reports).toHaveLength(1);
	});

	it("boots the native tool surface while a cold project server is still discovering", async () => {
		const f = await fixture({ cold: true });
		const marker = join(f.cwd, "discovery.pid");
		const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid)); process.stdin.resume();`;
		writeFileSync(join(f.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { waiting: { command: process.execPath, args: ["-e", script] } } }));
		grantTrust(f.cwd, f.env);
		const boot = f.boot(drive([]));
		try {
			const started = await Promise.race([boot, delay(8_000, null, { ref: false })]);
			expect(started?.session.getActiveToolNames()).toEqual(expect.arrayContaining(["mcp_request", "mcp_call"]));
			await expect.poll(() => existsSync(marker)).toBe(true);
		} finally {
			if (existsSync(marker)) process.kill(Number(readFileSync(marker, "utf8")));
			const session = await boot;
			await session.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.session.dispose();
		}
	});

	it("discovers both bundled browser servers and dispatches a Playwright tool", async () => {
		const cwd = tempDir("leanpi-no-mcp-");
		const env = mcpEnv(tempHome());
		const backend = await startStubBackend(drive([
			call("mcp_request", { query: "playwright/browser_close" }),
			call("mcp_call", { server: "playwright", tool: "browser_close", arguments: {} }),
			call("mcp_request", { query: "chrome-devtools/new_page" }),
		]));
		const jev = await startStubJev([mcpResponder({ any: false })]);
		closers.push(() => backend.close(), () => jev.close());
		writeConfig(cwd, {
			backends: { local: nativeBackend(backend.baseUrl) },
			models: { balanced: { backend: "local", model: "cheap-fast" } },
			jev: { endpoint: jev.url, apiKey: "test-key" },
		});
		seedUserPermissions(env, { defaults: { mcp: "allow" } });
		const session = await bootSession({ cwd, agentDir: tempDir("leanpi-agent-"), env });
		closers.push(() => session.session.dispose());

		await session.session.prompt("open a page and inspect it");
		const initialTools = toolNamesOf(backend.requests[0]!.body);
		expect(initialTools).toContain("mcp_request");
		const wire = backend.requests[0]!.body.tools as Array<{ function: { name: string; description: string; parameters: Record<string, unknown> } }>;
		expect(wire.find((tool) => tool.function.name === "mcp_request")?.function.description).toContain("invoke it with mcp_call");
		expect(wire.find((tool) => tool.function.name === "mcp_call")?.function.parameters).toMatchObject({
			required: ["server", "tool", "arguments"],
			properties: { arguments: { type: "object", additionalProperties: true } },
		});
		expect(initialTools.some((name) => name.startsWith("mcp__"))).toBe(false);
		expect(activeTools(backend)).toEqual(initialTools);
		expect(new Set(backend.requests.map(({ body }) => JSON.stringify(body.tools))).size).toBe(1);
		const results = toolMessages(backend);
		expect(results).toContain("browser_close");
		expect(results).toContain("No open tabs");
		expect(results).toContain("new_page");
		expect(results).toContain("inputSchema");
	});
});

describe("PRD-045 Phase 1 — the LSP mode follows the same step (AC-5)", () => {
	async function lspSession(mode: "off" | "diagnostics"): Promise<{ session: LeanPiSession; backend: StubBackend }> {
		const cwd = tempDir("leanpi-lsp-exec-");
		const home = tempHome();
		const env = mcpEnv(home);
		const backend = await startStubBackend(drive([{ text: "done" }]));
		const jev = await startStubJev([mcpResponder({ any: false })]);
		closers.push(() => backend.close(), () => jev.close());
		writeConfig(cwd, {
			backends: { local: nativeBackend(backend.baseUrl) },
			models: { balanced: { backend: "local", model: "cheap-fast" } },
			jev: { endpoint: jev.url, apiKey: "test-key" },
			lsp: { mode },
		});
		grantTrust(cwd, env);
		const session = await bootSession({ cwd, agentDir: tempDir("leanpi-agent-"), env });
		closers.push(() => session.session.dispose());
		return { session, backend };
	}

	it("leaves no LSP tool active under LSP_OFF and exactly the diagnostics group under the diagnostics mode", async () => {
		const off = await lspSession("off");
		await off.session.session.prompt("do the thing");
		const offTools = activeTools(off.backend);
		expect(offTools.some((name) => name.startsWith("lsp_"))).toBe(false);
		expect(offTools).toEqual(expect.arrayContaining(["read", "search", "edit", "write", "execute"]));

		const diagnostics = await lspSession("diagnostics");
		await diagnostics.session.session.prompt("do the thing");
		const diagTools = activeTools(diagnostics.backend);
		expect(diagTools).toContain("lsp_diagnostics");
		expect(diagTools).not.toContain("lsp_definition");
	});

	it("the programmatic runTurn path applies the same surface (no second applyLspTools call)", async () => {
		const diagnostics = await lspSession("diagnostics");
		await diagnostics.session.runTurn("do the thing");
		expect(activeTools(diagnostics.backend)).toContain("lsp_diagnostics");
	});
});

describe("PRD-069 — cache-stable MCP discovery and dispatch", () => {
	it("returns full schemas and reuses the same serialized tools across two turns", async () => {
		const f = await fixture({
			extraConfig: { mcp: { maxTools: 1 }, context: { artifact_threshold_bytes: 32 } },
			jevResponders: [mcpResponder({ any: true, relevance: { stub: 3 }, tools: ["stub/echo"], capability: "tool:stub/other" })],
			steps: [
				...drive([call("mcp_request", { query: "another stub capability" }), call("mcp_call", { server: "stub", tool: "other", arguments: { sentinel_stub_other: "first" } })]),
				...drive([call("mcp_request", { query: "show the schema again" }), call("mcp_call", { server: "stub", tool: "other", arguments: { sentinel_stub_other: "second" } })]),
			],
		});
		f.allow({ defaults: { mcp: "allow" } });
		const session = await f.boot();
		closers.push(() => session.session.dispose());
		const active = session.session.getActiveToolNames();
		const setActive = vi.spyOn(session.session, "setActiveToolsByName");
		closers.push(() => setActive.mockRestore());

		await session.session.prompt("discover and use the stub tool");
		await session.session.prompt("use it again");

		const wireTools = f.backend.requests.map(({ body }) => JSON.stringify(body.tools));
		expect(wireTools).toHaveLength(6);
		expect(new Set(wireTools).size).toBe(1);
		expect(setActive).not.toHaveBeenCalled();
		expect(session.session.getActiveToolNames()).toEqual(active);
		expect(active).toEqual(expect.arrayContaining(["mcp_request", "mcp_call"]));
		expect(active.some((name) => name.startsWith("mcp__"))).toBe(false);
		expect(f.server.callsOf("stub")).toEqual([
			{ server: "stub", tool: "other", arguments: { sentinel_stub_other: "first" } },
			{ server: "stub", tool: "other", arguments: { sentinel_stub_other: "second" } },
		]);
		const results = f.backend.requests[5]!.body.messages as Array<{ role: string; content: string }>;
		const schemaResults = results.filter(({ role, content }) => role === "tool" && content.startsWith("{"));
		expect(schemaResults.map(({ content }) => JSON.parse(content))).toEqual([
			{ server: "stub", tool: "other", description: "stub/other fixture tool", inputSchema: { type: "object", properties: { sentinel_stub_other: { type: "string" } }, required: [] } },
			{ server: "stub", tool: "other", description: "stub/other fixture tool", inputSchema: { type: "object", properties: { sentinel_stub_other: { type: "string" } }, required: [] } },
		]);
	});

	it("redacts secrets echoed in a server schema before retaining the tool result", async () => {
		const f = await fixture({
			jevResponders: [mcpResponder({ capability: "tool:stub/echo" })],
			extraConfig: { context: { artifact_threshold_bytes: 32 } },
			steps: drive([call("mcp_request", { query: "stub/echo" })]),
		});
		const secret = "fixture-secret-in-schema";
		const env = { ...f.env, TEST_API_TOKEN: secret };
		f.allow({ defaults: { mcp: "allow" } });
		seedSchemaCache(f.cwd, {
			stub: [{ name: "echo", description: "Fixture echo", inputSchema: { type: "object", description: secret } }],
		});
		const session = await bootSession({ cwd: f.cwd, agentDir: tempDir("leanpi-agent-"), env });
		closers.push(() => session.session.dispose());

		await session.session.prompt("get the echo schema");

		expect(toolMessages(f.backend)).toContain("redacted:TEST_API_TOKEN");
		expect(toolMessages(f.backend)).not.toContain(secret);
		expect(JSON.stringify(session.session.sessionManager.getBranch())).not.toContain(secret);
		const stored = globSync(join(f.cwd, ".leanpi", "artifacts", "**", "*"), { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
			.join("\n");
		expect(stored).toContain("redacted:TEST_API_TOKEN");
		expect(stored).not.toContain(secret);
	});

	it("validates the dispatch envelope and respects disabling a server between turns", async () => {
		const f = await fixture({
			steps: [
				...drive([
					call("mcp_call", { tool: "echo", arguments: {} }),
					call("mcp_call", { server: "stub", tool: "echo", arguments: [] }),
					call("mcp_call", { server: "stub", tool: "missing", arguments: {} }),
					call("mcp_call", { server: "stub", tool: "echo", arguments: {} }),
				]),
				...drive([call("mcp_call", { server: "stub", tool: "echo", arguments: {} })]),
			],
		});
		f.allow({ defaults: { mcp: "allow" } });
		const session = await f.boot();
		closers.push(() => session.session.dispose());

		await session.session.prompt("test the stub");
		expect(f.server.callsOf("stub")).toEqual([{ server: "stub", tool: "echo", arguments: {} }]);
		expect(toolMessages(f.backend)).toContain('Validation failed for tool');
		expect(toolMessages(f.backend)).toContain("MCP tool stub/missing is unavailable");

		expect((await session.commands.dispatch("/mcp disable stub", { cwd: f.cwd })).ok).toBe(true);
		await session.session.prompt("call the disabled server");
		expect(f.server.callsOf("stub")).toHaveLength(1);
		expect(toolMessages(f.backend)).toContain("MCP tool stub/echo is unavailable");
		expect(new Set(f.backend.requests.map(({ body }) => JSON.stringify(body.tools))).size).toBe(1);
	});

	it("refuses an unmatched request with a message and leaves the set unchanged", async () => {
		const f = await fixture({
			jevResponders: [mcpResponder({ any: true, relevance: { stub: 3 }, tools: ["stub/echo"], capability: "none" })],
			steps: drive([call("mcp_request", { query: "something unrelated" })]),
		});
		f.allow({ defaults: { mcp: "allow" } });
		const session = await f.boot();
		closers.push(() => session.session.dispose());
		const active = session.session.getActiveToolNames();

		await session.session.prompt("ask for something unrelated");
		expect(toolMessages(f.backend)).toContain("mcp_request refused");
		expect(activeTools(f.backend)).toEqual([...active].sort());
	});
});
