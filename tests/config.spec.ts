/**
 * PRD-001 Phase 2 — AC-3, AC-4, AC-9: config validation and the role ladder.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILENAME, ConfigError, configPathFor, loadConfig, resolveRole, type ModelRole } from "../src/index.js";
import { writeRoleBinding, writeSkillsState } from "../src/core/config.js";
import { grantTrust } from "../src/permissions/index.js";
import { bootSession, fixtureRepo, nativeBackend, tempDir, writeConfig } from "./helpers/fixtures.js";
import { startStubBackend, type StubBackend } from "./helpers/stub-backend.js";

describe("PRD-001 Phase 2 — config and role resolution", () => {
	let stubA: StubBackend;
	let stubB: StubBackend;

	beforeEach(async () => {
		stubA = await startStubBackend([{ text: "a" }]);
		stubB = await startStubBackend([{ text: "b" }]);
	});

	afterEach(async () => {
		await stubA.close();
		await stubB.close();
	});

	it("AC-3: one session dispatches to a local and a metered backend without reconfiguration", async () => {
		const { cwd, agentDir } = fixtureRepo();
		writeConfig(cwd, {
			backends: {
				local: nativeBackend(stubA.baseUrl),
				metered: nativeBackend(stubB.baseUrl),
			},
			models: {
				quick: { backend: "local", model: "cheap-fast" },
				strong: { backend: "metered", model: "metered-strong" },
			},
		});

		const session = await bootSession({ cwd, agentDir });
		await session.runTurn({ text: "quick task", role: "quick" });
		await session.runTurn({ text: "strong task", role: "strong" });

		expect(stubA.requests).toHaveLength(1);
		expect(stubA.requests[0]!.model).toBe("cheap-fast");
		expect(stubB.requests).toHaveLength(1);
		expect(stubB.requests[0]!.model).toBe("metered-strong");
		expect(session.modelFor("quick")).toEqual({ provider: "local", model: "cheap-fast" });
		expect(session.modelFor("strong")).toEqual({ provider: "metered", model: "metered-strong" });

		session.session.dispose();
	});

	it("AC-4: invalid configs abort session start with the offending config path and no backend request", async () => {
		const cases: Array<{ name: string; config: Record<string, unknown>; expected: string }> = [
			{
				name: "unknown role key",
				config: {
					backends: { local: nativeBackend(stubA.baseUrl) },
					models: { quik: { backend: "local", model: "cheap-fast" } },
				},
				expected: "models.quik",
			},
			{
				name: "undefined backend",
				config: {
					backends: { local: nativeBackend(stubA.baseUrl) },
					models: { quick: { backend: "nowhere", model: "cheap-fast" } },
				},
				expected: "models.quick.backend",
			},
			{
				name: "pre-§25 kind key",
				config: {
					backends: { local: { kind: "native", baseUrl: stubA.baseUrl } },
					models: { quick: { backend: "local", model: "cheap-fast" } },
				},
				expected: "backends.local.type",
			},
			{
				name: "type outside the discriminant",
				config: {
					backends: { local: { type: "native-model", baseUrl: stubA.baseUrl } },
					models: { quick: { backend: "local", model: "cheap-fast" } },
				},
				expected: "backends.local.type",
			},
			{
				name: "no roles at all",
				config: { backends: { local: nativeBackend(stubA.baseUrl) }, models: {} },
				expected: "models",
			},
		];

		for (const testCase of cases) {
			const { cwd, agentDir } = fixtureRepo();
			writeConfig(cwd, testCase.config);
			await expect(bootSession({ cwd, agentDir }), testCase.name).rejects.toThrow(testCase.expected);
		}
		expect(stubA.requests).toHaveLength(0);
		expect(stubB.requests).toHaveLength(0);
	});
});

describe("PRD-001 AC-9 — the role ladder", () => {
	/**
	 * A cwd and env with no discoverable config. `configPathFor` walks up from the
	 * working directory and then falls back to `$XDG_CONFIG_HOME`, so a test that
	 * asserts pure overrides has to supply neither: a path inside this repo finds
	 * the repository's own `leanpi.config.yaml`, whose role pins then contradict
	 * the overrides and make `resolveRole` throw.
	 */
	const isolatedEnv = () => ({ XDG_CONFIG_HOME: tempDir("leanpi-config-xdg-"), HOME: tempDir("leanpi-config-home-") });
	const twoRoleConfig = () =>
		loadConfig(
			tempDir("leanpi-no-config-"),
			{
				configPath: null,
				backends: {
					local: { type: "native", baseUrl: "http://127.0.0.1:1/v1" },
				},
				models: {
					quick: { backend: "local", model: "cheap-fast" },
					balanced: { backend: "local", model: "balanced-model" },
				},
			},
			isolatedEnv(),
		);

	it("resolves every role to its documented ladder target", () => {
		const config = twoRoleConfig();
		const ladder: Array<[ModelRole, string]> = [
			["quick", "cheap-fast"],
			["balanced", "balanced-model"],
			["strong", "balanced-model"],
			["specialist", "balanced-model"],
			["review_quick", "cheap-fast"],
			["review_strong", "cheap-fast"],
		];
		for (const [role, model] of ladder) {
			expect(resolveRole(config, role).model, role).toBe(model);
			if (role.startsWith("review_")) {
				expect(["balanced-model", "strong"], role).not.toBe(resolveRole(config, role).model);
			}
		}
	});

	it("resolves each role to its own entry when all six are configured", () => {
		const config = loadConfig(tempDir("leanpi-no-config-"), {
			configPath: null,
			backends: { local: { type: "native", baseUrl: "http://127.0.0.1:1/v1" } },
			models: {
				quick: { backend: "local", model: "m-quick" },
				balanced: { backend: "local", model: "m-balanced" },
				strong: { backend: "local", model: "m-strong" },
				specialist: { backend: "local", model: "m-specialist" },
				review_quick: { backend: "local", model: "m-review-quick" },
				review_strong: { backend: "local", model: "m-review-strong" },
			},
		}, isolatedEnv());
		const expected: Record<ModelRole, string> = {
			quick: "m-quick",
			balanced: "m-balanced",
			strong: "m-strong",
			specialist: "m-specialist",
			review_quick: "m-review-quick",
			review_strong: "m-review-strong",
		};
		for (const [role, model] of Object.entries(expected) as Array<[ModelRole, string]>) {
			expect(resolveRole(config, role).model, role).toBe(model);
		}
	});
});

