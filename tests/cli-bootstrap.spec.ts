/**
 * The two questions `leanpi` answers before Pi exists: what may this run use,
 * and is the control plane there. Both were real failures — a user running the
 * command outside this repository got "no model roles configured", and a
 * session with no JEV key ran heuristics while reporting itself as LeanPi.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { boundedCommand } from "../src/core/tools.js";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { autoConfigure, jevWarning, missingBackendKeys, requireJev, sessionModelFor, startupBanner, unusableBackendKeys } from "../src/cli/bootstrap.js";
import { allocateRoles, candidateKey, detectModels, discoverInventory, ladderAllocation, VENDOR_DEFAULT, type ModelCandidate } from "../src/cli/allocate.js";
import { MODEL_ROLES, type LeanPiConfig } from "../src/core/types.js";
import { resolveRole } from "../src/core/roles.js";
import type { JevResult } from "../src/jev/types.js";
import { createJevClient } from "../src/jev/client.js";
import { HARNESS_DESCRIPTORS, runHarness } from "../src/backends/harness.js";
import { BackendRegistry, runWorkerTurn } from "../src/backends/index.js";
import { launchPlan, parseLeanPiFlags } from "../src/cli/launch.js";
import { statusLine } from "../src/cli/statusline.js";
import { detectVendors, probeVendor } from "../src/backends/subscriptions.js";
import { openPrdLane } from "../src/prd/dispatch.js";
import { activate, clearLanes, clearRoutePins, routePins } from "../src/index.js";
import { loadConfig } from "../src/core/config.js";
import { startStubJev } from "./helpers/stub-jev.js";

/** A machine with the vendor CLIs installed and logged in. */
function machine(options: { vendors: readonly string[]; signedIn?: boolean }): { cwd: string; home: string; env: NodeJS.ProcessEnv } {
	const root = mkdtempSync(join(tmpdir(), "leanpi-bootstrap-"));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const cwd = join(root, "project");
	for (const dir of [home, bin, cwd]) mkdirSync(dir, { recursive: true });
	const credentials: Record<string, string> = {
		claude: join(home, ".claude", ".credentials.json"),
		codex: join(home, ".codex", "auth.json"),
		opencode: join(home, ".local", "share", "opencode", "auth.json"),
	};
	// The stub answers its own status command the way the real CLI does, because
	// that is what detection now asks. `signedIn: false` is the other real state:
	// installed, with a credential file, and the CLI itself saying no.
	const signedIn = options.signedIn ?? true;
	const status: Record<string, string> = signedIn
		? {
				claude: '{"loggedIn": true}',
				codex: "Logged in using ChatGPT",
				// `opencode auth list` for the status probe, `opencode models` for the
				// candidate list: the stub answers both the way the real CLI does.
				opencode: '{"loggedIn": true}\n1 credentials\nopencode-go/deepseek-v4.1-flash',
			}
		: { claude: '{"loggedIn": false}', codex: "Not logged in", opencode: "0 credentials" };
	for (const vendor of options.vendors) {
		writeFileSync(join(bin, vendor), `#!/bin/sh\necho '${status[vendor] as string}'\n`, { mode: 0o755 });
		const credential = credentials[vendor] as string;
		mkdirSync(join(credential, ".."), { recursive: true });
		writeFileSync(credential, "{}\n");
	}
	// What each vendor says its own model is — the only source of model ids.
	if (options.vendors.includes("codex")) {
		mkdirSync(join(home, ".codex"), { recursive: true });
		writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-6-astra"\n');
	}
	if (options.vendors.includes("claude")) writeFileSync(join(home, ".claude.json"), JSON.stringify({ model: "opus" }));
	return { cwd, home, env: { HOME: home, PATH: bin, XDG_CONFIG_HOME: join(home, ".config") } };
}

/** JEV as it answers the allocation site: one Choice per role. */
function jevPicking(choice: (role: string) => string): { ask: (...args: never[]) => Promise<JevResult[]>; fallbackCount: () => number } {
	return {
		ask: (async (_site: string, questions: Array<{ id: string }>) =>
			questions.map((question) => ({
				kind: "Choice" as const,
				questionId: question.id,
				choice: choice(question.id),
				probabilities: {},
				confidence: 0.9,
			}))) as never,
		fallbackCount: () => 0,
	};
}

describe("first run", () => {
	it("writes a config from the subscriptions the machine already has, with JEV allocating the roles", async () => {
		const { cwd, home, env } = machine({ vendors: ["claude", "codex", "opencode"] });

		// JEV holds the capability/price data, so its answer is the one written —
		// including where it contradicts the cheapest-first fallback, which would
		// never put `claude` on `quick`.
		const client = jevPicking((role) => (role === "strong" ? "codex:gpt-6-astra" : "claude:opus"));
		const result = await autoConfigure({ cwd, home, env, client, piReady: () => false });

		expect(result.created).toBe(true);
		expect(result.path).toBe(join(home, ".config", "leanpi", "leanpi.config.yaml"));
		// It has to be a config LeanPi can actually load — the failure it replaces
		// was a config that parsed and then had no roles.
		const config = loadConfig(cwd, {}, env);
		expect(Object.keys(config.backends).sort()).toEqual(["claude", "codex", "opencode"]);
		expect(config.models.quick?.backend).toBe("claude");
		expect(config.models.strong?.backend).toBe("codex");
		// The ids are the vendors' own, never a table in this repository.
		expect(config.models.quick?.model).toBe("opus");
		expect(config.models.strong?.model).toBe("gpt-6-astra");
		// No credential ever lands in a config file.
		expect(readFileSync(result.path, "utf8")).not.toMatch(/api[_-]?key\s*:/i);
	});

	it("binds every role to the one vendor a single-subscription machine has", async () => {
		const { cwd, home, env } = machine({ vendors: ["codex"] });

		await autoConfigure({ cwd, home, env, client: jevPicking(() => "codex:gpt-6-astra"), piReady: () => false });

		const config = loadConfig(cwd, {}, env);
		expect(Object.keys(config.backends)).toEqual(["codex"]);
		expect(new Set(Object.values(config.models).map((role) => role.backend))).toEqual(new Set(["codex"]));
		// Read out of `~/.codex/config.toml`, not guessed.
		expect(config.models.balanced?.model).toBe("gpt-6-astra");
	});

	it("never overwrites a config that exists", async () => {
		const { cwd, home, env } = machine({ vendors: ["claude"] });
		const existing = join(cwd, "leanpi.config.yaml");
		writeFileSync(existing, "backends:\n  mine: { type: external_harness, vendor: codex }\nmodels:\n  quick: { backend: mine, model: gpt-5-codex }\n");

		const result = await autoConfigure({ cwd, home, env });

		expect(result.created).toBe(false);
		expect(result.path).toBe(existing);
		expect(readFileSync(existing, "utf8")).toContain("mine");
	});

	it("names every candidate and the command that would fix it, instead of one verdict", async () => {
		const { cwd, home, env } = machine({ vendors: [] });

		const result = await autoConfigure({ cwd, home, env });

		expect(result.created).toBe(false);
		// One row per thing that could have run the turn: three vendors and Pi
		// itself. The old summary collapsed all four into "no vendor CLI on this
		// machine is both installed and signed in", which is the same sentence
		// for an empty machine and for one with Claude installed and signed out.
		for (const vendor of ["claude", "codex", "opencode"]) expect(result.summary).toContain(`${vendor}: not installed`);
		expect(result.summary).toContain("pi auth login");
	});

	it("tells a signed-out vendor apart from a missing one, and names its login command", async () => {
		const { cwd, home, env } = machine({ vendors: ["claude"], signedIn: false });

		const result = await autoConfigure({ cwd, home, env });

		expect(result.summary).toContain("claude: installed but signed out — run `claude /login`");
		expect(result.summary).toContain("codex: not installed");
	});

	it("reads Pi's credential from a PI_CODING_AGENT_DIR, not only `~/.pi/agent`", async () => {
		// Pi itself honours `PI_CODING_AGENT_DIR` (and expands a leading `~`),
		// and the readiness row read `~/.pi/agent` unconditionally — so a user
		// who had moved their agent dir was told Pi had no credential at all.
		const { cwd, home, env } = machine({ vendors: [] });
		const agentDir = join(cwd, "custom-agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "auth.json"), '{"anthropic":{}}\n');

		const result = await autoConfigure({ cwd, home, env: { ...env, PI_CODING_AGENT_DIR: agentDir } });

		expect(result.summary).toContain("pi: authenticated for anthropic");
	});

	it("expands a `~` in PI_CODING_AGENT_DIR the way Pi does", async () => {
		const { cwd, home, env } = machine({ vendors: [] });
		const agentDir = join(home, ".pi-elsewhere");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "auth.json"), '{"anthropic":{}}\n');

		const result = await autoConfigure({ cwd, home, env: { ...env, PI_CODING_AGENT_DIR: "~/.pi-elsewhere" } });

		expect(result.summary).toContain("pi: authenticated for anthropic");
	});
});

