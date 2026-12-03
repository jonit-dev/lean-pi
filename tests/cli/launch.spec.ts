/**
 * The `leanpi` launcher (PRD-001's consumer flow).
 *
 * LeanPi is a Pi extension, so "run LeanPi" means "run Pi with this package's
 * built extension attached". The command has to do that without the user
 * knowing it, and without a globally installed `pi`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import attach, { createLeanPiSession, PACKAGE_ROOT } from "../../src/index.js";
import { loadConfig } from "../../src/core/config.js";
import { compactUiAttached } from "../../src/core/tools.js";
import { backgroundTasksAdapter, type BackgroundPi } from "../../src/cli/background.js";
import { contextViewAdapter } from "../../src/cli/context-view.js";
import { bundledExtensions, backgroundTasksExtension, foldCacheExtension, isInformational, launchEnv, launchPlan, packageRoot, parseLeanPiFlags, rememberPiProjectTrust, resolvePiCli, shouldCheckForUpdate, sourceCheckout, spinnerExtension, subagentCardExtension, webSearchEnv } from "../../src/cli/launch.js";
import { bootSession, fixtureRepo, isolateAgentDir, nativeBackend, tempDir, writeConfig } from "../helpers/fixtures.js";
import { startStubBackend } from "../helpers/stub-backend.js";

describe("PRD-068 AC-1 — Pi retry defaults", () => {
	function retryProject() {
		const project = fixtureRepo();
		writeConfig(project.cwd, {
			backends: { local: nativeBackend("http://127.0.0.1:1/v1") },
			models: { balanced: { backend: "local", model: "leanpi-test-flash" } },
			lsp: { mode: "off" }, jev: { mode: "disabled" }, remember_manual_model: false,
		});
		return project;
	}

	it("seeds agent settings before Pi and a later child load them, preserving project overrides", async () => {
		const { cwd, agentDir } = retryProject();
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, '{ "quietStartup": true }');
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), '{ "retry": { "baseDelayMs": 4000 } }');
		const { session } = await bootSession({ cwd, agentDir });
		try {
			expect(session.settingsManager.getRetrySettings()).toMatchObject({ enabled: true, maxRetries: 5, baseDelayMs: 4000 });
			expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
				quietStartup: true,
				retry: { enabled: true, maxRetries: 5, baseDelayMs: 2000 },
			});
			expect(SettingsManager.create(cwd, agentDir).getRetrySettings()).toMatchObject({ enabled: true, maxRetries: 5, baseDelayMs: 4000 });
		} finally {
			session.dispose();
		}
	});

	it.each([
		{ initial: {}, expected: { enabled: true, maxRetries: 5, baseDelayMs: 2000 } },
		{ initial: { retry: { enabled: false, maxRetries: 1, baseDelayMs: 12 } }, expected: { enabled: false, maxRetries: 1, baseDelayMs: 12 } },
	])("applies defaults to the active SDK manager only when its retry settings are unset", async ({ initial, expected }) => {
		const { cwd, agentDir } = retryProject();
		const settingsPath = join(agentDir, "settings.json");
		const custom = '{ "retry": { "maxRetries": 8 }, "quietStartup": true }\n';
		writeFileSync(settingsPath, custom);
		const settingsManager = SettingsManager.inMemory();
		settingsManager.applyOverrides(initial);
		const { session } = await bootSession({ cwd, agentDir, settingsManager });
		try {
			expect(session.settingsManager.getRetrySettings()).toMatchObject(expected);
			expect(readFileSync(settingsPath, "utf8")).toBe(custom);
		} finally {
			session.dispose();
		}
	});

	it("keeps injected SDK settings in memory when the caller leaves the agent directory implicit", async () => {
		const { cwd, agentDir } = retryProject();
		const path = join(agentDir, "settings.json");
		const original = '{ "quietStartup": true }\n';
		writeFileSync(path, original);
		const restore = isolateAgentDir(agentDir);
		try {
			const { session } = await createLeanPiSession({ cwd, settingsManager: SettingsManager.inMemory() });
			try {
				expect(session.settingsManager.getRetrySettings()).toMatchObject({ enabled: true, maxRetries: 5, baseDelayMs: 2000 });
				expect(readFileSync(path, "utf8")).toBe(original);
			} finally {
				session.dispose();
			}
		} finally {
			restore();
		}
	});
});

describe("the leanpi trust command", () => {
	it("writes pi's project trust record, so a --print run resolves the project as trusted", async () => {
		const agentDir = tempDir("leanpi-agentdir-");
		const game = tempDir("leanpi-game-");
		mkdirSync(join(game, ".agents", "skills", "k"), { recursive: true });
		writeFileSync(join(game, ".agents", "skills", "k", "SKILL.md"), "x");
		expect(await rememberPiProjectTrust(game, agentDir)).toBe(true);
		// Pi's own read path, not the JSON: a nested cwd resolves through its ancestor walk.
		const { ProjectTrustStore } = (await import(
			join(PACKAGE_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "trust-manager.js")
		)) as { ProjectTrustStore: new (dir: string) => { get(cwd: string): boolean | null } };
		const store = new ProjectTrustStore(agentDir);
		expect(store.get(game)).toBe(true);
		expect(store.get(join(game, "src", "deep"))).toBe(true);
	});

	it("reports false instead of throwing on a corrupt trust store, and records a refusal", async () => {
		const agentDir = tempDir("leanpi-agentdir-");
		const game = tempDir("leanpi-game-");
		writeFileSync(join(agentDir, "trust.json"), "not json");
		expect(await rememberPiProjectTrust(game, agentDir)).toBe(false);

		writeFileSync(join(agentDir, "trust.json"), "{}");
		expect(await rememberPiProjectTrust(game, agentDir, false)).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"))[realpathSync(game)]).toBe(false);
	});
});

describe("the leanpi launcher", () => {
	it("runs Pi's own CLI with this package's extension in front of the user's argv", () => {
		const plan = launchPlan(["--print", "do the thing"], PACKAGE_ROOT);

		expect(plan.extension).toBe(join(PACKAGE_ROOT, "dist", "leanpi.js"));
		// `--no-skills` rides along: LeanPi does its own disclosure (PRD-005), and
		// Pi's discovery loads every installed skill — 190 on the machine this was
		// written on, and 82,343 bytes of the system prompt of every request.
		const theme = ["--theme", join(PACKAGE_ROOT, "themes", "leanpi.json"), "--use-theme", "leanpi"];
		// The bundled extensions ride between LeanPi's own and the switches, and the
		// frames ride last: their patch is installed at session start and has to sit
		// on top of the compact UI's module-load one. The fold's cache-clear rides
		// after them for the same reason, and only with the compact UI attached.
		const bundled = bundledExtensions(PACKAGE_ROOT).flatMap((path) => ["--extension", path]);
		expect(plan.args).toEqual([
			"--extension",
			plan.extension,
			"--extension",
			join(PACKAGE_ROOT, "dist", "extensions", "local", "usage", "index.js"),
			...bundled,
			"--extension",
			spinnerExtension(PACKAGE_ROOT),
			"--extension",
			foldCacheExtension(PACKAGE_ROOT),
			"--exclude-tools",
			"agent_bg",
			"--no-skills",
			"--no-mcp",
			...theme,
			"--tui-mode",
			"regular",
			"--print",
			"do the thing",
		]);
		// Pi's CLI comes from the dependency, not from PATH: the version LeanPi is
		// built against is the one it should run under. Resolved through the pnpm
		// store link, which is why the path is realpath'd.
		expect(plan.cli).toBe(realpathSync(join(PACKAGE_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")));
		expect(existsSync(plan.cli)).toBe(true);
	});

	it("does not duplicate the built-in MCP opt-out when the caller already passed it", () => {
		const args = launchPlan(["--no-mcp"], PACKAGE_ROOT).args;
		expect(args.filter((argument) => argument === "--no-mcp")).toHaveLength(1);
	});

	it("finds dependencies hoisted above the package, as npm and npx install them", () => {
		// npm and npx hoist to the consumer's top-level node_modules, so an
		// installed leanpi has no node_modules/leanpi/node_modules at all. The
		// upward walk is what reaches the level above it.
		const consumer = tempDir("leanpi-hoisted-");
		const root = join(consumer, "node_modules", "leanpi");
		for (const entry of [
			join("@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
			join("@hk_net", "pi-usage-bars", "extensions", "usage-bars", "index.ts"),
			join("pi-claude-code-ui", "extensions", "index.ts"),
			join("pi-claude-code-ui", "extensions", "spinner.ts"),
		]) {
			const path = join(consumer, "node_modules", entry);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "export {};\n");
		}
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist", "leanpi.js"), "export {};\n");
		// LeanPi's own entry for the subagent card ships with the package, so an
		// installed one has it (PRD-052).
		mkdirSync(join(root, "dist", "extensions", "local", "subagent-card"), { recursive: true });
		writeFileSync(join(root, "dist", "extensions", "local", "subagent-card", "index.js"), "export {};\n");
		mkdirSync(join(root, "dist", "extensions", "local", "compact-ui"), { recursive: true });
		writeFileSync(join(root, "dist", "extensions", "local", "compact-ui", "index.js"), "export {};\n");
		mkdirSync(join(root, "dist", "extensions", "pi-claude-code-ui", "extensions"), { recursive: true });
		writeFileSync(join(root, "dist", "extensions", "pi-claude-code-ui", "extensions", "spinner.js"), "export {};\n");
		expect(existsSync(join(root, "node_modules"))).toBe(false);
		expect(resolvePiCli(root)).toBe(realpathSync(join(consumer, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")));
		// The hoisted extensions are found and every path handed to Pi exists.
		const spinner = join(root, "dist", "extensions", "pi-claude-code-ui", "extensions", "spinner.js");
		const plan = launchPlan([], root);
		expect(plan.bundled).toContain(spinner);
		expect(plan.bundled).toContain(join(root, "dist", "extensions", "local", "compact-ui", "index.js"));
		for (const path of plan.bundled) expect(existsSync(path)).toBe(true);
	});

	it("keeps an extension the caller asked for as well as its own", () => {
		const plan = launchPlan(["--extension", "/tmp/mine.js"], PACKAGE_ROOT);
		// Pi takes the flag more than once; dropping the caller's would be the
		// launcher deciding something it was not asked to decide.
		expect(plan.args.slice(0, 2)).toEqual(["--extension", plan.extension]);
		expect(plan.args).toContain("--no-skills");
		expect(plan.args.slice(-2)).toEqual(["--extension", "/tmp/mine.js"]);
	});

	it("leaves the palette alone when the caller named a theme", () => {
		expect(launchPlan(["--use-theme", "dark"], PACKAGE_ROOT).args).not.toContain("--theme");
		expect(launchPlan(["--no-themes"], PACKAGE_ROOT).args).not.toContain("--use-theme");
	});

	it("keeps the session in the terminal flow instead of Pi's fullscreen default", () => {
		const args = launchPlan([], PACKAGE_ROOT).args;
		expect(args.slice(args.indexOf("--tui-mode"), args.indexOf("--tui-mode") + 2)).toEqual(["--tui-mode", "regular"]);
		expect(launchPlan(["--tui-mode", "fullscreen"], PACKAGE_ROOT).args.filter((argument) => argument === "--tui-mode")).toHaveLength(1);
	});

	it("says what to do when the package is not built", () => {
		const unbuilt = tempDir("leanpi-unbuilt-");
		mkdirSync(join(unbuilt, "node_modules"), { recursive: true });
		expect(() => launchPlan([], unbuilt)).toThrow(/not built/);
		expect(() => launchPlan([], unbuilt)).toThrow(/npm run build/);
	});

	it("says what to do when Pi is not installed", () => {
		const root = tempDir("leanpi-nodeps-");
		mkdirSync(join(root, "dist"), { recursive: true });
		writeFileSync(join(root, "dist", "leanpi.js"), "export {};\n");
		expect(() => resolvePiCli(root)).toThrow(/npm install/);
	});

	it("starts Pi through the built binary", () => {
		// The end of the chain: the shipped `bin/leanpi.js`, the built launcher and
		// Pi's CLI, in one process. `--help` is Pi's, which is the point: every Pi
		// flag still works behind the command.
		const help = execFileSync(process.execPath, [join(PACKAGE_ROOT, "bin", "leanpi.js"), "--help"], {
			encoding: "utf8",
			env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		});
		// Pi's own help, reached through LeanPi's binary: every Pi flag still works
		// behind the command.
		expect(help.replace(/\u001b\[[0-9;]*m/g, "")).toContain("pi - AI coding assistant");
		expect(help).toContain("--extension");
	});

	it("treats --help and --version as informational, so they need no key and no config", () => {
		// They print and exit: refusing them for a missing JEV key, or writing a
		// config on the way to printing a version string, is the launcher doing
		// something the user did not ask for.
		expect(isInformational(["--help"])).toBe(true);
		expect(isInformational(["-v"])).toBe(true);
		expect(isInformational(["--print", "do the thing"])).toBe(false);
	});

	it("resolves its own package root from the built module", () => {
		expect(packageRoot(new URL("file://" + join(PACKAGE_ROOT, "dist", "cli", "launch.js")).href)).toBe(PACKAGE_ROOT);
	});

	it("takes --safety out of Pi's argv, and refuses a level that is not one of the three", () => {
		expect(parseLeanPiFlags(["--safety", "high", "--print", "go"])).toEqual({ allowMissingJev: false, safety: "high", ui: "compact", rest: ["--print", "go"] });
		expect(parseLeanPiFlags(["--safety=low"]).safety).toBe("low");
		// Absent is the default, and absent must stay absent: the permission state
		// only overrides itself when the variable the launcher forwards is set.
		expect(parseLeanPiFlags(["--print", "go"]).safety).toBeUndefined();
		expect(() => parseLeanPiFlags(["--safety", "paranoid"])).toThrow(/low \| medium \| high/);
		expect(() => parseLeanPiFlags(["--safety"])).toThrow(/low \| medium \| high/);
	});

	it("keeps the compact tool rows unless --ui plain asks for Pi's own", () => {
		// The compact renderer registers `read`, `edit` and `write` itself, so the
		// two halves have to agree: `--ui plain` drops the extension, and
		// `compactUiAttached` reads the same argv Pi is handed.
		expect(parseLeanPiFlags(["--print", "go"]).ui).toBe("compact");
		expect(parseLeanPiFlags(["--ui", "plain"]).ui).toBe("plain");
		expect(parseLeanPiFlags(["--ui=plain"]).rest).toEqual([]);
		expect(() => parseLeanPiFlags(["--ui", "tiny"])).toThrow(/compact \| plain/);
		const compact = launchPlan([], undefined, undefined, "compact");
		const plain = launchPlan([], undefined, undefined, "plain");
		expect(compact.bundled.some((path) => path.includes("pi-claude-code-ui"))).toBe(true);
		expect(plain.bundled.some((path) => path.includes("pi-claude-code-ui"))).toBe(false);
		expect(compactUiAttached(compact.args)).toBe(true);
		expect(compactUiAttached(plain.args)).toBe(false);
	});

	it("attaches the /usage adapter and drops the raw usage-bars entry", () => {
		const plan = launchPlan([]);
		// The bundled extension's own `/usage` renders an empty selector on a LeanPi
		// machine; the adapter runs the same factory but owns the single `usage`
		// registration, so Pi never renames it to usage:1/usage:2.
		expect(plan.bundled.some((path) => path.includes("pi-usage-bars"))).toBe(false);
		expect(plan.args).toContain(join(PACKAGE_ROOT, "dist", "extensions", "local", "usage", "index.js"));
		expect(existsSync(join(PACKAGE_ROOT, "dist", "extensions", "local", "usage", "index.js"))).toBe(true);
	});

	it("attaches compiled frames through the native Pi module bridge", () => {
		expect(spinnerExtension(PACKAGE_ROOT).endsWith(".js")).toBe(true);
		expect(existsSync(spinnerExtension(PACKAGE_ROOT))).toBe(true);
	});

	it("attaches the subagent card after the compact UI, and only with it (PRD-052)", () => {
		// The card is a prototype patch on the row the compact UI installs while
		// loading, so it has to load after it. The native bridge preserves identity.
		// Under `--ui plain` the tool's own `renderCall` already names the agent, so
		// there is nothing to take over and the entry is not attached.
		const compact = bundledExtensions(PACKAGE_ROOT, "compact");
		const card = subagentCardExtension(PACKAGE_ROOT);
		expect(card.endsWith(".js")).toBe(true);
		expect(existsSync(card)).toBe(true);
		expect(compact.at(-1)).toBe(card);
		expect(compact.indexOf(card)).toBeGreaterThan(compact.findIndex((path) => path.includes("pi-claude-code-ui")));
		expect(bundledExtensions(PACKAGE_ROOT, "plain")).not.toContain(card);
	});

	it("attaches pi-patty-bg-tasks for the background shell, and leaves execute gated", () => {
		// The package overrides Pi's built-in `bash` with auto-background after 120s,
		// `run_in_background`, Ctrl+B, `jobs` and completion notices. It is not wired
		// into LeanPi's `execute`: the compiled lane and PRD-009's proof gate read an
		// exit status, and a shell that returned a job handle after 120s would break
		// the gate. So the package is attached, through LeanPi's adapter, and its
		// `bash` is the interactive shell, while `execute` stays LeanPi's own
		// bounded definition.
		const path = backgroundTasksExtension(PACKAGE_ROOT);
		expect(path).toBe(join(PACKAGE_ROOT, "dist", "extensions", "local", "background", "index.js"));
		expect(existsSync(path!)).toBe(true);
		// Under both UIs, the default compact one included: the adapter holds the
		// package's `bash` back until `session_start`, so `pi-claude-code-ui`'s own
		// `bash` is never a second load-time owner that makes Pi's CLI exit.
		for (const ui of ["compact", "plain"] as const) {
			const plan = launchPlan([], PACKAGE_ROOT, undefined, ui);
			expect(plan.bundled).toContain(path);
			expect(plan.args).toContain(path);
			// Ahead of the compact UI: Pi runs the first owner of a tool name, so the
			// backgrounding `bash` has to come before the compact UI's.
			const compactUi = plan.bundled.findIndex((entry) => entry.includes("pi-claude-code-ui"));
			if (ui === "compact") expect(plan.bundled.indexOf(path!)).toBeLessThan(compactUi);
			// `agent_bg` rides with the package but is excluded: it spawns a plain
			// `pi -p` from PATH, a shadow delegation path outside LeanPi's routing, its
			// permission guard and pi-subagents' cap (PRD-041).
			expect(plan.args[plan.args.indexOf("agent_bg") - 1]).toBe("--exclude-tools");
		}
		// Not installed, not attached: the adapter imports the package.
		const bare = tempDir("leanpi-nobg-");
		expect(backgroundTasksExtension(bare)).toBeUndefined();
	});

	it("holds the package's bash back to session_start and forwards everything else", async () => {
		const registered: string[] = [];
		const sessionStart: Array<() => Promise<void>> = [];
		const bundled = (pi: BackgroundPi) => {
			pi.registerTool({ name: "bash" });
			pi.registerTool({ name: "bash_bg" });
			pi.registerTool({ name: "monitor" });
		};
		const pi = {
			registerTool: (tool: { name: string }) => registered.push(tool.name),
			on: (_event: "session_start", handler: () => Promise<void>) => sessionStart.push(handler),
		};
		backgroundTasksAdapter(bundled)(pi);
		// At load, Pi's conflict check sees no `bash` from this extension.
		expect(registered).toEqual(["bash_bg", "monitor"]);
		for (const handler of sessionStart) await handler();
		expect(registered).toEqual(["bash_bg", "monitor", "bash"]);
	});

	it("skips Pi's update banner in an installed package, but leaves it on in a source checkout", () => {
		// Pi's interactive mode asks pi.dev for a newer release and prints an
		// "Update Available" banner. In a source checkout that is a useful "bump the
		// pin" signal for the maintainer; in an installed package the version is
		// fixed by the dependency, so `pi update` cannot move it and the banner only
		// asks for something the operator cannot do. The published tarball carries
		// no `.git`, so the package root says which one this is.
		const flags = { allowMissingJev: true, safety: "high" as const, ui: "compact" as const, rest: [] };
		const installed = launchEnv(flags, true, { PATH: "/bin" }, tempDir("leanpi-installed-"));
		expect(installed).toEqual({ PATH: "/bin", PI_SKIP_VERSION_CHECK: "1", PI_CACHE_RETENTION: "long", LEANPI_NO_JEV: "1", LEANPI_JEV_WARNED: "1", LEANPI_SAFETY: "high" });
		const checkout = launchEnv(flags, true, { PATH: "/bin" }, PACKAGE_ROOT);
		expect(checkout).toEqual({ PATH: "/bin", PI_CACHE_RETENTION: "long", LEANPI_NO_JEV: "1", LEANPI_JEV_WARNED: "1", LEANPI_SAFETY: "high" });
		expect(sourceCheckout(PACKAGE_ROOT)).toBe(true);
	});

	it("checks for a newer LeanPi only in an installed package, on a TTY, off CI and not opted out", () => {
		// The installed layout (no `.git`) is where Pi's own banner is off and a
		// newer LeanPi is something the user can actually install.
		const installed = tempDir("leanpi-installed-");
		expect(shouldCheckForUpdate({ root: installed, argv: ["--print", "hi"], env: {}, isTTY: true })).toBe(true);
		// A source checkout has Pi's own banner as the maintainer's cue instead.
		expect(shouldCheckForUpdate({ root: PACKAGE_ROOT, argv: [], env: {}, isTTY: true })).toBe(false);
		// `--help`/`--version` print and exit; a redirected stderr is being parsed;
		// CI logs are not a terminal; the opt-out is the user's own answer.
		expect(shouldCheckForUpdate({ root: installed, argv: ["--version"], env: {}, isTTY: true })).toBe(false);
		expect(shouldCheckForUpdate({ root: installed, argv: [], env: {}, isTTY: false })).toBe(false);
		expect(shouldCheckForUpdate({ root: installed, argv: [], env: { CI: "1" }, isTTY: true })).toBe(false);
		expect(shouldCheckForUpdate({ root: installed, argv: [], env: { LEANPI_NO_UPDATE_CHECK: "1" }, isTTY: true })).toBe(false);
	});

	it("attaches the bundled extensions after LeanPi's own, and none that duplicate a LeanPi subsystem", () => {
		const plan = launchPlan([]);
		const attached = plan.args.filter((argument, index) => plan.args[index - 1] === "--extension");
		// LeanPi first: it registers the baseline tools and PRD-017's guard, and a
		// bundled extension that replaces a tool name needs that surface to exist.
		expect(attached[0]).toBe(plan.extension);
		// The `/usage` adapter follows LeanPi's own extension, then the bundled
		// extensions, then the frames.
		expect(attached.slice(1)).toEqual([join(PACKAGE_ROOT, "dist", "extensions", "local", "usage", "index.js"), ...bundledExtensions(), spinnerExtension(), foldCacheExtension()]);
		// Every bundled path is a real file, so Pi is never handed a missing one.
		for (const path of bundledExtensions()) expect(existsSync(path)).toBe(true);
		// Nothing LeanPi already owns: PRD-018 (LSP), PRD-019 (output reduction),
		// PRD-006 (MCP disclosure), `/context` and PRD-025 (todo) are not replaced
		// by a second implementation answering to no gate of ours.
		// `pi-context-view` is attached, but only through the adapter that renames
		// its command, so `/context` keeps one owner (PRD-059).
		const owned = ["pi-lsp", "pi-output-limits", "pi-mcp-adapter", "rpiv-todo"];
		for (const name of owned) expect(plan.args.join(" ")).not.toContain(name);
		expect(plan.args.join(" ")).not.toContain(join("dist", "extensions", "pi-context-view"));
	});

	it("attaches web search and the context view, the view as `/context-view` (PRD-059)", () => {
		const bundled = bundledExtensions(PACKAGE_ROOT, "plain");
		expect(bundled).toContain(join(PACKAGE_ROOT, "dist", "extensions", "local", "context-view", "index.js"));
		expect(bundled).toContain(join(PACKAGE_ROOT, "dist", "extensions", "pi-web-search", "src", "index.js"));
		const commands: string[] = [];
		const events: string[] = [];
		const pi = { registerCommand: (name: string) => commands.push(name), on: (event: string) => events.push(event) };
		contextViewAdapter((proxy: typeof pi) => {
			proxy.registerCommand("context", {});
			proxy.registerCommand("context-config", {});
			proxy.on("session_start");
		})(pi);
		expect(commands).toEqual(["context-view", "context-config"]);
		expect(events).toEqual(["session_start"]);
	});

	it("points web search at the opencode-go login only when the operator decided nothing (PRD-059)", () => {
		const bundledConfig = join(PACKAGE_ROOT, "extensions", "web-search", "opencode-go.json");
		const home = tempDir("leanpi-web-search-");
		const agentDir = join(home, ".pi", "agent");
		mkdirSync(agentDir, { recursive: true });
		// No opencode-go credential: the package keeps "use the current model".
		expect(webSearchEnv({ HOME: home }, PACKAGE_ROOT)).toEqual({});
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "test" } }));
		expect(webSearchEnv({ HOME: home }, PACKAGE_ROOT)).toEqual({ PI_WEB_SEARCH_CONFIG: bundledConfig });
		expect(webSearchEnv({ HOME: tempDir("leanpi-web-search-env-"), OPENCODE_API_KEY: "test" }, PACKAGE_ROOT)).toEqual({ PI_WEB_SEARCH_CONFIG: bundledConfig });
		// The operator's own choice wins, as a variable or as Pi's config file.
		expect(webSearchEnv({ HOME: home, PI_WEB_SEARCH_CONFIG: "/x.json" }, PACKAGE_ROOT)).toEqual({});
		writeFileSync(join(agentDir, "web-search.json"), "{}");
		expect(webSearchEnv({ HOME: home }, PACKAGE_ROOT)).toEqual({});
		expect(existsSync(bundledConfig)).toBe(true);
	});
});

/**
 * PRD-056: the auth readiness probe decides only whether to print a warning, so
 * it must not sit on the launcher's critical path. It runs from the Pi child's
 * `session_start`, which Pi fires after the editor is painted, and it must still
 * reach a user in an interactive and a `--print` run.
 */