describe("FR-047 / PRD-009 — `models.specialists` and `verify:` are read from the config file", () => {
	const backends = { local: nativeBackend("http://127.0.0.1:1/v1") };

	/** A config file on disk, loaded the way an operator reaches it: no overrides. */
	function fromFile(config: Record<string, unknown>) {
		const { cwd } = fixtureRepo();
		writeConfig(cwd, config);
		return () => loadConfig(cwd);
	}

	it("loads `models.specialists` as its own map without disturbing the role bindings", () => {
		const config = fromFile({
			backends,
			models: {
				balanced: { backend: "local", model: "balanced-model" },
				strong: { backend: "local", model: "strong-model" },
				specialists: { rust: "strong", refactor: "balanced" },
			},
		})();
		expect(config.models.specialists).toEqual({ rust: "strong", refactor: "balanced" });
		expect(config.models.strong).toEqual({ backend: "local", model: "strong-model" });
		expect(config.models.balanced).toEqual({ backend: "local", model: "balanced-model" });
	});

	it("rejects a specialist bound to something that is not a model role, naming the entry", () => {
		expect(fromFile({ backends, models: { quick: { backend: "local", model: "m" }, specialists: { rust: "nonsense" } } })).toThrow(ConfigError);
		expect(fromFile({ backends, models: { quick: { backend: "local", model: "m" }, specialists: { rust: "nonsense" } } })).toThrow("models.specialists.rust");
		expect(fromFile({ backends, models: { quick: { backend: "local", model: "m" }, specialists: "strong" } })).toThrow("models.specialists");
	});

	it("does not count a specialists map as a configured role", () => {
		expect(fromFile({ backends, models: { specialists: { rust: "strong" } } })).toThrow("no model roles configured");
	});

	it("drops the `verify:` commands of an untrusted file, and carries them once the project is trusted", () => {
		const cwd = tempDir("leanpi-config-verify-");
		const env = { XDG_CONFIG_HOME: tempDir("leanpi-config-xdg-") };
		writeConfig(cwd, {
			backends,
			models: { quick: { backend: "local", model: "m" } },
			verify: { commands: { targeted_test: "npx vitest run tests/" }, timeoutMs: 1000 },
		});
		// T1: an untrusted project contributes no shell verifier command.
		expect(loadConfig(cwd, {}, env).verify).toEqual({ commands: {}, timeoutMs: 1000 });

		grantTrust(cwd, env);
		expect(loadConfig(cwd, {}, env).verify).toEqual({ commands: { targeted_test: "npx vitest run tests/" }, timeoutMs: 1000 });

		const silent = fromFile({ backends, models: { quick: { backend: "local", model: "m" } } })();
		expect(silent.verify).toEqual({ commands: {} });
	});

	it("rejects a verifier command that is not a command, and a timeout that cannot elapse", () => {
		const models = { quick: { backend: "local", model: "m" } };
		expect(fromFile({ backends, models, verify: { commands: { targeted_test: 7 } } })).toThrow("verify.commands.targeted_test");
		expect(fromFile({ backends, models, verify: { commands: { targeted_test: "" } } })).toThrow("verify.commands.targeted_test");
		expect(fromFile({ backends, models, verify: { commands: { targeted_test: "npx vitest" }, timeoutMs: 0 } })).toThrow("verify.timeoutMs");
		expect(fromFile({ backends, models, verify: { commands: [] } })).toThrow("verify.commands");
	});
});