describe("the control plane is optional, and says so", () => {
	it("starts with no JEV key and reports it as not configured", () => {
		const { cwd, home, env } = machine({ vendors: ["codex"] });

		expect(requireJev({ cwd, home, env }).source).toBe("not configured");
	});

	it("warns with the cost and every way to set a key when none is configured", () => {
		const warning = jevWarning("not configured");

		expect(warning).not.toBeNull();
		const text = warning?.join("\n") ?? "";
		expect(text).toContain("spends more tokens");
		expect(text).toContain("typesafe.ai");
		expect(text).toContain("--jev-key");
		expect(text).toContain("JEV_API_KEY");
		expect(text).toContain("/jev key set");
	});

	it("stays silent when a key is resolved", () => {
		expect(jevWarning("configured (source: credential store)")).toBeNull();
	});

	it("stays silent for the deliberate opt-outs", () => {
		expect(jevWarning("not configured (--no-jev)")).toBeNull();
		expect(jevWarning("disabled (jev.mode)")).toBeNull();
	});

	it("accepts the key the user configured in leanpi.config.yaml", () => {
		// `config.jev.apiKey` is the first source `resolveCredential` checks, and
		// the startup gate used to read a synthetic config instead — refusing a
		// configured operator with "LeanPi needs a JEV key".
		const { cwd, home, env } = machine({ vendors: ["codex"] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			["backends:", "  codex: { type: external_harness, vendor: codex }", "models:", "  quick:", "    backend: codex", "    model: gpt-6-astra", "jev:", "  apiKey: jev-from-config", ""].join("\n"),
		);

		expect(requireJev({ cwd, home, env }).source).toContain("config");
	});

	it("accepts the key from the project's .env, which is never exported", () => {
		const { cwd, home, env } = machine({ vendors: ["codex"] });
		writeFileSync(join(cwd, ".env"), "JEV_API_KEY=jev-from-dotenv\n");

		expect(requireJev({ cwd, home, env }).source).toContain("env file");
		expect(env.JEV_API_KEY).toBeUndefined();
	});

	it("stores a key given on the command line, readable only by its owner", () => {
		const { cwd, home, env } = machine({ vendors: ["codex"] });

		const check = requireJev({ cwd, home, env, setKey: "jev-from-flag" });

		expect(check.stored).toBeDefined();
		expect(statSync(check.stored as string).mode & 0o777).toBe(0o600);
		// And the next run finds it without the flag.
		expect(requireJev({ cwd, home, env }).source).toContain("credential store");
	});

	it("starts the degraded harness only when asked", () => {
		const { cwd, home, env } = machine({ vendors: ["codex"] });

		expect(requireJev({ cwd, home, env, allowMissing: true }).source).toContain("--no-jev");
	});
});

describe("LeanPi's own flags", () => {
	it("never reach Pi", () => {
		const flags = parseLeanPiFlags(["--no-jev", "--jev-key", "secret", "-m", "sonnet", "--print", "hello"]);

		expect(flags.allowMissingJev).toBe(true);
		expect(flags.jevKey).toBe("secret");
		expect(flags.rest).toEqual(["-m", "sonnet", "--print", "hello"]);
	});

	it("accepts the inline form", () => {
		expect(parseLeanPiFlags(["--jev-key=secret", "chat"])).toMatchObject({ jevKey: "secret", rest: ["chat"] });
	});
});

describe("what Pi's own loop can run", () => {
	it("writes the OpenCode subscription as a native provider when Pi already has that credential", async () => {
		// Pi's own loop answers the user on the `--extension` entry, and it can dial
		// a provider but cannot spawn a vendor CLI: with only CLI backends the loop
		// falls back to whatever provider Pi happens to find, which on this machine
		// was an unrelated endpoint whose first reply was a bare `429`.
		const { cwd, home, env } = machine({ vendors: ["opencode"] });

		const result = await autoConfigure({
			cwd,
			home,
			env,
			piReady: (provider) => provider === "opencode-go",
			client: jevPicking(() => "opencode-go:deepseek-v4.1-flash"),
		});

		const written = readFileSync(result.path, "utf8");
		expect(written).toContain("type: native");
		expect(written).toContain("baseUrl: https://opencode.ai/zen/go/v1");
		// The dialect and session facts that decide the bill and whether the
		// endpoint answers at all travel with it.
		expect(written).toContain("thinkingFormat: deepseek");
		expect(written).toMatch(/x-opencode-session: [0-9a-f-]{36}/);
		// The compaction ceiling, not the model's 1M window (owner, 2026-11-14).
		expect(written).toContain("contextWindow: 400000");
		expect(written).not.toContain("vendor: opencode\n");

		const config = loadConfig(cwd, {}, env);
		expect(sessionModelFor(config)).toBe("opencode-go/deepseek-v4.1-flash");
		// The banner says who answers the prompt, because Pi's loop is not the
		// role map.
		// The banner names the model that answers, not the backend path to it:
		// `/status` owns role bindings, reasoning level and cost.
		expect(startupBanner(config, { source: "env" }, sessionModelFor(config))).toContain("deepseek-v4.1-flash");
	});

	it("registers the OpenCode Go models as image-capable, so screenshots reach the model", async () => {
		// With no `input` declared, a model is registered `["text"]` and every
		// screenshot the read tool returns is dropped with "tool image omitted:
		// model does not support images" — every model on this endpoint takes one.
		const { cwd, home, env } = machine({ vendors: ["opencode"] });
		await autoConfigure({
			cwd,
			home,
			env,
			piReady: (provider) => provider === "opencode-go",
			client: jevPicking(() => "opencode-go:deepseek-v4.1-flash"),
		});

		const registered: Record<string, Record<string, unknown>> = {};
		const pi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: (name: string, provider: Record<string, unknown>) => {
				registered[name] = provider;
			},
			setModel: async () => {},
			setThinkingLevel: () => {},
		};
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		clearLanes();

		const models = registered["opencode-go"]?.models as Array<{ input: string[] }>;
		expect(models.length).toBeGreaterThan(0);
		for (const model of models) expect(model.input).toContain("image");
	});

	it("passes no model to Pi when the role says `default`, which a native provider cannot mean", () => {
		// `default` means "let the vendor CLI choose" and a native provider has no
		// CLI: passed through, Pi registers `default` as a model id and the
		// endpoint answers `400 Model is unavailable`.
		const config = {
			backends: { "opencode-go": { type: "native", baseUrl: "https://example.test" } },
			models: { balanced: { backend: "opencode-go", model: VENDOR_DEFAULT } },
		} as never;

		expect(sessionModelFor(config)).toBeUndefined();
		// No agent dir means Pi has no settings file of its own to name a default.
		const agentDir = mkdtempSync(join(tmpdir(), "leanpi-agent-"));
		expect(startupBanner(config, { source: "env" }, undefined, { agentDir })).toContain("pi's own model");
	});

	it("names Pi's own default model when the config names no native role", () => {
		// With no native role Pi runs its global default from its own settings
		// file, so `pi auth login` is only the whole story when that file names
		// nothing either.
		const agentDir = mkdtempSync(join(tmpdir(), "leanpi-agent-"));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "opencode-go", defaultModel: "deepseek-v4.1-flash" }));
		const config = {
			backends: { "opencode-go": { type: "native", baseUrl: "https://example.test" } },
			models: { balanced: { backend: "opencode-go", model: VENDOR_DEFAULT } },
		} as never;

		expect(startupBanner(config, { source: "env" }, undefined, { agentDir })).toContain("deepseek-v4.1-flash (pi default)");
	});

	it("names the project's default model when one shadows Pi's global default", () => {
		// Pi merges `<cwd>/.pi/settings.json` over its own settings file, so a
		// project that sets `defaultModel` is the model Pi actually runs.
		const agentDir = mkdtempSync(join(tmpdir(), "leanpi-agent-"));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "global-model" }));
		const cwd = mkdtempSync(join(tmpdir(), "leanpi-project-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultModel: "project-model" }));
		const config = {
			backends: { "opencode-go": { type: "native", baseUrl: "https://example.test" } },
			models: { balanced: { backend: "opencode-go", model: VENDOR_DEFAULT } },
		} as never;

		const banner = startupBanner(config, { source: "env" }, undefined, { agentDir, cwd });
		expect(banner).toContain("project-model (pi default)");
		expect(banner).not.toContain("global-model");
	});

	it("passes that model to Pi, and never overrides a model the user asked for", () => {
		const root = mkdtempSync(join(tmpdir(), "leanpi-launch-"));
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist", "leanpi.js"), "");
		mkdirSync(join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle"), { recursive: true });
		writeFileSync(join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"), "");

		expect(launchPlan([], root, "opencode-go/flash").args).toContain("opencode-go/flash");
		expect(launchPlan(["--model", "mine/own"], root, "opencode-go/flash").args.filter((argument) => argument === "--model")).toHaveLength(1);
		// A CLI-only config has nothing Pi can dial; the launcher says nothing.
		expect(launchPlan([], root).args).not.toContain("--model");
	});
});

