/**
 * PRD-049: JEV routes each subagent's model and effort through the `tool_call`
 * hook. The JEV client here throws, so `classifyExecution` takes its real
 * heuristic fallback — the same path a session with JEV off runs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { activate, loadConfig } from "../../src/index.js";
import { clearRoutePins, setRoutePins } from "../../src/compiler/pins.js";
import { registerSubagentRouting } from "../../src/subagents/route.js";
import { setAgentDiscovery } from "../../src/subagents/agents.js";
import { tempDir } from "../helpers/fixtures.js";

const config = loadConfig(tempDir("leanpi-subroute-cfg-"), {
	configPath: null,
	backends: { local: { type: "native", baseUrl: "http://127.0.0.1:1/v1" } },
	models: {
		quick: { backend: "local", model: "m-quick" },
		balanced: { backend: "local", model: "m-balanced" },
		strong: { backend: "local", model: "m-strong" },
	},
});

const client = { ask: async () => Promise.reject(new Error("jev off")), fallbackCount: () => 0 };

type Handler = (event: unknown, ctx: unknown) => Promise<void>;

function setup(registered: (provider: string, id: string) => boolean = () => true) {
	const handlers = new Map<string, Handler>();
	registerSubagentRouting({ on: (event: string, handler: Handler) => void handlers.set(event, handler) } as never, { config, cwd: tempDir("leanpi-subroute-"), client });
	const notify = vi.fn();
	const ctx = {
		hasUI: true,
		ui: { notify },
		modelRegistry: { find: (provider: string, id: string) => (registered(provider, id) ? { provider, id } : undefined) },
	};
	const fire = async (input: Record<string, unknown>) => {
		await handlers.get("tool_call")?.({ toolName: "subagent", input }, ctx);
		return input;
	};
	return { fire, notify };
}

afterEach(() => {
	clearRoutePins();
	// Also restores the real agent discovery and drops what it answered.
	setAgentDiscovery(undefined);
});

describe("subagent model routing (PRD-049)", () => {
	it("routes a plain call by the task's complexity and names the pick (AC-1, AC-3)", async () => {
		const { fire, notify } = setup();
		const low = await fire({ agent: "worker", task: "fix the typo in the README label" });
		const high = await fire({ agent: "worker", task: "fix the race condition in the runtime lock" });
		expect(low.model).toBe("local/m-quick:low");
		expect(high.model).toBe("local/m-strong:high");
		expect(notify).toHaveBeenCalledWith("subagent worker → m-quick · low (LOW)", "info");
		expect(notify).toHaveBeenCalledTimes(2);
	});

	it.each([
		["general", "worker"],
		["general-purpose", "worker"],
		["review", "reviewer"],
		["explore", "scout"],
		["plan", "oracle"],
	])("routes the guessed agent %s to installed %s", async (guess, expected) => {
		const { fire } = setup();
		expect((await fire({ agent: guess, task: "review the README" })).agent).toBe(expected);
	});

	it.each(["anthropic", "claude-cli", "opencode-go", "codex"])("repairs an unavailable %s prefix using the configured model", async (guess) => {
		const { fire } = setup((provider, id) => provider === "local" && id === "m-strong");
		expect((await fire({ agent: "worker", task: "review the README", model: `${guess}/m-strong:high` })).model).toBe("local/m-strong:high");
	});

	it("leaves an async child's explicit provider resolution to the child registry", async () => {
		const { fire } = setup((provider) => provider === "local");
		const input = await fire({ agent: "worker", task: "review the README", model: "anthropic/m-strong:high", async: true });
		expect(input.model).toBe("anthropic/m-strong:high");
	});

	it("preserves an agent already configured under a guessed name", async () => {
		const agents = ["plan", "oracle"].map((name) => ({ name }));
		setAgentDiscovery(async () => ({
			discoverAgents: () => ({ agents }),
			resolveAgentName: (name) => ({ agent: agents.find((agent) => agent.name === name) }),
		}));
		const { fire } = setup();
		expect((await fire({ agent: "plan", task: "review the README" })).agent).toBe("plan");
	});

	it("leaves explicit, async, manually pinned and workflow calls alone (AC-2)", async () => {
		const { fire, notify } = setup();
		expect((await fire({ agent: "worker", task: "rename x", model: "other/m:high" })).model).toBe("other/m:high");
		expect("model" in (await fire({ agent: "worker", task: "rename x", async: true }))).toBe(false);
		expect("model" in (await fire({ workflow: true }))).toBe(false);
		setRoutePins({ model: { backend: "local", model: "m-balanced", type: "native" } });
		expect("model" in (await fire({ agent: "worker", task: "rename x" }))).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("inherits when the routed model is not in Pi's registry (AC-2, AC-3)", async () => {
		const { fire, notify } = setup((_, id) => id !== "m-quick");
		expect("model" in (await fire({ agent: "worker", task: "fix the typo in the README label" }))).toBe(false);
		expect(notify).toHaveBeenCalledWith("subagent worker → inherit (quick role has no native model)", "info");
	});

	it("declines an external-runner agent's model and still routes a native one (AC-1)", async () => {
		// The bug this guards: `claude-code` is a bundled `external-cli` agent with no
		// Pi registry to route into, and upstream refuses the call outright once a model
		// is written for it — `uses runner.type='external-cli' and does not support: model
		// override` — so every spawn of it failed, even the ones the model left unnamed.
		const { fire, notify } = setup();
		expect("model" in (await fire({ agent: "claude-code", task: "fix the race condition in the runtime lock" }))).toBe(false);
		expect((await fire({ agent: "worker", task: "fix the race condition in the runtime lock" })).model).toBe("local/m-strong:high");
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("leaves the model untouched for both agents when the lookup itself fails (AC-1)", async () => {
		// The bug this guards: a discovery or resolve failure used to be swallowed and
		// read as "native", so the hook wrote a model override into a child it could not
		// identify — the one thing an external runner refuses the call over. An
		// unreadable profile is not proof of a native child, so nothing is written.
		const { fire, notify } = setup();
		setAgentDiscovery(() => Promise.reject(new Error("pi-subagents is not installed")));
		expect("model" in (await fire({ agent: "claude-code", task: "fix the race condition in the runtime lock" }))).toBe(false);
		expect("model" in (await fire({ agent: "worker", task: "fix the race condition in the runtime lock" }))).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("routes a subscription role through its CLI provider, not the backend's own name", async () => {
		// The bug this guards: `strong: claude/opus` is an `external_harness`, so the
		// child looked up `claude/opus`, found nothing in Pi's registry, and inherited
		// — while Pi's built-in *metered* `opencode/claude-*` was the only `opus` a
		// planner could see. The subscription is `${backend}-cli` (PRD-051).
		const harness = loadConfig(tempDir("leanpi-subroute-harness-"), {
			configPath: null,
			backends: {
				local: { type: "native", baseUrl: "http://127.0.0.1:1/v1" },
				claude: { type: "external_harness", vendor: "claude" },
			},
			models: {
				quick: { backend: "local", model: "m-quick" },
				balanced: { backend: "local", model: "m-balanced" },
				strong: { backend: "claude", model: "opus" },
			},
		});
		const handlers = new Map<string, Handler>();
		registerSubagentRouting({ on: (event: string, handler: Handler) => void handlers.set(event, handler) } as never, {
			config: harness,
			cwd: tempDir("leanpi-subroute-harness-cwd-"),
			client,
		});
		const asked: string[] = [];
		const ctx = {
			hasUI: true,
			ui: { notify: vi.fn() },
			modelRegistry: {
				find: (provider: string, id: string) => {
					asked.push(`${provider}/${id}`);
					return provider === "claude-cli" ? { provider, id } : undefined;
				},
			},
		};
		const input: Record<string, unknown> = { agent: "worker", task: "fix the race condition in the runtime lock" };
		await handlers.get("tool_call")?.({ toolName: "subagent", input }, ctx);
		expect(asked).toContain("claude-cli/opus");
		expect(input.model).toBe("claude-cli/opus:high");
	});

	it("activate() registers the route: a real session's tool_call routes the child (AC-1)", async () => {
		const cwd = tempDir("leanpi-subroute-live-");
		const env = { ...process.env, LEANPI_NO_JEV: "1" };
		const handlers: Handler[] = [];
		// Every other Pi method `activate()` touches is a no-op here.
		const pi = new Proxy({ on: (event: string, handler: Handler) => void (event === "tool_call" && handlers.push(handler)) } as Record<string, unknown>, {
			get: (target, key: string) => target[key] ?? (() => undefined),
		});
		activate(pi as never, { cwd, env, config: loadConfig(cwd, { backends: config.backends, models: config.models }, env) });
		const input: Record<string, unknown> = { agent: "worker", task: "fix the typo in the README label" };
		const ctx = { hasUI: false, ui: { notify: () => {} }, modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) } };
		for (const handler of handlers) await handler({ toolName: "subagent", input }, ctx);
		expect(input.model).toBe("local/m-quick:low");
	});
});