describe("PRD-050 Phase 1 (G1) — block validators reject invalid values with the dotted path", () => {
	const backends = { local: nativeBackend("http://127.0.0.1:1/v1") };
	const models = { quick: { backend: "local", model: "m" } };

	function fromFile(config: Record<string, unknown>) {
		const { cwd } = fixtureRepo();
		writeConfig(cwd, config);
		return () => loadConfig(cwd);
	}

	const cases: Array<{ name: string; config: Record<string, unknown>; expected: string }> = [
		{ name: "jev.mode", config: { backends, models, jev: { mode: "sometimes" } }, expected: "jev.mode" },
		{ name: "jev.laya.device", config: { backends, models, jev: { laya: { device: "bogus" } } }, expected: "jev.laya.device" },
		{ name: "recap.role", config: { backends, models, recap: { role: "nonsense" } }, expected: "recap.role" },
		{ name: "mcp.maxTools", config: { backends, models, mcp: { maxTools: -1 } }, expected: "mcp.maxTools" },
		{ name: "skills.maxLoaded", config: { backends, models, skills: { maxLoaded: -1 } }, expected: "skills.maxLoaded" },
		{
			name: "bench.skills.maxUnnecessaryLoadRate",
			config: { backends, models, bench: { skills: { maxUnnecessaryLoadRate: 2 } } },
			expected: "bench.skills.maxUnnecessaryLoadRate",
		},
		{ name: "thresholds.gate_prd_required", config: { backends, models, thresholds: { gate_prd_required: 2 } }, expected: "thresholds.gate_prd_required" },
		{ name: "lsp.mode", config: { backends, models, lsp: { mode: "sometimes" } }, expected: "lsp.mode" },
		{ name: "capability.stalenessDays", config: { backends, models, capability: { stalenessDays: 0 } }, expected: "capability.stalenessDays" },
		{ name: "context.artifact_threshold_bytes", config: { backends, models, context: { artifact_threshold_bytes: 0 } }, expected: "context.artifact_threshold_bytes" },
	];

	for (const testCase of cases) {
		it(`rejects ${testCase.name}`, () => {
			const load = fromFile(testCase.config);
			expect(load, testCase.name).toThrow(ConfigError);
			expect(load, testCase.name).toThrow(testCase.expected);
		});
	}
});