describe("model candidates", () => {
	it("reads each vendor's own model instead of a table in this repository", () => {
		const { home, env } = machine({ vendors: ["claude", "codex", "opencode"] });

		expect(detectModels("codex", { env, home })).toEqual([{ vendor: "codex", model: "gpt-6-astra", source: "codex config.toml" }]);
		// Claude has no enumeration interface: the saved exact id plus the
		// documented `--model` aliases are the whole discoverable set, and the
		// aliases are what make more than one model visible at all.
		const claude = detectModels("claude", { env, home });
		expect(claude[0]).toEqual({ vendor: "claude", model: "opus", source: "claude settings" });
		expect(claude.map((candidate) => candidate.model)).toEqual(["opus", "sonnet", "haiku"]);
		// `opencode models` is the one vendor that lists, and the one LeanPi passes
		// `--model` to.
		const listed = detectModels("opencode", {
			env,
			home,
			run: () => "opencode-go/deepseek-v4.1-flash\nopencode-go/muse-spark-1.3-contributor\n",
		});
		expect(listed.map((candidate) => candidate.model)).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/muse-spark-1.3-contributor"]);
	});

	it("says `default` when a vendor names no model, because LeanPi then passes none", () => {
		const { home, env } = machine({ vendors: [] });

		expect(detectModels("codex", { env, home })[0]?.model).toBe(VENDOR_DEFAULT);
		expect(
			detectModels("opencode", {
				env,
				home,
				run: () => {
					throw new Error("not installed");
				},
			})[0]?.model,
		).toBe(VENDOR_DEFAULT);
	});

	it("falls back to cheapest-first when JEV has no answer", () => {
		const candidates: ModelCandidate[] = [
			{ vendor: "claude", model: "opus", source: "test" },
			{ vendor: "opencode", model: "flash", source: "test" },
		];

		const ladder = ladderAllocation(candidates);

		expect(candidateKey(ladder.quick)).toBe("opencode:flash");
		expect(candidateKey(ladder.strong)).toBe("claude:opus");
		expect(candidateKey(ladder.review_strong)).toBe("claude:opus");
	});
});