describe("the backend-key warning after the editor paints (PRD-056)", () => {
	const VARIABLE = "LEANPI_TEST_ABSENT_BACKEND_KEY";
	const BACKEND = "leanpi-absent";
	const warning = `leanpi: backend "${BACKEND}" reads its key from $${VARIABLE}`;

	function host(): {
		pi: Record<string, unknown>;
		startup: Array<(event: unknown, ctx: unknown) => Promise<unknown>>;
		notices: string[];
		ctx: (hasUI: boolean) => Record<string, unknown>;
	} {
		const startup: Array<(event: unknown, ctx: unknown) => Promise<unknown>> = [];
		const notices: string[] = [];
		return {
			notices,
			startup,
			pi: {
				on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
					if (event === "session_start") startup.push(handler);
				},
				registerTool: () => {},
				registerCommand: () => {},
				registerProvider: () => {},
				setModel: async () => true,
				setThinkingLevel: () => {},
				setSessionName: () => {},
				getSessionName: () => undefined,
				appendEntry: () => {},
				getAllTools: () => [],
			},
			ctx: (hasUI: boolean) => ({
				hasUI,
				cwd: process.cwd(),
				sessionManager: { getSessionId: () => "pi-session" },
				getContextUsage: () => ({ tokens: 0, contextWindow: 200_000, percent: 0 }),
				modelRegistry: { find: () => undefined },
				ui: {
					notify: (message: string) => notices.push(message),
					setStatus: () => {},
					setWidget: () => {},
					input: async () => undefined,
				},
			}),
		};
	}

	function configAndEnv(): { cwd: string; env: NodeJS.ProcessEnv; config: ReturnType<typeof loadConfig> } {
		const { cwd } = fixtureRepo();
		writeConfig(cwd, {
			backends: { [BACKEND]: { type: "native", baseUrl: "https://example.test", api: "openai-completions", apiKey: VARIABLE } },
			models: { balanced: { backend: BACKEND, model: "cheap" } },
			lsp: { mode: "off" },
			jev: { mode: "disabled" },
		});
		const env = { HOME: tempDir("leanpi-home-"), PATH: "", XDG_CONFIG_HOME: join(tempDir("leanpi-xdg-"), ".config"), LEANPI_NO_JEV: "1" };
		return { cwd, env, config: loadConfig(cwd, {}, env) };
	}

	it("probes only from session_start, and still warns interactive and --print runs", async () => {
		const { cwd, env, config } = configAndEnv();

		// Interactive: the probe must not run while the first screen is being built.
		const interactive = host();
		attach(interactive.pi as never, { cwd, config, env: env as never });
		expect(interactive.notices).toEqual([]);
		await Promise.all(interactive.startup.map((handler) => handler({ reason: "startup" }, interactive.ctx(true))));
		await expect.poll(() => interactive.notices.join("\n"), { timeout: 10_000, interval: 50 }).toContain(warning);

		// `--print`: no editor and no later screen, so the line goes to stderr and
		// the handler waits for it rather than ending the session before it lands.
		const printed = host();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
		try {
			attach(printed.pi as never, { cwd, config, env: env as never });
			expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toContain(warning);
			await Promise.all(printed.startup.map((handler) => handler({ reason: "startup" }, printed.ctx(false))));
			expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain(warning);
		} finally {
			stderr.mockRestore();
		}
	});
});