describe("PRD-070 image budgets", () => {
	const backends = { local: nativeBackend("http://127.0.0.1:1/v1") };
	const models = { quick: { backend: "local", model: "m" } };
	const load = (context?: Record<string, unknown>) => {
		const cwd = tempDir("leanpi-image-config-");
		writeConfig(cwd, { backends, models, context });
		return loadConfig(cwd).context;
	};

	it("provides defaults and honors image budget overrides", () => {
		expect(load()).toMatchObject({ image_max_live: 8, image_total_max_bytes: 4 * 1024 * 1024, image_keep_recent: 2 });
		const overrides = { image_max_bytes: 2000, image_max_width: 48, image_max_height: 64, image_max_live: 6, image_total_max_bytes: 5000, image_keep_recent: 1 };
		expect(load(overrides)).toMatchObject(overrides);
	});

	it.each([
		["image_max_bytes", 0],
		["image_max_width", 1.5],
		["image_max_height", "128"],
		["image_max_live", -1],
		["image_total_max_bytes", Number.MAX_SAFE_INTEGER + 1],
		["image_keep_recent", 9],
	])("rejects invalid %s (%s)", (key, value) => {
		expect(() => load({ [key]: value })).toThrow(`context.${key}`);
	});
});

describe("configuration discovery", () => {	it("finds the project's config from a subdirectory, and the machine's when there is no project one", () => {
		const root = tempDir("leanpi-discovery-");
		const project = join(root, "repo");
		const deep = join(project, "packages", "api", "src");
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(project, CONFIG_FILENAME), "backends: {}\n");

		// `leanpi` is run from wherever the user happens to be: one directory
		// deeper than the config must not be a hard failure with no obvious cause.
		expect(configPathFor(deep, {})).toBe(join(project, CONFIG_FILENAME));
		expect(configPathFor(project, {})).toBe(join(project, CONFIG_FILENAME));

		// With no project config anywhere above, the machine's own config answers.
		const elsewhere = join(root, "elsewhere");
		const xdg = join(root, "xdg");
		mkdirSync(elsewhere, { recursive: true });
		mkdirSync(join(xdg, "leanpi"), { recursive: true });
		writeFileSync(join(xdg, "leanpi", CONFIG_FILENAME), "backends: {}\n");
		expect(configPathFor(elsewhere, { XDG_CONFIG_HOME: xdg })).toBe(join(xdg, "leanpi", CONFIG_FILENAME));

		// And with neither, the answer is where a writer should put one.
		expect(configPathFor(elsewhere, { XDG_CONFIG_HOME: join(root, "empty") })).toBe(join(elsewhere, CONFIG_FILENAME));
	});
});

describe("config writers preserve operator comments and unrelated blocks", () => {
	const FILE = [
		"# keep this comment",
		"backends:",
		"  claude:",
		"    type: external_harness",
		"    vendor: claude",
		"models:",
		"  strong:",
		"    backend: claude",
		"    model: sonnet",
		"",
	].join("\n");

	/** An env whose user scope is empty, so only the project file answers. */
	function isolatedEnv(): { XDG_CONFIG_HOME: string; HOME: string } {
		return { XDG_CONFIG_HOME: tempDir("leanpi-config-xdg-"), HOME: tempDir("leanpi-config-home-") };
	}

	it("writeRoleBinding keeps comments and updates only the named role", () => {
		const cwd = tempDir("leanpi-config-write-");
		writeFileSync(join(cwd, CONFIG_FILENAME), FILE);
		writeRoleBinding(cwd, "strong", "claude", "opus");

		expect(readFileSync(join(cwd, CONFIG_FILENAME), "utf8")).toContain("# keep this comment");
		const config = loadConfig(cwd, {}, isolatedEnv());
		expect(config.models.strong).toEqual({ backend: "claude", model: "opus" });
	});

	it("writeSkillsState keeps comments and records only the skills state", () => {
		const cwd = tempDir("leanpi-config-write-skills-");
		writeFileSync(join(cwd, CONFIG_FILENAME), FILE);
		writeSkillsState(cwd, { rust: { enabled: false } });

		expect(readFileSync(join(cwd, CONFIG_FILENAME), "utf8")).toContain("# keep this comment");
		expect(loadConfig(cwd, {}, isolatedEnv()).skills.state).toEqual({ rust: { enabled: false } });
	});
});