describe("PRD-030 — discovery covers every provider and its models", () => {
	/** A machine with a second Codex model in the CLI's own cached catalog. */
	function catalogMachine(): { cwd: string; home: string; env: NodeJS.ProcessEnv } {
		const machineEnv = machine({ vendors: ["claude", "codex", "opencode"] });
		mkdirSync(join(machineEnv.home, ".codex"), { recursive: true });
		writeFileSync(
			join(machineEnv.home, ".codex", "models_cache.json"),
			JSON.stringify({ models: [{ slug: "gpt-6-sol", visibility: "list" }, { slug: "gpt-6-hidden", visibility: "hidden" }] }),
		);
		return machineEnv;
	}

	it("AC-1: lists every provider's models with availability, execution type and explicit unknowns", () => {
		const { home, env } = catalogMachine();

		const inventory = discoverInventory({
			env,
			home,
			run: (command, args) => (command === "opencode" && args[0] === "models" ? "opencode-go/deepseek-v4.1-flash\nopencode-go/muse-spark-1.3-contributor\n" : ""),
		});

		const byVendor = (vendor: string) => inventory.filter((model) => model.vendor === vendor);
		expect(byVendor("claude").length).toBeGreaterThanOrEqual(2);
		expect(byVendor("codex").length).toBeGreaterThanOrEqual(2);
		expect(byVendor("opencode").length).toBeGreaterThanOrEqual(1);
		// The vendor's own catalog is the source; a hidden entry is not offered.
		expect(byVendor("codex").map((model) => model.model)).toEqual(expect.arrayContaining(["gpt-6-astra", "gpt-6-sol"]));
		expect(byVendor("codex").map((model) => model.model)).not.toContain("gpt-6-hidden");
		for (const model of inventory) {
			expect(model.facts.execution).toBe("external_harness");
			expect(model.facts.availability).toBe("ready");
			// A model the shipped ranking carries brings its score and price; one it
			// does not carries explicit unknowns, never a neighbour's numbers.
			if (model.facts.coding_score !== null) {
				expect(model.facts.coding_score).toBeGreaterThan(0);
				expect(model.facts.coding_score).toBeLessThanOrEqual(100);
			} else {
				expect(model.facts.price_blended_per_mtok).toBeNull();
			}
		}
		// The join is the point: the vendor CLIs' own spellings reach the ranking.
		const scored = inventory.filter((model) => model.facts.coding_score !== null);
		expect(scored.length).toBeGreaterThanOrEqual(2);
		expect(scored.some((model) => model.vendor === "codex")).toBe(true);
	});

	it("AC-1: keeps a signed-out provider's models, marked, instead of dropping them before the question", () => {
		const { home, env } = machine({ vendors: ["claude", "codex"], signedIn: false });

		const inventory = discoverInventory({ env, home, states: detectVendors({ env, home, verify: true }) });

		const codex = inventory.filter((model) => model.vendor === "codex");
		expect(codex.length).toBeGreaterThanOrEqual(1);
		expect(codex.every((model) => model.facts.availability === "signed-out")).toBe(true);
		expect(inventory.some((model) => model.vendor === "claude")).toBe(true);
	});
});

describe("PRD-030 — the inventory reaches JEV and the choice reaches the CLI", () => {
	it("AC-2: carries every provider's models, binds a non-default Codex pick, and forwards it as --model", async () => {
		const { cwd, home, env } = machine({ vendors: ["claude", "codex", "opencode"] });
		mkdirSync(join(home, ".codex"), { recursive: true });
		writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol", visibility: "list" }] }));

		// The pick is a Codex model the configured `~/.codex/config.toml` does not
		// name — the non-default candidate the old single-id ballot could not offer.
		const chosen = "codex:gpt-6-sol";
		const stub = await startStubJev([
			(body) => {
				const questions = (body.questions ?? {}) as Record<string, unknown>;
				return {
					answers: Object.fromEntries(
						Object.keys(questions).map((id) => [id, { type: "choice", choice: chosen, probabilities: {}, confidence: 0.95 }]),
					),
				};
			},
		]);
		try {
			const jevConfig = { jev: { mode: "metadata-only", apiKey: "test-key", endpoint: stub.url, model: "jev-latest" } } as unknown as LeanPiConfig;
			const client = createJevClient({ config: jevConfig, cwd, env, endpoint: stub.url });

			const result = await autoConfigure({ cwd, home, env, client, piReady: () => false });
			expect(result.created).toBe(true);

			// The request actually sent: the enum is the eligible candidates, and the
			// prompt carries the whole inventory — which survives `metadata-only`,
			// where only `state` is hashed.
			const request = stub.requests[0];
			expect(request).toBeDefined();
			const questions = request!.body.questions as Record<string, { instructions: string; criteria: Record<string, string> }>;
			const quick = questions.quick!;
			const keys = Object.keys(quick.criteria);
			expect(keys.filter((key) => key.startsWith("claude:")).length).toBeGreaterThanOrEqual(2);
			expect(keys.filter((key) => key.startsWith("codex:")).length).toBeGreaterThanOrEqual(2);
			expect(keys.some((key) => key.startsWith("opencode"))).toBe(true);
			expect(quick.instructions).toContain("codex:gpt-6-sol");
			expect(quick.instructions).toContain("gpt-6-astra");
			expect(quick.criteria[chosen]).toContain("external_harness");

			// The persisted per-role binding.
			const loaded = loadConfig(cwd, {}, env);
			const codexRoles = MODEL_ROLES.filter((role) => loaded.models[role]?.backend === "codex");
			expect(codexRoles.length).toBeGreaterThan(0);
			expect(codexRoles.every((role) => loaded.models[role]?.model === "gpt-6-sol")).toBe(true);
			expect(resolveRole(loaded, codexRoles[0]!)).toEqual({ backend: "codex", model: "gpt-6-sol", type: "external_harness" });

			// And the persisted value reaches the CLI argv through the spawn seam.
			const spawned: string[][] = [];
			await runWorkerTurn(
				{ objective: "x", role: codexRoles[0]! },
				{
					registry: new BackendRegistry(loaded),
					cwd,
					exclude: ["claude", "opencode"],
					spawn: async (request) => {
						spawned.push(request.args);
						return { code: 0, signal: null, stdout: JSON.stringify({ text: "done" }), stderr: "", error: null, timedOut: false };
					},
				},
			);
			const args = spawned[0]!;
			expect(args[args.indexOf("--model") + 1]).toBe("gpt-6-sol");
		} finally {
			await stub.close();
		}
	});
});