/**
 * PRD-046: the retention flag has to survive all the way to the provider request.
 *
 * `launchEnv()` returning the key proves nothing — Pi is the one that reads it.
 * So this boots a real Pi session against a stub provider with the environment
 * the spawned child would have, and asserts on the body Pi actually sent.
 */
async function bodyWithRetention(base: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
	const backend = await startStubBackend([{ text: "ok" }]);
	const { cwd } = fixtureRepo();
	writeConfig(cwd, {
		backends: { local: nativeBackend(backend.baseUrl) },
		models: { balanced: { backend: "local", model: "cheap-fast" } },
	});
	const env = launchEnv(parseLeanPiFlags([]), false, base, PACKAGE_ROOT);
	const previous = process.env.PI_CACHE_RETENTION;
	if (env.PI_CACHE_RETENTION === undefined) delete process.env.PI_CACHE_RETENTION;
	else process.env.PI_CACHE_RETENTION = env.PI_CACHE_RETENTION;
	try {
		const session = await bootSession({ cwd, agentDir: tempDir("leanpi-cache-agent-") });
		try {
			await session.runTurn("say ok");
		} finally {
			session.session.dispose();
		}
		return backend.requests[0]!.body;
	} finally {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
		await backend.close();
	}
}

describe("the background extension's Ctrl+B", () => {
	it("takes Ctrl+B off Pi's default cursor-left, but not off a user's own binding", async () => {
		// Pi warns on every start when an extension shortcut shadows a built-in one.
		const { KeybindingsManager } = await import("@earendil-works/pi-tui");
		expect(new KeybindingsManager((await import("@earendil-works/pi-tui")).TUI_KEYBINDINGS).getKeys("tui.editor.cursorLeft")).toContain("ctrl+b");
		await import("../../extensions/background/index.ts");
		const { TUI_KEYBINDINGS } = await import("@earendil-works/pi-tui");
		expect(new KeybindingsManager(TUI_KEYBINDINGS).getKeys("tui.editor.cursorLeft")).toEqual(["left"]);
		const own = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.cursorLeft": ["left", "ctrl+b"] });
		expect(own.getKeys("tui.editor.cursorLeft")).toContain("ctrl+b");
	});
});

describe("long prompt-cache retention on the native path (PRD-046)", () => {
	it("sends long retention by default, and not when the operator sets short", async () => {
		const long = await bodyWithRetention({});
		expect(long.prompt_cache_retention).toBe("24h");
		expect(typeof long.prompt_cache_key).toBe("string");

		// The operator's own value wins: `short` must reach Pi unchanged, so the
		// extra write cost of a 1h TTL is never paid against their wishes.
		const short = await bodyWithRetention({ PI_CACHE_RETENTION: "short" });
		expect(short.prompt_cache_retention).toBeUndefined();
		expect(short.prompt_cache_key).toBeUndefined();
	});
});