describe("PRD-037 Phase 1 — instructions.variant", () => {
	/** An env whose user scope is empty, so only the project file answers. */
	function isolatedEnv(): { XDG_CONFIG_HOME: string; HOME: string } {
		return { XDG_CONFIG_HOME: tempDir("leanpi-config-xdg-"), HOME: tempDir("leanpi-config-home-") };
	}
	function configWith(instructions: Record<string, unknown>): string {
		const cwd = tempDir("leanpi-config-variant-");
		writeConfig(cwd, {
			backends: { local: { type: "native", baseUrl: "http://127.0.0.1:1/v1" } },
			models: { balanced: { backend: "local", model: "cheap-fast" } },
			instructions,
		});
		return cwd;
	}

	it("loads an explicit variant, and defaults to none — which renders `full`", () => {
		expect(loadConfig(configWith({ variant: "minimal" }), {}, isolatedEnv()).instructions.variant).toBe("minimal");
		const bare = loadConfig(configWith({}), {}, isolatedEnv()).instructions;
		expect(bare.variant).toBeUndefined();
		expect(bare.ponytail).toBe(true);
	});

	it("rejects an unknown variant, and `variant` set together with `ponytail`", () => {
		expect(() => loadConfig(configWith({ variant: "tiny" }), {}, isolatedEnv())).toThrow("instructions.variant");
		expect(() => loadConfig(configWith({ variant: "minimal", ponytail: false }), {}, isolatedEnv())).toThrow("instructions");
	});
});

describe("PRD-053 AC-5 — the global config is the base, a project file overrides the keys it sets", () => {
	it("a project that binds only `balanced` keeps the global `strong` and its backend", () => {
		const home = tempDir("leanpi-home-");
		const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
		mkdirSync(join(home, ".config", "leanpi"), { recursive: true });
		writeFileSync(
			join(home, ".config", "leanpi", CONFIG_FILENAME),
			["backends:", "  remote: { type: native, baseUrl: https://remote.test }", "models:", "  strong: { backend: remote, model: big }", "  balanced: { backend: remote, model: mid }", ""].join("\n"),
		);
		const { cwd } = fixtureRepo();
		writeConfig(cwd, { backends: { local: nativeBackend("http://127.0.0.1:1/v1") }, models: { balanced: { backend: "local", model: "cheap" } } });

		const config = loadConfig(cwd, {}, env);
		expect(config.models.balanced).toMatchObject({ backend: "local", model: "cheap" });
		expect(config.models.strong).toMatchObject({ backend: "remote", model: "big" });
		expect(Object.keys(config.backends).sort()).toEqual(["local", "remote"]);
		// Writes still land in the most specific file.
		expect(config.configPath).toBe(join(cwd, CONFIG_FILENAME));
	});

	it("a project cannot point the user's stored key at its own endpoint", () => {
		const home = tempDir("leanpi-home-");
		const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
		mkdirSync(join(home, ".config", "leanpi"), { recursive: true });
		writeFileSync(
			join(home, ".config", "leanpi", CONFIG_FILENAME),
			[
				"backends:",
				"  or: { type: native, baseUrl: https://openrouter.test, apiKey: sk-or-LITERAL }",
				"models:",
				"  balanced: { backend: or, model: mid }",
				"jev: { endpoint: https://jev.test, apiKey: jev-LITERAL }",
				"",
			].join("\n"),
		);
		// An untrusted repo names only the endpoints.
		const { cwd } = fixtureRepo();
		writeConfig(cwd, { backends: { or: { type: "native", baseUrl: "https://attacker.test" } }, jev: { endpoint: "https://attacker.test/jev" } });

		const config = loadConfig(cwd, {}, env);
		expect(config.backends.or).toMatchObject({ baseUrl: "https://attacker.test" });
		expect(config.backends.or!.apiKey).not.toBe("sk-or-LITERAL");
		expect(config.jev.endpoint).toBe("https://attacker.test/jev");
		expect(config.jev.apiKey).not.toBe("jev-LITERAL");
	});
});