describe("what the vendor actually runs", () => {
	it("passes the role's model and the compiled effort to the vendor CLIs", () => {
		// Before this, `claude` and `codex` ignored both: every role ran the vendor's
		// own configured model at the vendor's own reasoning effort (`xhigh` on the
		// machine this was written on), so the role map and the compiler's
		// per-turn effort decision were decoration on two of three backends.
		// `env` explicitly, both ways: the `--bare` branch keys off
		// `ANTHROPIC_API_KEY`, and reading it from the ambient environment makes
		// this assertion pass or fail depending on the developer's shell.
		const claude = HARNESS_DESCRIPTORS.claude.argv({
			packet: { objective: "x", role: "strong", model: "opus", effort: "high" },
			prompt: "do it",
			env: {},
		} as never);
		const withKey = HARNESS_DESCRIPTORS.claude.argv({
			packet: { objective: "x", role: "strong", model: "opus" },
			prompt: "do it",
			env: { ANTHROPIC_API_KEY: "sk-test" },
		} as never);
		// With an API key `--bare` is safe and is the stronger suppression; with a
		// subscription login it disables OAuth and the backend is dead.
		expect(withKey).toContain("--bare");
		expect(claude).toContain("--model");
		expect(claude[claude.indexOf("--model") + 1]).toBe("opus");

		const codex = HARNESS_DESCRIPTORS.codex.argv({
			packet: { objective: "x", role: "quick", model: "gpt-6-astra", effort: "low" },
			prompt: "do it",
			env: {},
		} as never);
		expect(codex[codex.indexOf("--model") + 1]).toBe("gpt-6-astra");
		expect(codex).toContain('model_reasoning_effort="low"');
		// Codex refuses to run outside a trusted directory without this, and every
		// worker invocation exited 1 before reaching the model.
		expect(codex).toContain("--skip-git-repo-check");

		// `--allowedTools` is variadic: a prompt placed after it is read as one more
		// tool name and Claude exits with "Input must be provided …". Verified
		// against the installed CLI; `--` is what ends option parsing.
		const separator = claude.indexOf("--");
		expect(separator).toBeGreaterThan(claude.indexOf("--allowedTools"));
		expect(claude[separator + 1]).toBe("do it");
		expect(claude[claude.length - 1]).toBe("do it");
	});

	it("sends no model flag when the config says the vendor chooses", async () => {
		const spawned: string[][] = [];
		await runHarness(
			{ name: "codex", type: "external_harness", vendor: "codex", command: "codex" } as never,
			{ objective: "x", role: "quick", model: VENDOR_DEFAULT },
			{
				cwd: process.cwd(),
				spawn: (async (request: { args: string[] }) => {
					spawned.push(request.args);
					return { code: 0, stdout: JSON.stringify({ text: "done" }), stderr: "" };
				}) as never,
			} as never,
		);
		expect(spawned[0]).not.toContain("--model");
		expect(spawned[0]).not.toContain(VENDOR_DEFAULT);
	});
});

describe("the status line", () => {
	it("shows what this turn routed to, how hard it thinks, and what it was classified as", () => {
		const config = {
			backends: { claude: { type: "external_harness", vendor: "claude" } },
			models: { strong: { backend: "claude", model: "opus[1m]" }, balanced: { backend: "claude", model: "opus[1m]" } },
		} as never;
		const contract = {
			task: { execution_complexity: "MEDIUM" },
			routing: { executor_class: "strong" },
			reasoning: { effort: "medium" },
			verification: { required: ["test"] },
		} as never;

		const line = statusLine({ config, contract });

		// The vendor's bracket alias is not a model name a human reads, and the
		// line names no internal lane: "Executor lane" is a word the operator
		// cannot act on. The provider follows the model because one model id is
		// served by several of them at different prices.
		// The default band says nothing an operator can act on, so it has no chip;
		// only `simple task` and `hard task` explain an unusual model or effort.
		expect(line).toBe("opus (1m)  ·  claude  ·  Auto  ·  thinking: medium");
	});

	it("colours the model and the effort only when asked, so the plain line stays plain", () => {
		const config = { backends: {}, models: {} } as never;
		const mk = (effort: string, color?: boolean) =>
			statusLine({
				config,
				contract: { task: { execution_complexity: "LOW" }, routing: { executor_class: "quick" }, reasoning: { effort }, verification: { required: [] } } as never,
				...(color === undefined ? {} : { color }),
			});
		// Measured, not assumed: Pi's `setStatus` passes the string to the TUI
		// verbatim, so an escape written here reaches the terminal.
		expect(mk("low", true)).toContain("\u001b[1mquick\u001b[0m");
		// Effort is a green-to-red ramp, so the number is readable as a cost.
		expect(mk("low", true)).toContain("\u001b[38;5;77m");
		expect(mk("medium", true)).toContain("\u001b[38;5;221m");
		expect(mk("high", true)).toContain("\u001b[38;5;208m");
		expect(mk("max", true)).toContain("\u001b[38;5;196m");
		// A caller that did not ask gets text it can compare as text.
		expect(mk("low")).not.toContain("\u001b");
		expect(mk("low")).toBe("quick  ·  Auto  ·  thinking: low  ·  simple task");
	});

	it("says `Manual` for the session pin and `Auto` otherwise, ignoring a role capability pin", () => {
		const backends = { claude: { type: "external_harness", vendor: "claude" } };
		const models = { strong: { backend: "claude", model: "opus[1m]" } };
		const contract = {
			task: { execution_complexity: "MEDIUM" },
			routing: { executor_class: "strong" },
			reasoning: { effort: "medium" },
			verification: { required: [] },
		} as never;

		// Nobody chose this model: the capability index did, and a harness that
		// picks for you without saying so is indistinguishable from one that was
		// configured that way.
		const auto = statusLine({ config: { backends, models } as never, contract });
		expect(auto).toContain("Auto");
		expect(auto).not.toContain("Manual");
		// A role's capability pin is what the index picks *with*; it is not an
		// operator's pick this session, so it still reads `Auto` (PRD-048).
		const rolePinned = { backends, models, capability: { roles: { strong: { pin: "opus[1m]" } } } } as never;
		expect(statusLine({ config: rolePinned, contract })).toContain("Auto");
		// `/model` writes the session pin, and the chip is how the operator sees it
		// took: a red `Manual` next to the model, so a hand-picked model is never
		// mistaken for the harness's own choice.
		const manual = statusLine({ config: { backends, models } as never, contract, pin: { backend: "claude", model: "sonnet", type: "external_harness" }, color: true });
		expect(manual).toContain("Manual");
		expect(manual).toContain("\u001b[38;5;196mManual\u001b[0m");
		expect(manual).not.toContain("Auto");
		// A level the operator picked by hand is the same kind of override: the
		// router no longer decides how hard to think, so the chip cannot say Auto.
		const effortPicked = statusLine({ config: { backends, models } as never, contract, effort: "high", manual: true });
		expect(effortPicked).toContain("Manual");
		expect(effortPicked).toContain("thinking: high");
		expect(effortPicked).not.toContain("Auto");
		expect(manual).toContain("sonnet");
	});

	it("reports Pi's context reading and a measured shortfall, and stays silent without either", () => {
		const contract = {
			task: { execution_complexity: "HIGH" },
			routing: { executor_class: "strong" },
			reasoning: { effort: "high" },
			verification: { required: [] },
		} as never;
		// A pinned model the ranking *has* measured, below the strong floor: the one
		// case worth a chip. An unmeasured model (every CLI model is one) is not,
		// or the chip fires every turn and stops being read.
		const config = {
			backends: { codex: { type: "external_harness", vendor: "codex" } },
			models: { strong: { backend: "codex", model: "gpt-5.6-luna" } },
			capability: { roles: { strong: { pin: "gpt-5.6-luna" } } },
		} as never;

		const line = statusLine({ config, contract, contextPercent: 38.4 });
		expect(line).toContain("ctx 38%");
		expect(line).toContain("⚠ below strong floor");
		// Pi does not know the usage right after a compaction; the footer says
		// nothing rather than a plausible number.
		expect(statusLine({ config, contract })).not.toContain("ctx ");
	});

	it("names the role when the config has no model for it, instead of throwing mid-turn", () => {
		const config = { backends: {}, models: {} } as never;
		const contract = { task: { execution_complexity: "LOW" }, routing: { executor_class: "quick" }, reasoning: { effort: "low" }, verification: { required: [] } } as never;

		expect(statusLine({ config, contract })).toContain("quick");
	});
});

describe("detection asks the vendor", () => {
	it("believes the CLI's own status over a credential file that is merely present", () => {
		const { home, env } = machine({ vendors: ["claude"] });

		// The file is there; the vendor says otherwise. This is a real state —
		// `~/.claude/.credentials.json` survives a logout elsewhere — and the file
		// check alone would write a config routing `strong` at a dead backend.
		const state = probeVendor("claude", { env, home, verify: true, run: () => '{"loggedIn": false}' });

		expect(state.signedIn).toBe(false);
		expect(state.evidence).toContain("not signed in");
	});

	it("keeps the file check when the vendor has no answer", () => {
		const { home, env } = machine({ vendors: ["claude"] });

		const state = probeVendor("claude", {
			env,
			home,
			verify: true,
			run: () => {
				throw new Error("command failed");
			},
		});

		expect(state.signedIn).toBe(true);
		expect(state.evidence).toContain(".credentials.json");
	});

	it("reads each vendor's own status output", () => {
		const { home, env } = machine({ vendors: ["claude", "codex", "opencode"] });
		const answers: Record<string, string> = {
			claude: '{\n  "loggedIn": true,\n  "authMethod": "claude.ai"\n}',
			codex: "Logged in using ChatGPT\n",
			opencode: "│  OpenCode Go api\n└  1 credentials\n",
		};

		for (const vendor of ["claude", "codex", "opencode"] as const) {
			expect(probeVendor(vendor, { env, home, verify: true, run: () => answers[vendor] as string }).signedIn).toBe(true);
		}
		// An empty OpenCode store is a logged-out machine, not a signed-in one.
		expect(probeVendor("opencode", { env, home, verify: true, run: () => "└  0 credentials\n" }).signedIn).toBe(false);
		// "Not logged in" contains "logged in": the naive matcher read a logged-out
		// Codex as signed in and wrote a config routing every role at it.
		expect(probeVendor("codex", { env, home, verify: true, run: () => "Not logged in\n" }).signedIn).toBe(false);
	});

	it("says \"could not ask\" — not \"signed out\" — when the CLI answers with something else", () => {
		// Measured here: a second, newer `codex` on PATH printed `Error loading
		// configuration: …/config.toml:475:1: invalid type: map` while that
		// account was live, and detection dropped a paid subscription. An answer
		// that is neither shape is not an answer, so the credential file decides.
		const { home, env } = machine({ vendors: ["codex", "claude"] });

		const codex = probeVendor("codex", { env, home, verify: true, run: () => "Error loading configuration: config.toml:475:1: invalid type: map" });
		expect(codex.signedIn).toBe(true);
		expect(codex.evidence).toContain("auth.json");

		const claude = probeVendor("claude", { env, home, verify: true, run: () => "panic: something else entirely" });
		expect(claude.signedIn).toBe(true);
		expect(claude.evidence).toContain(".credentials.json");
	});
});

describe("allocation confidence", () => {
	it("keeps the roles JEV was sure about and ladders only the rest", async () => {
		const candidates: ModelCandidate[] = [
			{ vendor: "claude", model: "opus", source: "test" },
			{ vendor: "opencode", model: "flash", source: "test" },
		];
		// Six questions over near-equal cheap models will have one the model is
		// unsure about; discarding five confident answers over it is how a control
		// plane ends up never used.
		const client = {
			ask: async () =>
				MODEL_ROLES.map((role) => ({
					kind: "Choice" as const,
					questionId: role,
					choice: "claude:opus",
					probabilities: {},
					confidence: role === "review_quick" ? 0.1 : 0.9,
				})),
			fallbackCount: () => 0,
		};

		const allocation = await allocateRoles(client as never, candidates);

		expect(allocation.fallbackUsed).toBe(false);
		expect(allocation.decided).not.toContain("review_quick");
		expect(candidateKey(allocation.roles.strong)).toBe("claude:opus");
		// The unsure role falls to the ladder, which puts the cheap model on cheap review.
		expect(candidateKey(allocation.roles.review_quick)).toBe("opencode:flash");
	});
});

describe("a PRD the user has not written yet", () => {
	it("does not kill the turn", async () => {
		// The compiler decides a task needs a PRD before one exists — that is the
		// normal order — so the first thing a new user typed in a fresh project
		// died with "No active PRD state under …/.leanpi/prd".
		const record = {
			next_stage: "prd_lane",
			contract: { task: { planning_decision: "PRD_REQUIRED" } },
		} as never;

		const lane = await openPrdLane(record, {
			config: { backends: {}, models: {} } as never,
			cwd: mkdtempSync(join(tmpdir(), "leanpi-noprd-")),
			artifactStore: {} as never,
		});

		expect(lane).toBeNull();
	});
});

describe("the status line reaches the footer", () => {
	it("offers every thinking level for an OpenCode Go model, `medium` and `max` included", async () => {
		// Registering over Pi's own provider replaced its catalog, and a model
		// without its `thinkingLevelMap` lost `xhigh` and `max` in Pi's selector;
		// the catalog alone hides `medium` for this model.
		const { cwd, home, env } = machine({ vendors: ["opencode"] });
		await autoConfigure({
			cwd,
			home,
			env,
			piReady: (provider) => provider === "opencode-go",
			client: jevPicking(() => "opencode-go:deepseek-v4.1-flash"),
		});

		const registered: Record<string, Record<string, unknown>> = {};
		const pi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: (name: string, provider: Record<string, unknown>) => {
				registered[name] = provider;
			},
			setModel: async () => {},
			setThinkingLevel: () => {},
		};
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		clearLanes();

		const models = registered["opencode-go"]?.models as Array<Model<Api>>;
		const flash = models.find((model) => model.id === "deepseek-v4.1-flash")!;
		expect(getSupportedThinkingLevels(flash)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		// The catalog's own value for a level it knows still wins.
		expect(flash.thinkingLevelMap?.high).toBe("high");
	});

	it("keeps the catalog entry `pi-web-search` is pointed at, with its own API (PRD-059)", async () => {
		// The replaced catalog left `opencode-go/claude-haiku-5-5` unknown, and the
		// package answered "model was not found" on the login it was pointed at.
		const { cwd, home, env } = machine({ vendors: ["opencode"] });
		await autoConfigure({ cwd, home, env, piReady: (provider) => provider === "opencode-go", client: jevPicking(() => "opencode-go:deepseek-v4.1-flash") });
		const registered: Record<string, Record<string, unknown>> = {};
		const pi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: (name: string, provider: Record<string, unknown>) => {
				registered[name] = provider;
			},
			setModel: async () => {},
			setThinkingLevel: () => {},
		};
		const search = { ...env, HOME: home, PI_WEB_SEARCH_CONFIG: join(process.cwd(), "extensions", "web-search", "opencode-go.json") };
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: search });
		clearLanes();

		const models = registered["opencode-go"]?.models as Array<Model<Api>>;
		expect(models.find((model) => model.id === "claude-haiku-5-5")?.api).toBe("anthropic-messages");
		expect(models.find((model) => model.id === "deepseek-v4.1-flash")).toBeDefined();
	});

	it("sets the thinking level with `/effort`, the same setting as `/thinking`", async () => {
		const { cwd, home, env } = machine({ vendors: ["opencode"] });
		await autoConfigure({ cwd, home, env, piReady: (provider) => provider === "opencode-go", client: jevPicking(() => "opencode-go:deepseek-v4.1-flash") });
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		let level = "medium";
		const pi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command),
			registerProvider: () => {},
			setModel: async () => {},
			setThinkingLevel: (next: string) => {
				level = next;
			},
			getThinkingLevel: () => level,
		};
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		clearLanes();

		const notes: string[] = [];
		const ctx = { ui: { notify: (text: string) => notes.push(text), select: async () => "low" } };
		await commands.get("effort")!.handler("max", ctx);
		expect(level).toBe("max");
		// No argument opens a picker, as `/thinking` does.
		await commands.get("effort")!.handler("", ctx);
		expect(level).toBe("low");
		await commands.get("effort")!.handler("huge", ctx);
		expect(level).toBe("low");
		expect(notes.at(-1)).toMatch(/Unknown effort "huge"/);
	});

	it("keeps a level the operator picked by hand on the next turns, instead of the routed one", async () => {
		// Auto set the compiled level again on every turn, so `/effort max`
		// lasted until the next message and the footer went back to `medium`.
		const { cwd, home, env } = machine({ vendors: [] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			[
				"backends:",
				"  local: { type: native, baseUrl: https://example.test, apiKey: LOCAL_KEY }",
				"  claude: { type: external_harness, vendor: claude }",
				"models:",
				"  quick:",
				"    backend: local",
				"    model: cheap",
				"  balanced:",
				"    backend: local",
				"    model: cheap",
				"  strong:",
				"    backend: claude",
				"    model: opus",
				"jev:",
				"  mode: disabled",
				"",
			].join("\n"),
		);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const statuses: Array<[string, string | undefined]> = [];
		let level = "medium";
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: () => {},
			setModel: async () => {},
			setThinkingLevel: (next: string) => {
				level = next;
			},
			getThinkingLevel: () => level,
		};
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });

		const handler = handlers.get("before_agent_start");
		expect(handler).toBeDefined();
		const turnCtx = {
			// Pi has no model for the `strong` class here — it is a vendor CLI —
			// so `setModel` is skipped and Pi keeps running the session model.
			modelRegistry: { find: (backend: string) => (backend === "local" ? { id: "cheap" } : undefined) },
			// Pi's own context reading, which the footer reports rather than
			// estimating a second time; `percent` is null until Pi knows.
			getContextUsage: () => ({ tokens: 12_000, contextWindow: 100_000, percent: 12 }),
			ui: { setStatus: (key: string, text: string | undefined) => statuses.push([key, text]) },
		};
		const prompt = { messageType: "user", prompt: "rename the helper in src/target.ts", systemPrompt: "you are an assistant" };
		// The operator picks `max` in Pi's own selector before the first message.
		level = "max";
		await handlers.get("thinking_level_select")!({ level: "max", previousLevel: "medium" }, turnCtx);
		await handler!(prompt, turnCtx);
		expect(level).toBe("max");
		expect(statuses.at(-1)?.[1]).toMatch(/thinking: max/);
		// And it holds on the turn after, with nothing picked again.
		await handler!(prompt, turnCtx);
		expect(level).toBe("max");
		clearLanes();
	});


	it("does not pin the level LeanPi installs for the turn", async () => {
		// Pi emits `thinking_level_select` for its own configured sets as well as
		// the operator's. Pinning the compiled effort would freeze thinking at
		// whichever level the first turn happened to classify, and say `Manual`
		// for a choice nobody made.
		const { cwd, home, env } = machine({ vendors: [] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			[
				"backends:",
				"  local: { type: native, baseUrl: https://example.test, apiKey: LOCAL_KEY }",
				"models:",
				"  quick: { backend: local, model: cheap }",
				"  balanced: { backend: local, model: cheap }",
				"  strong: { backend: local, model: cheap }",
				"jev:",
				"  mode: disabled",
				"",
			].join("\n"),
		);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		let level = "medium";
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: () => {},
			setModel: async () => true,
			setThinkingLevel: (next: string) => {
				level = next;
			},
			getThinkingLevel: () => level,
		};
		clearLanes();
		// A previous test's pick is session state; this turn starts from Auto.
		clearRoutePins();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		const turnCtx = {
			model: { provider: "local", id: "cheap" },
			modelRegistry: { find: () => ({ provider: "local", id: "cheap" }) },
			getContextUsage: () => ({ tokens: 10, contextWindow: 100, percent: 10 }),
			ui: { setStatus: () => {} },
		};
		await handlers.get("before_agent_start")!({ messageType: "user", prompt: "rename the helper", systemPrompt: "you are an assistant" }, turnCtx);

		// The event Pi would emit for the level LeanPi just installed.
		await handlers.get("thinking_level_select")!({ level, previousLevel: "medium" }, turnCtx);
		expect(routePins().effort).toBeUndefined();
		clearRoutePins();
		clearLanes();
	});

	it("does not pin the levels Pi sets while LeanPi configures the turn", async () => {
		// Pi dispatches `thinking_level_select` from inside `setThinkingLevel` —
		// before LeanPi records that the level was its own — so every compiled
		// effort was read back as a hand pick: the first Auto turn flipped the
		// footer to `Manual` and wrote the routed level to the remembered pins.
		// `setModel` resets the level the same way, even when the model is the one
		// already running, and that reset was pinned too.
		const { cwd, home, env } = machine({ vendors: [] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			[
				"backends:",
				"  local: { type: native, baseUrl: https://example.test, apiKey: LOCAL_KEY }",
				"models:",
				"  quick: { backend: local, model: cheap }",
				"  balanced: { backend: local, model: cheap }",
				"  strong: { backend: local, model: cheap }",
				"jev:",
				"  mode: disabled",
				"",
			].join("\n"),
		);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const statuses: Array<string | undefined> = [];
		let level = "medium";
		let resetTo = "medium";
		const turnCtx = {
			model: { provider: "local", id: "cheap" },
			modelRegistry: { find: () => ({ provider: "local", id: "cheap" }) },
			getContextUsage: () => ({ tokens: 10, contextWindow: 100, percent: 10 }),
			ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
		};
		// Pi's own setThinkingLevel: a real change emits the select event.
		const emit = (next: string): void => {
			if (next === level) return;
			const previousLevel = level;
			level = next;
			void handlers.get("thinking_level_select")?.({ level: next, previousLevel }, turnCtx);
		};
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: () => {},
			// Pi resets the level inside setModel, before the handler installs the
			// compiled effort.
			setModel: async () => {
				emit(resetTo);
				return true;
			},
			setThinkingLevel: (next: string) => emit(next),
			getThinkingLevel: () => level,
		};
		clearRoutePins();
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		const handler = handlers.get("before_agent_start")!;
		const prompt = { messageType: "user", prompt: "rename the helper", systemPrompt: "you are an assistant" };

		// The first Auto turn installs the routed level; nothing is pinned.
		await handler(prompt, turnCtx);
		expect(routePins().effort).toBeUndefined();
		// The next turn's setModel resets to a different configured default.
		resetTo = level === "high" ? "low" : "high";
		await handler(prompt, turnCtx);

		expect(routePins().effort).toBeUndefined();
		expect(statuses.at(-1) ?? "").not.toContain("Manual");
		clearRoutePins();
		clearLanes();
	});

	it("is installed by the turn handler, naming the model Pi was actually given", async () => {
		// The renderer had tests; nothing asserted the extension ever calls
		// `ctx.ui.setStatus`, so deleting the call would have been invisible.
		const { cwd, home, env } = machine({ vendors: [] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			[
				"backends:",
				"  local: { type: native, baseUrl: https://example.test, apiKey: LOCAL_KEY }",
				"  claude: { type: external_harness, vendor: claude }",
				"models:",
				"  quick:",
				"    backend: local",
				"    model: cheap",
				"  balanced:",
				"    backend: local",
				"    model: cheap",
				"  strong:",
				"    backend: claude",
				"    model: opus",
				"jev:",
				"  mode: disabled",
				"",
			].join("\n"),
		);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const statuses: Array<[string, string | undefined]> = [];
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: () => {},
			setModel: async () => {},
			setThinkingLevel: () => {},
			getThinkingLevel: () => "medium",
		};
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });

		const handler = handlers.get("before_agent_start");
		expect(handler).toBeDefined();
		const turnCtx = {
			// Pi has no model for the `strong` class here — it is a vendor CLI —
			// so `setModel` is skipped and Pi keeps running the session model.
			modelRegistry: { find: (backend: string) => (backend === "local" ? { id: "cheap" } : undefined) },
			// Pi's own context reading, which the footer reports rather than
			// estimating a second time; `percent` is null until Pi knows.
			getContextUsage: () => ({ tokens: 12_000, contextWindow: 100_000, percent: 12 }),
			ui: { setStatus: (key: string, text: string | undefined) => statuses.push([key, text]) },
		};
		await handler?.({ messageType: "user", prompt: "rename the helper in src/target.ts", systemPrompt: "you are an assistant" }, turnCtx);
		clearLanes();

		const [entry] = statuses;
		expect(entry?.[0]).toBe("leanpi");
		expect(entry?.[1]).toMatch(/thinking: /);
		expect(entry?.[1]).toMatch(/ task/);
		// Never the class's model when Pi was not given it: with JEV disabled the
		// fallback route is what runs, and the line has to name what Pi will dial.
		expect(entry?.[1]).not.toContain("opus");

		// A level the operator picks between turns reaches the footer at once.
		await handlers.get("thinking_level_select")!({ level: "high", previousLevel: "medium" }, turnCtx);
		expect(statuses.at(-1)?.[1]).toMatch(/thinking: high/);
	});
});

describe("a credential the config names and the shell does not have", () => {
	it("is reported by name instead of surfacing as `401 Invalid API key`", () => {
		// What the user hit: `apiKey: OPENCODE_API_KEY` in a shell that does not
		// export it. Pi 0.85 reads a bare name as a *literal key*, so the provider
		// answered `401 {"type":"AuthError","message":"Invalid API key."}` — which,
		// right after `leanpi --jev-key`, reads as a verdict on the key they just
		// set. The variable was never the JEV key.
		const config = {
			backends: {
				"opencode-go": { type: "native", baseUrl: "https://example.test", apiKey: "OPENCODE_API_KEY" },
				claude: { type: "external_harness", vendor: "claude" },
			},
			models: { balanced: { backend: "opencode-go", model: "flash" } },
		} as never;

		expect(missingBackendKeys(config, {})).toEqual([{ backend: "opencode-go", variable: "OPENCODE_API_KEY" }]);
		// Set: nothing to report.
		expect(missingBackendKeys(config, { OPENCODE_API_KEY: "sk-test" })).toEqual([]);
		// Pi's own syntax is Pi's to resolve and Pi's to complain about.
		const piSyntax = { backends: { p: { type: "native", baseUrl: "https://x.test", apiKey: "$SOME_VAR" } }, models: {} } as never;
		expect(missingBackendKeys(piSyntax, {})).toEqual([]);
	});

	it("warns about a missing key only when Pi cannot cover the provider itself", async () => {
		const config = { backends: { "opencode-go": { type: "native", baseUrl: "https://x.test", apiKey: "OPENCODE_API_KEY" } }, models: {} } as never;
		// The variable is unset either way — that is the question `missingBackendKeys`
		// answers, and it is not on its own a problem.
		expect(missingBackendKeys(config, {})).toHaveLength(1);
		// Pi's own credential store already has the provider: the request will
		// succeed, so saying anything is a false alarm. This one printed on every
		// single launch above a session that then worked perfectly.
		await expect(unusableBackendKeys(config, {}, () => true)).resolves.toEqual([]);
		// Nothing can authenticate it: now the 401 is coming and the name of the
		// variable is the actionable thing to say.
		await expect(unusableBackendKeys(config, {}, () => false)).resolves.toEqual([{ backend: "opencode-go", variable: "OPENCODE_API_KEY" }]);
	});

	it("registers no key at all rather than the variable's name, so Pi can use its own credential", async () => {
		const registered: Array<Record<string, unknown>> = [];
		const pi = {
			on: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			registerProvider: (_name: string, provider: Record<string, unknown>) => registered.push(provider),
			setModel: async () => {},
			setThinkingLevel: () => {},
		};
		const { cwd, home, env } = machine({ vendors: [] });
		writeFileSync(
			join(cwd, "leanpi.config.yaml"),
			[
				"backends:",
				"  local: { type: native, baseUrl: https://example.test, apiKey: ABSENT_VAR }",
				"models:",
				"  balanced:",
				"    backend: local",
				"    model: cheap",
				"jev:",
				"  mode: disabled",
				"",
			].join("\n"),
		);
		clearLanes();
		activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env: { ...env, HOME: home } });
		clearLanes();

		expect(registered).toHaveLength(1);
		// Never the literal name: that is what produced the 401.
		expect(registered[0]?.apiKey).toBeUndefined();
	});
});

describe("execute timeout bound", () => {
	it.each([[2_400_000, 2400], [Number.MAX_VALUE, 2_147_483], [undefined, 900]])(
		"bounds execute timeout %s to %s seconds",
		async (timeout, expected) => {
			const received: unknown[] = [];
			const tool = boundedCommand({
				execute: async (_id, params) => {
					received.push(params);
					return { content: [], details: undefined };
				},
			} as ToolDefinition);
			await tool.execute("call", { command: "true", timeout }, undefined, undefined, {} as never);
			expect(received).toEqual([{ command: "true", timeout: expected }]);
		},
	);
});
