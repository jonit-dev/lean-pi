/**
 * LeanPi extension entry point (PRD-001).
 *
 * LeanPi is a Pi extension package, not a new harness: `activate(pi)` registers
 * the role→backend providers, the five baseline tools and the STATIC prefix on
 * the executor request path, and `createLeanPiSession()` is the programmatic
 * form of the same path so tests exercise production code rather than a fixture.
 *
 * The default export attaches LeanPi and its bundled delegation package.
 */
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { Type } from "typebox";
import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	getActivePrefix,
	isTurnInFlight,
	registerLane as registerTurnLane,
	runLanes,
	thinkingLevelFor,
	type Lane,
	type TurnContext,
	type TurnInput,
} from "./commands/session.js";
import { commandRegistry, type CommandContext, type CommandRegistry } from "./commands/registry.js";
import { registerJevCommands } from "./commands/jev.js";
import { registerThinkingFoldCommand } from "./commands/thinking-fold.js";
import { registerSubagentsLimitCommand } from "./commands/subagents-limit.js";
import { apiKeyFor, ConfigError, loadConfig, parseContext, toPiConfigValue, writeSkillsState } from "./core/config.js";
import { buildStaticPrefix } from "./core/instructions/prefix.js";
import { LEANPI_EXTENSION_NAME, LEANPI_VERSION } from "./core/package-info.js";
import { clearCapabilityProviders, compileRecordOf, registerCapabilityProvider, setCompilerContext } from "./compiler/index.js";
import { beginThinkingInstall, clearRoutePins, consumeInstalledThinkingLevel, endThinkingInstall, isThinkingInstall, noteInstalledThinkingLevel, routePins, setRoutePins } from "./compiler/pins.js";
import { installPermissionGuard, loadPermissionState, registerPermissionsCommand } from "./permissions/index.js";
import { registerCostCommand } from "./telemetry/index.js";
import { createToolSurface, mcpCallDefinition, mcpRequestDefinition, mcpToolDefinitions, registerMcpCommand, registerMcpDisclosure, resolveVendorServers, selectMcpTools, MCP_REQUEST_TOOL_NAME } from "./mcp/index.js";
import type { McpPool, SelectedMcpTool } from "./mcp/index.js";
import { createSessionHost, registerCommandSurface, PRD_OWNED_COMMANDS, type CommandSurface } from "./commands/index.js";
import { ensureGitIgnored, registerRuntimeVerifiers, worktreePermissionPrompt } from "./runtime/index.js";
import type { WorktreePermissionRequest } from "./runtime/index.js";
import type { BrowserFacility } from "./runtime/browser.js";
import { ownsExecutionLoop, ownsTurn, registerTurnLanesIfOwned, setLaneCollector } from "./commands/turn-lanes.js";
import type { ExecutionContract } from "./compiler/contract.js";
import {
	callsFromMessages,
	createRunCollector,
	emitRunTelemetry,
	failedRunResult,
	resolveCostConfig,
	runTurnWithTelemetry,
	type RunCollector,
	type RunVerdict,
} from "./telemetry/index.js";
import { createArtifactStore, type ArtifactStore } from "./context/artifacts.js";
import { compressToolImages, pruneImageHighWater } from "./context/image-budget.js";
import { dropRefusedImages, normalizeImageRefusal } from "./context/image-refusal.js";
import type { WorkingStateSources } from "./context/working-state.js";
import { reduceToolOutput } from "./rtk/index.js";
import {
	gateFromProofResult,
	itemsOf,
	registerTodoCommands,
	registerTodoTool,
	type TodoCarrier,
	type TodoGate,
} from "./todo/index.js";
import { createGoalStore, earlierGoalNotice, goalContinuation, goalTextSource, isRunningHere, registerGoalCommands, sessionCost } from "./goal/index.js";
import { registerReviewCommand, type ReviewCommandDeps } from "./review/index.js";
import { createLspProvider } from "./lsp/index.js";
import { LSP_TOOL_NAMES, registerLspTools } from "./lsp/tools.js";
import { createPrdAuthor, registerPrdCommandsLazily } from "./prd/dispatch.js";
import { readPrdState } from "./prd/state.js";
import { prdSuggestEnabled, setPrdSuggest } from "./cli/ui-settings.js";
import { aggregate } from "./verify/aggregate.js";
import type { EvidenceRecord } from "./verify/evidence.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { defaultRuntimeSkillRoots, defaultSkillRoots, scanSkills, createSkillControl, withoutSkillCatalog, type SkillRecord } from "./capabilities/skills.js";
import { bundledRoot } from "./skills/pack.js";
import { selectSkills } from "./capabilities/skill-select.js";
import { registerSkillsCommands } from "./commands/skills.js";
import { registerVerifyCommand } from "./commands/verify.js";
import { resolveRole, resolveRoleAvoiding } from "./core/roles.js";
import { LEANPI_STATUS_KEY, manualStatusLine, statusLine, type StatusInput } from "./cli/statusline.js";
import { piProviderFor, registerCliModel, registerSubscriptionModels, type CliProviderDeps } from "./backends/cli-provider.js";
import { learnedModels } from "./backends/learned-models.js";
import { classifyAssistantFailure, assistantOutcome, SessionLimits } from "./backends/session-limits.js";
import { detectSubscriptions } from "./backends/subscriptions.js";
import { rememberManual, restoreRememberedModel } from "./commands/model.js";
import { LEANPI_TODO_WIDGET_KEY, todoWidget, type TodoWidgetHost } from "./cli/todo-widget.js";
import { createRecap, isCompletedAssistant, type RecapController, type RecapRunner } from "./recap/index.js";
import { answerText, messageText } from "./commands/context.js";
import { outcomeLevel, renderTurnOutcome, type TurnJev } from "./cli/outcome.js";
import { BASELINE_TOOL_NAMES, YIELDED_TOOL_NAMES, compactUiAttached, registerBaselineTools } from "./core/tools.js";
import { backendKeyWarning, jevWarning, unusableBackendKeys } from "./cli/bootstrap.js";
import { resolveCredential } from "./jev/credentials.js";
import { createJevClient, type JevClient } from "./jev/client.js";
import { defaultLayaDeps, ensureLayaRuntime, layaProvider, layaStatus } from "./jev/laya.js";
import { typesafeProvider, type ControlPlaneProvider } from "./jev/provider.js";
import { createDecisionLog, decisionLogPath } from "./jev/log.js";
import type { CredentialEnv } from "./jev/credentials.js";
import { isModelRole, isThinkingLevel, type BackendRef, type JevProvider, type LeanPiConfig, type ModelRole } from "./core/types.js";
import { traceChildStartup } from "./cli/startup-trace.js";
import { SUBAGENT_ACTIVE_TOOL_NAMES, SUBAGENT_PARENT_TOOL_NAMES, prepareSubagents, subagentsFactory, type CapturedLimit } from "./subagents/index.js";
import { ensureRetryDefaults, RETRY_DEFAULTS } from "./cli/launch.js";
import { registerSubagentRouting } from "./subagents/route.js";
import { resetSubagentCard } from "./subagents/card.js";
import { resetAgentRunners } from "./subagents/agents.js";

/** PRD-044's answers; plain words, because not everyone knows what a PRD is. */
const PRD_SUGGEST_YES = "Yes, write a plan first";
const PRD_SUGGEST_NEVER = "No, and don't ask again";

/**
 * The host's `ask` channel for an isolated worktree, built from Pi's own UI.
 * `undefined` when no prompt is reachable, so an `ask` posture refuses exactly as
 * PRD-017's guard does without a UI.
 */
function uiWorktreeConfirm(ctx: { hasUI: boolean; ui: { confirm(title: string, message: string): Promise<boolean> } }): ((request: WorktreePermissionRequest) => Promise<boolean>) | undefined {
	if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") return undefined;
	const confirm = ctx.ui.confirm.bind(ctx.ui);
	return (request) => confirm("LeanPi worktree request", worktreePermissionPrompt(request));
}

export interface ActivateOptions {
	config?: LeanPiConfig;
	cwd?: string;
	/** Environment the credential store and `JEV_API_KEY` are read from. */
	env?: CredentialEnv;
	/** Command registry `/jev` registers into; PRD-016 extends the default one. */
	commands?: CommandRegistry;
	/** JEV transport seam: tests point the client at a stub endpoint. */
	jevTransport?: import("./jev/client.js").JevTransport;
	/** Control-plane provider seam (PRD-042): tests inject one instead of TypeSafe or Laya. */
	jevProvider?: import("./jev/provider.js").ControlPlaneProvider;
	/** Laya process/exec seam (PRD-042): tests drive the runtime lifecycle without Python. */
	layaDeps?: import("./jev/laya.js").LayaDeps;
	/** Recap seam: tests replace the one-shot recap call so no model is reached. */
	recapRunner?: RecapRunner;
	/**
	 * PRD-022's browser adapter. The installed Pi SDK exposes no browser, so the
	 * host that owns one injects it here; it travels per verification context to
	 * the browser/screenshot runners. Absent leaves them `unavailable`.
	 */
	browserFacility?: BrowserFacility | null;
}

/** What a booted LeanPi session exposes to its own lanes. */
export interface LeanPiActivation {
	readonly name: typeof LEANPI_EXTENSION_NAME;
	readonly version: string;
	readonly cwd: string;
	readonly config: LeanPiConfig;
	/** The five baseline tool names registered with the session (§44). */
	readonly tools: string[];
	/** Ordered lane registry used by the per-turn entry point. */
	registerLane(lane: Lane): void;
	/**
	 * The per-turn fan-in: the entry point hands each finished turn's context back
	 * so the command surfaces and the todo gate read the turn that just ran. Called
	 * by both entry points — the interactive hook and `createLeanPiSession()`.
	 */
	observeTurn(context: TurnContext): void;
	/** The session's todo list (PRD-025): the state `/todo` writes and prompts carry. */
	readonly todo: TodoCarrier;
	/** PRD-014's working-state sources, read live by every assembled prompt. */
	readonly workingStateSources: WorkingStateSources;
	/** The JEV control plane, handed to lanes by reference — never a tool. */
	readonly jev: JevClient;
	/** The MCP tools registered at startup, available after mcpReady. */
	mcpToolNames(): string[];
	/** Resolves when the startup MCP tool set is registered. */
	mcpReady(): Promise<void>;
	/**
	 * PRD-041: record the limit `subagentsFactory` captured for this session so
	 * `/subagents-limit` shows the value this session attached with. Called by
	 * the attach entries after `activate`; absent (bare activation) leaves the
	 * command reading the agent dir alone.
	 */
	noteSubagentCapture?(captured: CapturedLimit): void;
}

/** Every level Pi knows, in its order: the picker offers all of them. */
const EFFORT_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Pi hides a level its map sets to `null`, and `xhigh`/`max` unless mapped. A
 * level the catalog has no value for is sent by its own name, as Pi does for
 * an unmapped level, so the operator chooses and the endpoint decides.
 */
function allEffortLevels(catalog: Model<Api>["thinkingLevelMap"]): Model<Api>["thinkingLevelMap"] {
	return Object.fromEntries(EFFORT_LEVELS.map((level) => [level, catalog?.[level] ?? level]));
}

/** Register one Pi provider per `native` backend; every role on it becomes selectable. */
function registerBackends(pi: ExtensionAPI, config: LeanPiConfig, env: NodeJS.ProcessEnv = process.env): void {
	const searchModel = webSearchModel(env);
	const modelsByBackend = new Map<string, Set<string>>();
	for (const [role, entry] of Object.entries(config.models)) {
		// Only role keys bind a model; `models.specialists` (FR-047) binds a role.
		if (!isModelRole(role) || !entry) continue;
		const set = modelsByBackend.get(entry.backend) ?? new Set<string>();
		set.add(entry.model);
		modelsByBackend.set(entry.backend, set);
	}

	for (const [name, backend] of Object.entries(config.backends)) {
		if (backend.type !== "native" || backend.enabled === false) continue;
		const declared = modelsByBackend.get(name);
		if (!declared || declared.size === 0) continue;
		if (typeof backend.baseUrl !== "string" || backend.baseUrl.length === 0) {
			throw new ConfigError("baseUrl is required for native backends", `backends.${name}`);
		}
		// Registering over one of Pi's own providers replaces its catalog, and with
		// it each model's thinking steps; the catalog's values are kept below.
		const builtin = builtinProviders().find((provider) => provider.id === name)?.getModels() ?? [];
		// Providers that require a routing header (OpenCode Go wants
		// `x-opencode-session`) are reachable without a code change: Pi resolves each
		// value through the same rule it uses for the key, and
		// `toPiConfigValue()` reconciles that rule with LeanPi's env-name syntax.
		const headers = backend.headers;
		const declaredHeaders = headers !== null && typeof headers === "object" && !Array.isArray(headers) ? headers : null;
		// Pi detects a vendor's dialect from the provider id and base URL, and this
		// provider is registered under the operator's own name for it, so an
		// endpoint that does not speak OpenAI's `reasoning_effort` has to say so.
		// Without the declaration Pi sends no thinking control at all and the model
		// thinks at the server's default on every call.
		const compat = backend.compat !== null && typeof backend.compat === "object" && !Array.isArray(backend.compat) ? (backend.compat as Model<Api>["compat"]) : undefined;
		pi.registerProvider(name, {
			name: backend.name ?? name,
			baseUrl: backend.baseUrl,
			// Only when the config names one *and* the machine can supply it. The
			// old default — the literal `LEANPI_BACKEND_API_KEY` — is not an env var
			// anywhere, so `toPiConfigValue` passed the name through as the key and
			// the provider answered `401 Invalid API key`. The same happens to a
			// declared `apiKey: SOME_VAR` in a shell that does not export it.
			// Registering no key instead lets Pi use the credential it holds for
			// that provider, and if it holds none the error is Pi's own auth
			// message rather than a 401 about a key nobody set.
			...(apiKeyFor(backend.apiKey, env) ?? {}),
			api: backend.api ?? "openai-completions",
			...(declaredHeaders === null
				? {}
				: { headers: Object.fromEntries(Object.entries(declaredHeaders).map(([key, value]) => [key, typeof value === "string" ? toPiConfigValue(value) : value])) }),
			models: [...declared].map((id) => ({
				thinkingLevelMap: allEffortLevels(builtin.find((model) => model.id === id)?.thinkingLevelMap),
				id,
				name: id,
				reasoning: backend.reasoning === true,
				...(compat === undefined ? {} : { compat }),
				input: (backend.input as ("text" | "image")[] | undefined) ?? ["text"],
				// Pi prices every part of the card, so a rate the card omits is
				// multiplied by `undefined`: `NaN` in the sum, `null` on the wire.
				// That is the state 16,105 mined opencode-go messages were in —
				// `cost.total: null` with input and output priced (PRD-058) — because
				// the shipped card declares no cache-write rate. Default the four;
				// the operator's declared rates win.
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					...(backend.cost as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined),
				},
				contextWindow: (backend.contextWindow as number | undefined) ?? 128_000,
				maxTokens: (backend.maxTokens as number | undefined) ?? 8_192,
			})).concat(
				searchModel?.provider === name && !declared.has(searchModel.model)
					? builtin.filter((model) => model.id === searchModel.model).map((model) => ({ ...model, thinkingLevelMap: allEffortLevels(model.thinkingLevelMap) }))
					: [],
			),
		});
	}
}

/**
 * The model `pi-web-search` is configured to search with (PRD-059), read the
 * way the package reads it: `PI_WEB_SEARCH_CONFIG`, else
 * `<agentDir>/web-search.json`. Registering a backend over one of Pi's own
 * providers replaces its catalog, so `registerBackends` keeps this one catalog
 * entry — with its own `api` and `baseUrl` — or the package reports
 * "model was not found" on the login it was pointed at.
 */
function webSearchModel(env: NodeJS.ProcessEnv): { provider: string; model: string } | undefined {
	try {
		const parsed = JSON.parse(readFileSync(env.PI_WEB_SEARCH_CONFIG ?? join(getAgentDir(), "web-search.json"), "utf8")) as { provider?: unknown; model?: unknown; modelId?: unknown };
		const model = parsed.model ?? parsed.modelId;
		return typeof parsed.provider === "string" && typeof model === "string" ? { provider: parsed.provider, model } : undefined;
	} catch {
		// No config, or one the package itself reports as invalid.
		return undefined;
	}
}

/**
 * Prepend the turn's assembled context to the request Pi is about to send. The
 * STATIC prefix always heads the message list, so its bytes are cacheable and
 * byte-stable across tasks in a session (§22).
 */
export function installExecutorPrefix(pi: ExtensionAPI, fallbackPrefix: () => string): void {
	pi.on("before_provider_request", (event) => {
		const text = getActivePrefix() || fallbackPrefix();
		if (text.length === 0) return;
		const payload = event.payload as
			| { messages?: Array<{ role?: string; content?: unknown }>; instructions?: unknown; systemInstruction?: unknown; system?: Array<{ text?: unknown }> }
			| undefined;
		if (!payload) return;
		// The system prompt travels outside `messages` on these APIs; when it does,
		// prepend there. Bedrock's `messages` reject a system role, so the prefix
		// must never be unshifted onto it.
		if (typeof payload.instructions === "string") {
			payload.instructions = `${text}\n\n${payload.instructions}`;
			return;
		}
		if (typeof payload.systemInstruction === "string") {
			payload.systemInstruction = `${text}\n\n${payload.systemInstruction}`;
			return;
		}
		if (Array.isArray(payload.system)) {
			const [first] = payload.system;
			if (first && typeof first.text === "string") {
				first.text = `${text}\n\n${first.text}`;
				return;
			}
			payload.system.unshift({ text });
			return;
		}
		const messages = payload.messages;
		if (!Array.isArray(messages) || messages.length === 0) return;
		const [first] = messages;
		if (first.role === "system" && typeof first.content === "string") {
			first.content = `${text}\n\n${first.content}`;
			return;
		}
		messages.unshift({ role: "system", content: text });
	});
}

/**
 * The tool-output boundary (PRD-014 AC-1, PRD-019 FR-110–113): every tool result
 * passes through PRD-019's reducer, which captures the raw bytes into PRD-014's
 * artifact store first and then decides, per the configured mode, whether the
 * executor sees the raw text or a bounded summary ending in the `artifact://`
 * reference. This is the hook PRD-019's consumer flow names; the reducer is the
 * only caller of `capture()` on this path, so nothing is stored twice.
 */
function installToolOutputPipeline(
	pi: ExtensionAPI,
	deps: { artifacts: ArtifactStore; cwd: string; config: LeanPiConfig; jev: Pick<JevClient, "ask" | "fallbackCount"> & Partial<Pick<JevClient, "getMode">> },
): void {
	pi.on("tool_result", async (event) => {
		const text = event.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		const input = { output: text, kind: event.toolName, sourceRef: `${event.toolName}:${event.toolCallId}` };
		if (text.length > 0 && event.toolName === MCP_REQUEST_TOOL_NAME) {
			// The model needs the full schema in context to build its next call.
			deps.artifacts.capture(input);
			return undefined;
		}
		const reduced = text.length === 0 ? undefined : await reduceToolOutput(input, { store: deps.artifacts, config: deps.config, cwd: deps.cwd, jev: deps.jev });
		const textChanged = reduced !== undefined && reduced.text !== text;
		const content = textChanged
			? [{ type: "text" as const, text: reduced.text }, ...event.content.filter((part) => part.type !== "text")]
			: event.content;
		const compressed = await compressToolImages(content, deps.artifacts, deps.config.context, input.sourceRef);
		if (!compressed && !textChanged) return undefined;
		return { content: compressed ?? content, ...(textChanged ? {} : { structuredContent: event.structuredContent }) };
	});
}

/**
 * The §52 verdict a turn's own outcome supports. It claims exactly what the turn
 * produced: PRD-009's aggregate for verification, PRD-010's decision when the
 * gate ran, PRD-011's level/verdict when a reviewer ran. A turn that compiled no
 * contract claims nothing, which is why `success` requires the executor to have
 * finished and any proof gate that did run to have passed.
 */
function verdictOf(context: TurnContext): RunVerdict {
	const executor = context.executor;
	const review = executor?.review;
	return {
		verification: executor ? aggregate(executor.evidence) : "not_run",
		proof_gate: context.proof?.decision ?? "not_run",
		reviewer: review === undefined || review.skipped ? "not_run" : (review.verdict?.decision ?? "not_run"),
		success: executor?.status === "completed" && (context.proof === undefined || context.proof.decision === "PASS"),
	};
}

/**
 * PRD-014's working-state sources, wired to the state this activation actually
 * holds: the goal the user set, the active PRD's criteria, what the last turn
 * changed and what failed, and the items the todo list has not closed. Every
 * field reads live state, so a `/goal`, `/todo` or `/prd` between two turns
 * changes the next prompt without anything being copied at activation time.
 */
function workingStateSourcesFor(state: {
	cwd: string;
	todo: TodoCarrier;
	lastContext: () => TurnContext | undefined;
	/** Only this session's goal steers this session's turns. */
	sessionId?: string;
}): WorkingStateSources {
	const goalStore = createGoalStore(state.cwd);
	const evidence = (): readonly EvidenceRecord[] => state.lastContext()?.executor?.evidence ?? [];
	return {
		goal: goalTextSource(goalStore, state.sessionId),
		acceptance: () => readPrdState(state.cwd)?.criteria.map((criterion) => `${criterion.id}: ${criterion.text}`) ?? [],
		filesTouched: () => state.lastContext()?.executor?.changedFiles ?? [],
		failingEvidence: () => {
			const record = evidence().find((entry) => entry.status !== "pass");
			return record ? { summary: `${record.kind} ${record.status} (${record.scope})`, workspaceHash: record.workspaceHash } : null;
		},
		verificationByKind: () => Object.fromEntries(evidence().map((record) => [record.kind, record.status])),
		attempts: () => state.lastContext()?.executor?.invocations.length ?? 0,
		unresolved: () =>
			itemsOf(state.todo)
				.filter((item) => item.status !== "done" && item.status !== "dropped")
				.map((item) => `${item.id}: ${item.text}`),
	};
}

/**
 * The expand affordance PRD-014 AC-2 requires. Once the tool-output pipeline
 * replaces a large result with a compact record, the only way back to the bytes
 * is a reference read — this tool is that read, and without it every
 * `artifact://` an executor sees would be unrecoverable from the session.
 * Registered next to the baseline surface, so it is present whenever the
 * pipeline can produce a reference.
 */
export const ARTIFACT_TOOL_NAME = "artifact";

function installArtifactTool(pi: ExtensionAPI, artifacts: ArtifactStore): void {
	pi.registerTool({
		name: ARTIFACT_TOOL_NAME,
		label: ARTIFACT_TOOL_NAME,
		description: "Read the full bytes behind an `artifact://` reference a compacted tool result left behind.",
		parameters: Type.Object({ ref: Type.String({ description: "An `artifact://<kind>/<id>` reference." }) }),
		execute: async (_id, params) => {
			const ref = String((params as { ref?: unknown }).ref ?? "");
			try {
				return { content: [{ type: "text" as const, text: artifacts.expand(ref).toString("utf8") }], details: { ref } };
			} catch (error) {
				return {
					content: [{ type: "text" as const, text: `${ref} is not stored: ${error instanceof Error ? error.message : String(error)}` }],
					details: { ref },
				};
			}
		},
	});
}

/**
 * Put LeanPi's registry on the user's `/` key.
 *
 * One Pi command per registered LeanPi command, dispatched through the same
 * registry `/help` renders, so there is still exactly one dispatcher and no
 * second copy of any handler.
 *
 * Pi resolves extension commands *before* its own (`agent-session.prompt`), so
 * a bridged name Pi also ships would silently replace Pi's. No registered name
 * collides: LeanPi's deterministic reduction is `/compact-refs`, not
 * `/compact`.
 *
 * The live session facts travel on `CommandContext.session` rather than through
 * the surface's session host: Pi hands extensions a *read-only* manager per
 * invocation, while the host holds LeanPi's own manager, and a command that
 * reported the latter's empty history as the session's was the source of
 * `/context`'s invented totals.
 */
function bridgeCommands(pi: ExtensionAPI, commands: CommandRegistry, cwd: string, after: (ctx: TodoWidgetHost & EffortPickContext) => void, cli: CliProviderDeps): void {
	for (const command of commands.entries()) {
		pi.registerCommand(command.name, {
			description: command.summary.length > 0 ? command.summary : command.usage,
			handler: async (args, ctx) => {
				const usage = ctx.getContextUsage();
				const result = await commands.dispatch(`${command.name} ${args}`, {
					cwd,
					...(ctx.hasUI ? { prompt: (message: string) => ctx.ui.input(message) } : {}),
					// Guarded on the method, not on `hasUI`: a mode can have a UI and
					// still not draw overlays, and `/model` has a printed listing for
					// exactly that case.
					...(ctx.hasUI && ctx.ui.custom ? { custom: ctx.ui.custom.bind(ctx.ui) as CommandContext["custom"] } : {}),
					notify: (message: string) => ctx.ui.notify(message, "info"),
					// `/recap`'s whole output is a widget; the host it draws on travels with
					// the invocation, because only Pi's live context can set it.
					...(ctx.hasUI ? { recapHost: { ui: ctx.ui, hasUI: ctx.hasUI, sessionManager: ctx.sessionManager } } : {}),
					// PRD-048 Phase 2: `/model` needs Pi's own model surface to switch a
					// native pick and redraw the footer at pin time, not on the next turn.
					footer: {
						setStatus: (text: string | undefined) => ctx.ui.setStatus(LEANPI_STATUS_KEY, text),
						setModel: async (pin: BackendRef) => {
							if (pin.type === "external_harness") registerCliModel(pi, cli, pin);
							const found = ctx.modelRegistry.find(piProviderFor(pin), pin.model);
							return found ? pi.setModel(found) : false;
						},
						current: () => (ctx.model ? { backend: ctx.model.provider, model: ctx.model.id, type: "native" as const } : undefined),
					},
					session: {
						id: ctx.sessionManager.getSessionId(),
						contextTokens: usage?.tokens ?? null,
						contextWindow: usage?.contextWindow ?? 0,
						...(ctx.model ? { model: `${ctx.model.provider}/${ctx.model.id}` } : {}),
						...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
					},
				});
				ctx.ui.notify(result.text, result.ok ? "info" : "error");
				// A command that starts work sends its own prompt. Without this
				// `/goal <task>` only wrote the goal file and the session sat idle
				// until the user typed again.
				if (result.start) {
					pi.sendUserMessage(result.start, ctx.isIdle() ? {} : { deliverAs: "followUp" });
				}
				// `/todo` and `/goal` both write the list; the widget above the editor
				// is a snapshot, so it is re-rendered once every command has run.
				after(ctx);
			},
		});
	}
}

/**
 * `/clear` is the word users reach for when they mean `/new`. Pi ships the
 * session replacement under `/new` but not the alias, so this calls Pi's own
 * `ctx.newSession()` — the same runtime call `/new` makes — rather than a
 * weaker re-implementation. It is registered straight onto Pi and stays out of
 * LeanPi's registry on purpose: `/help` lists LeanPi's surface, this is Pi's
 * session action.
 */
function registerClearAlias(pi: ExtensionAPI): void {
	pi.registerCommand("clear", {
		description: "Start a new session (same as /new)",
		handler: async (_args, ctx) => {
			// Terminal: after replacement the old `ctx` is stale, so the handler
			// must not touch it again (Pi's session-replacement footgun).
			await ctx.newSession();
		},
	});
}

/** `/effort`: the same setting as Pi's `/thinking`, under a second name. */
function registerEffortAlias(pi: ExtensionAPI, onPick: (level: ThinkingLevel, ctx: ExtensionCommandContext) => void): void {
	pi.registerCommand("effort", {
		description: "Set the thinking level (same as /thinking)",
		getArgumentCompletions: (prefix: string) => EFFORT_LEVELS.filter((level) => level.startsWith(prefix)).map((level) => ({ value: level, label: level })),
		handler: async (args, ctx) => {
			const asked = args.trim().toLowerCase() || (await ctx.ui.select("Effort", [...EFFORT_LEVELS]));
			if (asked === undefined) return;
			if (!EFFORT_LEVELS.includes(asked as ThinkingLevel)) {
				ctx.ui.notify(`Unknown effort "${asked}". Levels: ${EFFORT_LEVELS.join(", ")}.`, "error");
				return;
			}
			pi.setThinkingLevel(asked as ThinkingLevel);
			// Pi clamps to the model's own steps: report the level it kept.
			const kept = pi.getThinkingLevel();
			// A level that did not change emits no select event, so the pick is
			// announced here as well; the event handler is idempotent.
			onPick(kept, ctx);
			ctx.ui.notify(`Effort: ${kept}`, "info");
		},
	});
}

/** Whether Pi's clamp of a hand-picked level was already reported. */
let clampReported = false;

/**
 * Install the operator's hand-picked level. Pi clamps a level the model cannot
 * think at; that is fine, but the operator asked for this one, so it is said
 * once rather than silently run lower.
 */
function installEffortPin(pi: Pick<ExtensionAPI, "getThinkingLevel" | "setThinkingLevel">, level: ThinkingLevel): void {
	const before = pi.getThinkingLevel();
	pi.setThinkingLevel(level);
	const after = pi.getThinkingLevel();
	noteInstalledThinkingLevel(before, after);
	if (after !== level && !clampReported) {
		clampReported = true;
		process.stderr.write(`leanpi: the session model cannot think at "${level}"; Pi runs it at "${after}"\n`);
	}
}

/**
 * Session-lifecycle hooks (F7): `session_start` → `session_shutdown`, in
 * registration order. Extracted from `activate()` with no behavior change;
 * everything the closures need travels on the explicit context object. Named
 * `deps` (not `ctx`) so Pi's per-hook `ctx` keeps its original name inside.
 */
function installSessionHooks(
	pi: ExtensionAPI,
	deps: {
		surface: CommandSurface;
		recap: RecapController;
		jev: JevClient;
		mcp: McpPool;
		provider: () => ControlPlaneProvider | undefined;
		config: LeanPiConfig;
		env: NodeJS.ProcessEnv & CredentialEnv;
		cwd: string;
		sessionId: () => string;
	},
): void {
	// First run without a resolved key warns exactly once; the harness keeps
	// running on deterministic fallback. A session that starts on a session Pi
	// switched to (`/new`, `/resume`, `/fork`) keeps the extension but not the
	// previous session's pins: the route overrides and the recorded contract
	// belonged to the conversation that just went away.
	pi.on("session_start", async (event, ctx) => {
		// PRD-064: a goal left running by an earlier session reaches no prompt here,
		// and its silence read as data loss: say once, at start, what bare `/goal`
		// already answers when asked. No auto-resume — the owner decides.
		const stored = createGoalStore(deps.cwd).load();
		if (stored && (stored.active || stored.blocked) && stored.session_id !== deps.sessionId()) ctx.ui.notify(earlierGoalNotice(stored), "warning");
		// PRD-056: the launcher used to block on `pi auth check` only to decide
		// whether to print this warning. Pi fires `session_start` after the editor
		// is painted, so the probe runs here instead; interactive sessions do not
		// await it, and a failure is silent because it only suppresses a warning.
		if (event.reason === "startup") {
			const keys = unusableBackendKeys(deps.config, deps.env);
			if (ctx.hasUI) {
				void keys
					.then((unusable) => {
						if (unusable.length > 0) ctx.ui.notify(unusable.map(backendKeyWarning).join("\n"), "warning");
					})
					.catch(() => {});
			} else {
				// `--print` has no later screen to lose the line on and exits with the
				// turn, so this surface waits for the probe rather than dropping it.
				for (const entry of await keys.catch(() => [])) process.stderr.write(`${backendKeyWarning(entry)}\n`);
			}
		}
		if (event.reason !== "startup") {
			deps.surface.resetSessionState();
			// A session's call signs and the agent profiles it read belong to the
			// conversation that just went away (PRD-052).
			resetSubagentCard();
			resetAgentRunners();
			// Manual survives a session switch; other route pins still reset.
			const { model, previousModel, effort } = routePins();
			clearRoutePins();
			setRoutePins({ model, previousModel, effort });
			// A switch invalidates the previous session's turn, cache and in-flight
			// generation *before* the new session's persisted recap is restored: the
			// old session's input must not answer `/recap` for the new one.
			deps.recap.reset(ctx);
		}
		// A remembered or switched-to Manual pin is visible before the next turn.
		const manualPin = routePins().model;
		// Pi dispatches `thinking_level_select` from inside `setModel` and
		// `setThinkingLevel`, before LeanPi can record what it installed. The window
		// plus the marker keep this restore from being recorded as a fresh pick.
		beginThinkingInstall();
		try {
			if (manualPin) {
				// Pi's footer names Pi's model: switch to the pin now, not on the first turn —
				// after keeping the model Pi started on, which `/model auto` restores.
				if (routePins().previousModel === undefined && ctx.model) {
					setRoutePins({ previousModel: { backend: ctx.model.provider, model: ctx.model.id, type: "native" } });
				}
				const found = ctx.modelRegistry.find(piProviderFor(manualPin), manualPin.model);
				if (found) await pi.setModel(found);
			}
			// The remembered effort, installed after `setModel` — which resets Pi's level
			// to the model's own default — so the first turn already thinks as the
			// operator chose.
			const effortPin = routePins().effort;
			if (effortPin !== undefined) installEffortPin(pi, effortPin);
		} finally {
			endThinkingInstall();
		}
		const effortPin = routePins().effort;
		// An effort pin alone is Manual too: the model still routes, the level does not.
		if (manualPin || effortPin !== undefined) {
			const shown = manualPin ?? (ctx.model ? { backend: ctx.model.provider, model: ctx.model.id, type: "native" as const } : resolveRole(deps.config, "balanced"));
			ctx.ui.setStatus(LEANPI_STATUS_KEY, manualStatusLine(shown, true, undefined, effortPin));
		}
		// PRD-042: a local control plane has to be provisioned and started, and
		// doing it here means the first turn is not the thing that waits for a
		// multi-GB download. `resolve()` is the provider's own memoized entry point,
		// so this and the first `ask()` share one attempt; a failure is reported
		// once and the sites fall back, exactly as an unreachable TypeSafe would.
		if (deps.jev.providerName() === "laya" && deps.jev.getMode() !== "disabled") {
			void Promise.resolve()
				.then(() => deps.provider()?.resolve())
				.then(
					() => ctx.hasUI && ctx.ui.notify("Laya control plane ready (local).", "info"),
					(error: unknown) => ctx.hasUI && ctx.ui.notify(`Laya control plane unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning"),
				);
		}
		// The recap survives the session: the newest persisted one is shown again
		// on resume without a model call. Reading it first means a session that
		// cannot warn still shows what it was doing.
		deps.recap.restore(ctx);
		if (!ctx.hasUI) return;
		// Asking for a credential the session is configured never to use is the
		// warning equivalent of the `--no-jev` bug above.
		if (deps.jev.getMode() === "disabled") return;
		if (resolveCredential(deps.config, deps.env, deps.cwd).key !== null) return;
		// A run launched through `leanpi` already printed these lines under the
		// banner; the flag keeps the user from reading them twice.
		if (deps.env.LEANPI_JEV_WARNED === "1") return;
		const warning = jevWarning("not configured");
		if (warning) ctx.ui.notify(warning.join("\n"), "warning");
	});

	// Pi's `navigateTree` moves the active leaf to another branch. The recap on
	// screen belongs to the branch that was active: reset drops the previous
	// branch's turn/cache and invalidates its in-flight generation, then restore
	// reads the recap on the branch just navigated to. Without this the old
	// branch's recap stays on screen and answers a manual `/recap`.
	pi.on("session_tree", (_event, ctx) => {
		deps.recap.reset(ctx);
		deps.recap.restore(ctx);
	});

	pi.on("session_shutdown", async () => {
		// A local control plane owns a child process; a session switch (`/new`,
		// `/resume`, `/fork`) rebinds the extension, so the old server must go with
		// it or every switch leaks a multi-GB model. A no-op for TypeSafe.
		await deps.jev.dispose();
		// Every MCP server the session started is a child whose stdio holds the
		// event loop open: `leanpi -p` would answer and then never exit.
		await deps.mcp.disconnectAll();
	});
}

/**
 * What a footer redraw needs from Pi's context. Both the event and command
 * contexts carry these, so one helper serves the selector and `/effort`.
 */
interface EffortPickContext {
	model?: { provider: string; id: string } | undefined;
	getContextUsage?: () => { percent: number | null } | undefined;
	ui: { setStatus?: (key: string, text: string | undefined) => void };
}

/**
 * Per-turn hooks (F7): `input` → `before_agent_start` → `agent_start` →
 * `agent_end` → `agent_settled`, in registration order. Extracted from
 * `activate()` with no behavior change. The in-flight holders (`pendingRun`,
 * `settledMessages`) lived as `activate()` locals; they live here now, owned by
 * the hooks that write and read them.
 */
function installTurnHooks(
	pi: ExtensionAPI,
	deps: {
		config: LeanPiConfig;
		cwd: string;
		env: NodeJS.ProcessEnv & CredentialEnv;
		commands: CommandRegistry;
		jev: JevClient;
		sessionId: () => string;
		recap: RecapController;
		todo: TodoCarrier;
		workingStateSources: WorkingStateSources;
		observeTurn: (context: TurnContext) => void;
		statusExtras: (hookCtx: { getContextUsage: () => { percent: number | null } | undefined }) => {
			cost: number;
			goal?: string;
			contextPercent?: number;
			degraded?: string;
		};
		showTodo: (hookCtx: TodoWidgetHost) => void;
	},
): (ctx: EffortPickContext) => void {
	// The run that is still open: a compiled turn's collector and context, held from
	// `before_agent_start` until `agent_settled` reports the complete turn.
	let pendingRun: { collector: RunCollector; context: TurnContext; backend?: string; pinned?: boolean; retried?: boolean } | undefined;
	// Attempts accumulate until the logical user turn settles, including a quota fallback.
	let settledMessages: AgentMessage[] = [];
	let fallbackNotice: string | undefined;
	// Which backend Pi's own loop just failed on (a 402/429), so the next turn's
	// role resolution walks the ladder past it instead of failing the same way.
	const sessionLimits = new SessionLimits();
	// The footer's last routed line, redrawn when the operator changes the
	// thinking level between turns: until then it named the routed level.
	let lastStatus: StatusInput | undefined;
	// The level LeanPi last left Pi at, and on which model. A different level on
	// the same model at the next turn is one the operator picked by hand: Pi has
	// no hook that tells its own selector apart from LeanPi's `setThinkingLevel`.
	let applied: { model: string | undefined; level: ThinkingLevel } | undefined;
	const modelKey = (model: { provider: string; id: string } | undefined): string | undefined => (model ? `${model.provider}/${model.id}` : undefined);

	/**
	 * Install a level LeanPi decided on. Pi dispatches `thinking_level_select`
	 * from inside `setThinkingLevel`, so the window is what keeps the compiled
	 * effort from being pinned as a hand pick; the marker covers an event Pi
	 * delivers after the window closed.
	 */
	const installThinkingLevel = (level: ThinkingLevel): void => {
		const before = pi.getThinkingLevel();
		beginThinkingInstall();
		try {
			pi.setThinkingLevel(level);
		} finally {
			endThinkingInstall();
		}
		noteInstalledThinkingLevel(before, pi.getThinkingLevel());
	};

	/**
	 * Save the Manual picks the next start comes back to: the `/model` pin and the
	 * level the operator chose by hand. Called wherever one of them is set.
	 */
	const rememberPins = (): void => rememberManual(deps.config, deps.env, { model: routePins().model, effort: routePins().effort });

	/**
	 * A hand-picked effort: pin it and say `Manual` at once, with no turn in
	 * between. The pin is what keeps the level through later turns; the line is
	 * what tells the operator the router is no longer deciding it.
	 */
	const pinEffort = (level: ThinkingLevel, ctx: EffortPickContext): void => {
		setRoutePins({ effort: level }, deps.sessionId());
		rememberPins();
		const setStatus = ctx.ui.setStatus;
		// The pin is the behaviour; the line is the feedback. A context with no UI
		// (an SDK call, a headless command) still gets the pin.
		if (!setStatus) return;
		if (lastStatus) {
			lastStatus = { ...lastStatus, effort: level, manual: true };
			setStatus(LEANPI_STATUS_KEY, statusLine(lastStatus));
			return;
		}
		// No turn has drawn a line yet: name the model Pi is on, so the pick is
		// visible before the first message is sent.
		const pin =
			routePins().model ??
			(ctx.model ? { backend: ctx.model.provider, model: ctx.model.id, type: "native" as const } : resolveRole(deps.config, "balanced"));
		const goal = ctx.getContextUsage ? deps.statusExtras({ getContextUsage: ctx.getContextUsage }).goal : undefined;
		setStatus(LEANPI_STATUS_KEY, manualStatusLine(pin, true, goal, level));
	};

	pi.on("thinking_level_select", (event, ctx) => {
		// A pick before the first turn: the level it replaced is the baseline.
		applied ??= { model: modelKey(ctx.model), level: event.previousLevel };
		// Inside LeanPi's own turn, or its own `setModel`/effort install, the level
		// is being reconfigured by the harness, never picked by the operator.
		if (isTurnInFlight() || isThinkingInstall() || consumeInstalledThinkingLevel(event.level)) return;
		// Pi resets the level inside `setModel`; a change that arrives with a new
		// model is that model's default, not a pick.
		if (applied.model !== modelKey(ctx.model)) {
			applied = { model: modelKey(ctx.model), level: event.level };
			return;
		}
		pinEffort(event.level, ctx);
	});

	// The turn, when LeanPi owns the loop (PRD-007 on an external-harness
	// configuration).
	//
	// Before this, the executor lane ran inside `before_agent_start`: it spawned
	// the vendor, verified, reviewed and gated — and then returned, so Pi's own
	// loop answered the same prompt a second time with a second model. The user
	// paid twice, saw only Pi's answer, and the proof gate had run against a
	// workspace another model was about to edit. `action: "handled"` is Pi's own
	// way for an extension to *be* the turn, so the work and the answer are the
	// same event.
	//
	// Native configurations return early: there Pi's loop is the executor by
	// design (§23) and `before_agent_start` below is where the turn is compiled.
	// A `/model` pin, native or CLI, returns early too: the pin is a model in Pi's
	// own registry (PRD-051), so Pi's loop runs it on any configuration.
	pi.on("input", async (event, ctx) => {
		// A new prompt invalidates the previous turn's recap before anything runs.
		deps.recap.clear(ctx);
		// The recap for this prompt is written below; Pi's loop is not the path here.
		if (!pendingRun) settledMessages = [];
		if (!ownsTurn(deps.config)) return;
		// `runTurn()` drives the lanes itself; this hook must not run them again
		// for the prompt that entry point is about to send.
		if (isTurnInFlight()) return;
		const collector = createRunCollector({ taskId: event.text.slice(0, 64), sessionId: deps.sessionId() });
		setLaneCollector(collector);
		// A vendor turn is tens of seconds with nothing on screen. The status line
		// is the only progress surface Pi gives an extension that is not itself
		// streaming, so the lanes report their phase into it.
		const progress = (phase: string): void => ctx.ui.setStatus(LEANPI_STATUS_KEY, `LeanPi: ${phase}`);
		// Counters are cumulative for the session; the turn's share is the delta.
		const jevBefore = { answered: deps.jev.answeredCount(), fellBack: deps.jev.fallbackCount() };
		const turnJev = (): TurnJev => ({
			answered: deps.jev.answeredCount() - jevBefore.answered,
			fellBack: deps.jev.fallbackCount() - jevBefore.fellBack,
			enabled: deps.jev.getMode() !== "disabled",
		});
		progress("compiling the task");
		// The partial context is reachable from the catch below so a lane that
		// throws still bills the fail-closed gate's spend. It is built *inside* the
		// try so a throw while building it (an unresolved role) still reaches the
		// finally that clears this run's collector.
		let context: TurnContext | undefined;
		try {
			context = {
				turn: { text: event.text },
				role: "balanced",
				cwd: deps.cwd,
				config: deps.config,
				modelRef: resolveRole(deps.config, "balanced"),
				skills: [],
				todo: deps.todo,
				workingStateSources: deps.workingStateSources,
				// The interactive path's own prompt channel: Pi's `confirm` is only
				// reachable while the turn is in flight, so it rides the context.
				worktreeConfirm: uiWorktreeConfirm(ctx),
				prefix: "",
				onProgress: progress,
			};
			await runLanes({ text: event.text }, context);
			deps.observeTurn(context);
			if (context.contract) {
				ctx.ui.setStatus(
					LEANPI_STATUS_KEY,
					statusLine({
						config: deps.config,
						contract: context.contract,
						...deps.statusExtras(ctx),
						pin: routePins().model ?? null,
						manual: routePins().effort !== undefined,
						color: true,
					}),
				);
			} else if (routePins().model) {
				ctx.ui.setStatus(LEANPI_STATUS_KEY, manualStatusLine(routePins().model!, true, deps.statusExtras(ctx).goal, routePins().effort));
			} else {
				ctx.ui.setStatus(LEANPI_STATUS_KEY, undefined);
			}
			const outcome = renderTurnOutcome(context, turnJev());
			ctx.ui.notify(outcome, outcomeLevel(context));
			if (context.contract) {
				emitRunTelemetry(collector, context.contract, verdictOf(context), {
					cwd: deps.cwd,
					cost: resolveCostConfig(deps.config),
					...(context.executor?.route_cost ? { routeCost: context.executor.route_cost } : {}),
				});
			}
			// The recap's "what the turn did" slot is the report the user just read:
			// the deterministic half already exists, so only the sentence is bought.
			// Not awaited: it would hold the handled turn open, and the next `input`
			// clears the recap, which invalidates a late result.
			void deps.recap.recapTurn(ctx, { ask: event.text, did: outcome }).catch(() => {});
		} catch (error) {
			// The lanes threw after compiling. The turn failed, but the worker and
			// reviewer that already ran are real spend: emit one failed record from
			// the collector that captured them, then rethrow the original error.
			if (context?.contract) {
				try {
					emitRunTelemetry(collector, context.contract, failedRunResult(), {
						cwd: deps.cwd,
						cost: resolveCostConfig(deps.config),
						...(context.executor?.route_cost ? { routeCost: context.executor.route_cost } : {}),
					});
				} catch {
					// Accounting must never replace the turn's own failure.
				}
			}
			throw error;
		} finally {
			setLaneCollector(undefined);
		}
		return { action: "handled" as const };
	});

	// In the interactive `pi --extension` flow the user's prompt reaches Pi, not
	// `runTurn()`, so the lane phase runs here — exactly once per turn, and never
	// a second time when the prompt itself came from `runTurn()`. The turn's
	// context is handed to the same fan-in the programmatic path uses, and a turn
	// that compiled a contract writes its §52 record here: this path owns no
	// session object, so the verdict is read off the executor's own outcome.
	pi.on("before_agent_start", async (event, ctx) => {
		// Pi 1.2+ also fires this for extension-triggered runs, which carry no prompt to route.
		if (event.messageType !== "user" || isTurnInFlight()) return;
		// PRD-015's accumulator is created before the lanes run, not after: the
		// executor lane's backend calls are what the record has to carry, and they
		// are spent while the lane runs.
		const collector = createRunCollector({ taskId: event.prompt.slice(0, 64), sessionId: deps.sessionId() });
		setLaneCollector(collector);
		const context = await runLanes(
			{ text: event.prompt },
			{
				turn: { text: event.prompt },
				role: "balanced",
				cwd: deps.cwd,
				config: deps.config,
				modelRef: resolveRole(deps.config, "balanced"),
				skills: [],
				todo: deps.todo,
				workingStateSources: deps.workingStateSources,
				prefix: "",
			},
		);
		deps.observeTurn(context);
		// The compiled route is this turn's spend decision here too, and here Pi's
		// own loop is the executor: the session's model and thinking level are the
		// only things the classification can change. `setModel` is skipped when Pi
		// has no authenticated model for the class (an external-harness role), and
		// the level is clamped to the model's own capabilities by the host.
		const owns = ownsTurn(deps.config);
		// PRD-048: a native `/model` pin installs the pinned model itself, ahead of
		// the routed class, so the pick actually changes the model the loop runs —
		// the class still decides the reasoning budget.
		const manualPin = routePins().model;
		// What Pi will actually run this turn, when Pi is the one running it.
		let installed: string | undefined;
		// The backend the turn's role resolved to, kept for the limit memory below.
		let chosenBackend: string | undefined;
		// The level the session ends the handler at, which is what the footer must
		// name: the compiled effort only when it was applied.
		let effort: ThinkingLevel | undefined;
		// Install a native Manual pin even when compilation deliberately returned no contract.
		if (!owns && (manualPin || context.contract)) {
			// A pin is the operator's explicit choice and is never rerouted. Without
			// one, a backend that refused the previous turn is skipped down the role
			// ladder, so quota exhaustion on the session model costs one failed turn, not the
			// session.
			const chosen = manualPin ? undefined : resolveRoleAvoiding(deps.config, context.contract!.routing.executor_class, (backend) => sessionLimits.isLimited(backend));
			const ref = manualPin ?? chosen!.ref;
			chosenBackend = ref.backend;
			if (chosen && chosen.from !== context.contract!.routing.executor_class) {
				ctx.ui.notify(`session model fell back to ${ref.backend}/${ref.model}: ${context.contract!.routing.executor_class} backend was rate-limited`, "warning");
			}
			// Pi dispatches `thinking_level_select` from inside `setModel` (its
			// reset) and `setThinkingLevel` (the install) before LeanPi can record
			// them, so the window is what keeps this turn's routing from being
			// pinned as a hand pick.
			beginThinkingInstall();
			try {
				const model = ctx.modelRegistry.find(piProviderFor(ref), ref.model);
				// `setModel` answers whether it took the model. Ignoring that answer
				// let the footer name a model the session had refused.
				if (model && (await pi.setModel(model))) installed = `${ref.backend}/${ref.model}`;
				if (routePins().effort !== undefined) {
					// The operator's level is a pick, not a ceiling, and `setModel` reset it.
					installEffortPin(pi, routePins().effort!);
				} else if (context.contract) {
					// Manual has no compiled effort to cap.
					effort = thinkingLevelFor(deps.config, installed === undefined ? (ctx.model?.provider ?? ref.backend) : ref.backend, context.contract.reasoning.effort);
					if (effort !== undefined) installThinkingLevel(effort);
				}
			} finally {
				endThinkingInstall();
			}
		}
		if (!owns) applied = { model: modelKey(ctx.model), level: pi.getThinkingLevel() };
		// "Tell me your goal, I figure out the rest" is only trustworthy if the
		// figuring is visible: the footer carries what this turn routed to, how
		// hard it was told to think, and what it was classified as.
		//
		// `installed` is the model Pi was *given*, which is not always the one the
		// contract asked for: an `external_harness` class has no entry in Pi's
		// registry, or `setModel` refused it, and Pi keeps running the session
		// model. Naming the contract's choice there would report a route that did
		// not happen — the one failure this line exists to prevent. The session's
		// *actual* model is `ctx.model`; `sessionModelFor(config)` was a second
		// guess at it from the config, and disagreed whenever the user had
		// switched models by hand.
		if (context.contract) {
			const running = owns || installed !== undefined ? undefined : ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "pi's own model";
			// Pi clamps the level to the model's own steps, so the footer names
			// the level Pi holds, not the one it was asked for.
			if (!owns) effort = pi.getThinkingLevel();
			lastStatus = {
				config: deps.config,
				contract: context.contract,
				...deps.statusExtras(ctx),
				pin: manualPin ?? null,
				manual: routePins().effort !== undefined,
				color: true,
				...(running === undefined ? {} : { model: running }),
				...(effort === undefined ? {} : { effort }),
			};
			ctx.ui.setStatus(LEANPI_STATUS_KEY, statusLine(lastStatus));
		} else if (manualPin) {
			lastStatus = undefined;
			ctx.ui.setStatus(LEANPI_STATUS_KEY, manualStatusLine(manualPin, true, deps.statusExtras(ctx).goal, routePins().effort));
		}
		// PRD-044: JEV judged the session's opening task PRD-worthy, so offer one
		// before the loop runs it as a blind prompt. Only the first prompt of a
		// session asks (this turn's message is not on the branch yet, so a resumed
		// session has a user message there already), and the heuristic fallback
		// answers PRD_REQUIRED on any doubt, so only a confident gate JEV answer
		// may ask. A prompt naming a PRD, or a running goal, compiles direct.
		let prdMessage: string | undefined;
		const gateConfident = context.contract ? compileRecordOf(context.contract)?.classification.gate_confident : undefined;
		const firstPrompt = () => !ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
		if (
			!owns &&
			ctx.hasUI &&
			context.contract?.task.prd_required &&
			gateConfident === true &&
			firstPrompt() &&
			prdSuggestEnabled(deps.env) &&
			!readPrdState(deps.cwd)
		) {
			// Unattended, the dialog dismisses itself and the turn runs as asked.
			const choice = await ctx.ui.select(
				"I suggest a PLANNING step before executing this task. Do you want to proceed?",
				[PRD_SUGGEST_YES, "No, just do it", PRD_SUGGEST_NEVER],
				{ timeout: 15_000 },
			);
			if (choice === PRD_SUGGEST_YES) {
				const created = await deps.commands.dispatch("/prd create", { cwd: deps.cwd });
				const state = created.ok ? readPrdState(deps.cwd) : null;
				if (state) prdMessage = `${state.prdId} was written for this task at ${state.prdPath}. Execute from it: work through its acceptance criteria in order.`;
				else ctx.ui.notify(`${created.text}\nContinuing without a plan.`, "warning");
			} else if (choice === PRD_SUGGEST_NEVER) {
				setPrdSuggest(false, deps.env);
			}
		}
		// Pi's blanket catalog, for any entry that still assembles one: the
		// `leanpi` launcher passes `--no-skills` and `createLeanPiSession` sets
		// `skillsOverride`, but a user running `pi --extension` by hand gets Pi's
		// discovery, and that is 82,343 bytes of the system prompt of every
		// request (~20.6k tokens) duplicating disclosure LeanPi already did.
		const systemPrompt = withoutSkillCatalog(event.systemPrompt);
		if (context.contract || !owns) {
			// The record is written at `agent_settled`, not here: with Pi's own loop as
			// the executor this handler returns *before* the loop spends anything, so
			// emitting now would write a zeroed row for every native turn. The holder
			// keeps the run open until the loop reports what it used.
			const backend = chosenBackend ?? ctx.model?.provider;
			pendingRun = { collector, context, ...(backend ? { backend } : {}), pinned: manualPin !== undefined };
			if (!context.contract) setLaneCollector(undefined);
		} else {
			setLaneCollector(undefined);
		}
		const message = prdMessage === undefined ? undefined : { customType: "leanpi-prd", content: prdMessage, display: true };
		if (systemPrompt === event.systemPrompt && !message) return undefined;
		return { ...(systemPrompt === event.systemPrompt ? {} : { systemPrompt }), ...(message ? { message } : {}) };
	});

	// A new run invalidates the previous recap on screen; the widget is cleared
	// rather than left looking like this turn's answer.
	pi.on("agent_start", (_event, ctx) => {
		deps.recap.clear(ctx);
		if (fallbackNotice) {
			ctx.ui.notify(fallbackNotice, "warning");
			fallbackNotice = undefined;
		}
	});

	// Collect each attempt; settlement below emits exactly one record for the user turn.
	pi.on("agent_end", async (event, ctx) => {
		deps.showTodo(ctx);
		// PRD-051: a CLI pin on an alias (`opus`) learned its full id this turn, so
		// from here on Pi's footer and LeanPi's line name the model that ran.
		const pin = routePins().model;
		const learned = pin?.type === "external_harness" ? learnedModels(deps.env)[pin.model] : undefined;
		if (pin && learned && learned.id !== pin.model) {
			const resolved = { ...pin, model: learned.id };
			setRoutePins({ model: resolved });
			rememberPins();
			registerCliModel(pi, deps, resolved);
			const found = ctx.modelRegistry.find(piProviderFor(resolved), resolved.model);
			if (found) await pi.setModel(found);
			ctx.ui.setStatus(LEANPI_STATUS_KEY, manualStatusLine(resolved, true, deps.statusExtras(ctx).goal, routePins().effort));
		}
		settledMessages.push(...event.messages);
	});

	pi.on("message_end", normalizeImageRefusal);
	pi.on("agent_before_settle", async (event, ctx) => {
		const unblocked = dropRefusedImages(event, ctx);
		if (unblocked) return unblocked;
		const imageEdits = pruneImageHighWater(event, deps.config.context);
		const pruned = imageEdits.length ? { entries: [...event.entries, ...imageEdits] } : undefined;
		const run = pendingRun;
		if (!run) return pruned;
		// Pi has already tried its abortable backoff when this boundary runs.
		const last = [...settledMessages].reverse().find((message) => message.role === "assistant");
		const failure = last && classifyAssistantFailure(last);
		if (!failure || failure.kind === "auth") return pruned;
		const transient = failure.kind === "transient_rate_limit";
		if (!transient && !run.pinned && run.backend !== undefined) sessionLimits.mark(run.backend);
		const canFallback = !run.pinned && !routePins().model && !run.retried;
		if (!transient && !canFallback) return pruned;
		const failed = [...ctx.sessionManager.getBranch()].reverse().find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!failed) return pruned;
		// Pi already omits the failed attempt when Escape cancels its retry delay.
		if (transient && !event.context.contextEntries.some((entry) => entry.sourceEntry.id === failed.id && entry.messages.length > 0)) return pruned;
		const ref = canFallback ? resolveRoleAvoiding(deps.config, run.context.contract?.routing.executor_class ?? run.context.role,
			(backend) => backend === run.backend || sessionLimits.isLimited(backend), { nativeOnly: transient })?.ref : undefined;
		const model = ref && ref.backend !== run.backend && !sessionLimits.isLimited(ref.backend)
			? ctx.modelRegistry.find(piProviderFor(ref), ref.model)
			: undefined;
		if (!ref || !model || !(await pi.setModel(model))) {
			if (transient) ctx.ui.notify("session model is still rate-limited after retries", "warning");
			return pruned;
		}
		run.retried = true;
		run.backend = ref.backend;
		const reason = transient ? "session model is rate-limited" : "session quota exceeded";
		fallbackNotice = `${reason}; retrying this turn on ${ref.backend}/${ref.model}`;
		// Keep the refusal in raw history while restoring the original runnable request.
		return { entries: [...(pruned?.entries ?? event.entries), { type: "context_edit" as const, targetId: failed.id, replacement: null }], continue: true };
	});

	// A fallback may emit two agent_end events; bill and classify the settled turn once.
	pi.on("agent_settled", (event, ctx) => {
		const messages = settledMessages;
		settledMessages = [];
		fallbackNotice = undefined;
		const run = pendingRun;
		pendingRun = undefined;
		setLaneCollector(undefined);
		if (run?.context.contract) {
			const spend = callsFromMessages(messages, run.context.modelRef);
			for (const call of spend.calls) run.collector.add(call);
			run.collector.noteToolCall(spend.toolCalls);
			// The paths, so `file_reads`/`repeated_reads` are a measurement rather than a
			// constant zero: the collector collapses the repeats the model asked for.
			for (const path of spend.fileReads) run.collector.noteFileRead(path);
			// With Pi's loop as the executor no gate runs, so `success` is false for every
			// native turn and §3's objective had no numerator. Record what the loop did
			// separately — a completed loop is not a verified success, and the host's
			// stopReason distinguishes cancellation from a provider error.
			const verdict = verdictOf(run.context) as RunVerdict & { loop?: "completed" | "aborted" | "error" };
			if (run.context.executor === undefined) {
				const last = [...messages].reverse().find((message) => (message as { role?: unknown }).role === "assistant");
				if (last) {
					const outcome = assistantOutcome(last as { stopReason?: unknown; errorMessage?: unknown });
					if (outcome === "completed" || outcome === "aborted" || outcome === "error") verdict.loop = outcome;
				}
			}
			emitRunTelemetry(run.collector, run.context.contract as ExecutionContract, verdict, {
				cwd: deps.cwd,
				cost: resolveCostConfig(deps.config),
				...(run.context.executor?.route_cost ? { routeCost: run.context.executor.route_cost } : {}),
			});
		}
		// The line was drawn before the turn spent anything: redraw it with the bill
		// just written and the context the turn filled, or both lag one task behind.
		if (lastStatus) {
			lastStatus = { ...lastStatus, goal: undefined, contextPercent: undefined, degraded: undefined, ...deps.statusExtras(ctx) };
			ctx.ui.setStatus(LEANPI_STATUS_KEY, statusLine(lastStatus));
		}
		const reversed = [...messages].reverse();
		const lastUser = reversed.find((message) => message.role === "user");
		const lastAssistant = reversed.find((message) => message.role === "assistant");
		// A running `/goal` does not end because the model stopped: the next turn
		// starts here, after Pi's retries and queued follow-ups have all run.
		const goalNext = goalContinuation(
			createGoalStore(deps.cwd),
			deps.sessionId(),
			{
				completed: !event.aborted && lastAssistant !== undefined && isCompletedAssistant(lastAssistant),
				usedTools: messages.some((message) => message.role === "assistant" && Array.isArray(message.content) && message.content.some((part) => part.type === "toolCall")),
				ask: lastUser ? messageText(lastUser) : undefined,
				answer: lastAssistant ? answerText(lastAssistant) : "",
				// Pi's own number, the one the footer shows; `null` right after a compaction.
				contextPercent: ctx.getContextUsage()?.percent ?? undefined,
			},
			() => sessionCost(deps.cwd, deps.sessionId(), resolveCostConfig(deps.config)),
		);
		if (goalNext && "stopped" in goalNext) ctx.ui.notify(`goal stopped — ${goalNext.stopped}`, "info");
		if (goalNext && "continue" in goalNext) pi.sendUserMessage(goalNext.continue);
		if (!lastUser || !lastAssistant || !isCompletedAssistant(lastAssistant) || routePins().model) return;
		// Fire-and-forget: the next input invalidates a late recap. `did` is the
		// answer only — `messageText` would persist the model's reasoning (PRD-058).
		void deps.recap.recapTurn(ctx, { ask: messageText(lastUser), did: answerText(lastAssistant) }).catch(() => {});
	});

	// `/effort` lives here because a pick must pin and redraw the same line the
	// selector's event does; both go through `pinEffort`.
	registerEffortAlias(pi, pinEffort);

	/**
	 * Redraw the footer after a command: `/route reset` and `/model auto` hand the
	 * decision back, and `/goal` changes a chip. Returns nothing when no manual
	 * override is in force and no line needs correcting.
	 */
	return (ctx: EffortPickContext): void => {
		const pins = routePins();
		if (pins.model) {
			ctx.ui.setStatus?.(LEANPI_STATUS_KEY, manualStatusLine(pins.model, true, deps.statusExtras({ getContextUsage: ctx.getContextUsage ?? (() => undefined) }).goal, pins.effort));
			return;
		}
		if (pins.effort !== undefined) {
			pinEffort(pins.effort, ctx);
			return;
		}
		if (lastStatus?.manual === true) {
			lastStatus = { ...lastStatus, manual: false, effort: undefined };
			ctx.ui.setStatus?.(LEANPI_STATUS_KEY, statusLine(lastStatus));
		}
	};
}

export function activate(pi: ExtensionAPI, options: ActivateOptions = {}): LeanPiActivation {
	// Pi's extension API has no cwd at load time, so the loader-driven path
	// resolves it from the process. `LEANPI_CWD` is the documented override for
	// launching Pi from outside the project it should configure.
	const cwd = options.cwd ?? process.env.LEANPI_CWD ?? process.cwd();
	// LeanPi's own state (sessions, artifacts, telemetry, decisions) lands under
	// `.leanpi/`, and the freshness hash now sees every untracked path — so a
	// store written between verification and the gate used to invalidate the
	// evidence it had just produced. Excluding the directory here, at the
	// session boundary before any store exists, keeps LeanPi's output out of the
	// workspace it is measuring. Project source the operator edits is untouched.
	ensureGitIgnored(cwd, ".leanpi");
	// One environment for credentials, the permission store and the guard: the
	// credential view is a strict subset of `ProcessEnv`'s shape.
	const env = (options.env ?? process.env) as NodeJS.ProcessEnv & CredentialEnv;
	// The default registry is process-wide, so a second activation in one process
	// (a test file boots several sessions; Pi's loader re-enters) replaces the
	// previous session's commands instead of colliding with them — the same
	// replace-not-stack rule the capability providers follow below. An injected
	// registry belongs to its caller and is left untouched.
	if (options.commands === undefined) {
		for (const name of commandRegistry.list()) commandRegistry.unregister(name);
	}
	const commands = options.commands ?? commandRegistry;
	// Older SDK callers can supply a parsed config that predates image budgets.
	const config = options.config
		? { ...options.config, context: parseContext(options.config.context) }
		: loadConfig(cwd, {}, env);
	// PRD-048 Phase 2: a Manual pick carries across a restart with the model pin,
	// the hand-picked effort or both; `remember_manual_model: false` keeps it
	// session-only. Restored once, here, not per session-start reload — a fresh
	// activation is the only startup this session gets.
	restoreRememberedModel(config, env);
	// `--thinking <level>` or `--model <ref>:<level>` (the launcher's
	// `LEANPI_THINKING`): a hand pick for this session, like `/effort`, so no
	// compiled effort or `setModel` reset lowers it. Not remembered past it.
	if (isThinkingLevel(env.LEANPI_THINKING)) setRoutePins({ effort: env.LEANPI_THINKING });
	// Subscription role models are Pi models too: `strong: claude/opus` is an
	// `external_harness` the native-only `registerBackends` leaves out, so without
	// this the only `opus` a subagent planner can see is Pi's metered built-in
	// (`opencode/claude-*`) and the operator's Claude subscription goes unused.
	// A restored `/model` pin is folded in so it cannot be replaced and dropped.
	const restoredPin = routePins().model;
	registerSubscriptionModels(
		pi,
		{ config, cwd, env },
		detectSubscriptions(config, { env }),
		restoredPin?.type === "external_harness" ? [restoredPin] : [],
	);
	registerBackends(pi, config, env);
	const tools = registerBaselineTools(pi, cwd, compactUiAttached() ? YIELDED_TOOL_NAMES : []);
	// PRD-018: the seven LSP tools are registered once and stay inactive until a
	// turn's compiled mode exposes its group (§15: never on by default). The mode
	// is applied per turn in `runTurn`.
	registerLspTools(pi, { root: cwd, config, env });
	installExecutorPrefix(pi, () => buildStaticPrefix(config));

	// Permission guard (PRD-017): installed after the baseline tools so the
	// guarded `execute` wins the name, and registered before any lane can run.
	// The guard reads only path-ish variables from `env`, which is the same
	// credential environment the rest of the session resolves against.
	// The role map travels with the session: a session booted on an injected
	// config (the bench, the SDK) runs in a directory that has no
	// `leanpi.config.yaml`, and re-reading one there would fail on the
	// "no model roles configured" check for a file the caller never used.
	const permissions = loadPermissionState(cwd, env as NodeJS.ProcessEnv, { models: config.models, backends: config.backends });
	// One session manager for the whole activation: the command surface points at
	// it and the artifact store keys its directory off its id, so a record and the
	// bytes it references can never belong to two different sessions.
	const manager = SessionManager.create(cwd, join(cwd, ".leanpi", "sessions"));
	const artifacts = createArtifactStore({
		sessionDir: join(cwd, ".leanpi", "artifacts", manager.getSessionId()),
		thresholdBytes: config.context.artifact_threshold_bytes,
	});
	installArtifactTool(pi, artifacts);
	// The redaction channel only fires when a secret was actually redacted (PRD-017);
	// the general capture path is the tool-output pipeline below, which sees the
	// already-redacted text because it runs after this handler.
	installPermissionGuard(pi, {
		cwd,
		state: permissions,
		env,
		// The same resolution the JEV client uses, read at the moment a result
		// arrives: a key that lives only in the project's `.env` never enters
		// `process.env`, so this is the redactor's only sight of its value.
		credential: () => ({ name: "JEV_API_KEY", value: resolveCredential(config, env, cwd).key }),
		onOutput: (redacted) => {
			try {
				artifacts.capture({ output: redacted, kind: "tool_output", sourceRef: "guard" });
			} catch {
				// A store failure must never turn a tool result into an error.
			}
		},
	});
	registerPermissionsCommand(commands, { cwd, state: permissions, env });
	// Cost telemetry (PRD-015): `/cost` reads the same store `/status` will read,
	// over the same session id every record this activation writes is stamped
	// with — without it the command read every run in the store and called the
	// sum "session total". The cost config is the same resolution the writer and
	// `/status` use, so a `cost.telemetry_path` moves both, not only the writer.
	registerCostCommand(commands, { cwd, sessionId: manager.getSessionId(), cost: resolveCostConfig(config) });
	// MCP disclosure (PRD-006): `/mcp` plus the provider that fills
	// `capabilities.mcps`; registered after the provider reset above. The provider
	// reads the same runtime the command built, so a mid-session `/mcp disable` is
	// visible to the next compile.
	const mcpRuntime = registerMcpCommand(commands, { cwd, config, home: env.HOME ?? homedir(), env });
	// PRD-042: the provider is chosen from config before the client exists, so
	// `ask()` never has to consult config. `LEANPI_LAYAY_PROVIDER` is the launcher's
	// `--laya` / `--jev` decision and wins over the config key for that run.
	const layaDeps = options.layaDeps ?? defaultLayaDeps();
	const forcedProvider = env.LEANPI_LAYAY_PROVIDER;
	const providerName: JevProvider =
		forcedProvider === "laya" || forcedProvider === "typesafe" ? forcedProvider : config.jev.provider;
	const buildProvider = (name: JevProvider): ControlPlaneProvider | undefined =>
		name === "laya"
			? layaProvider(config.jev.laya, layaDeps)
			: undefined; // the client's own TypeSafe resolution, unchanged
	let provider = options.jevProvider ?? buildProvider(providerName);
	const jev = createJevClient({
		config,
		cwd,
		log: createDecisionLog(decisionLogPath(cwd)),
		env,
		...(options.jevTransport ? { transport: options.jevTransport } : {}),
		// PRD-042: `provider` picks who answers the registered sites. Without one the
		// client resolves the TypeSafe path inline, exactly as PRD-002 shipped it; with
		// `laya`, `resolve()` is what provisions and starts the local runtime.
		...(provider ? { provider } : {}),
	});
	// `leanpi --no-jev` is the operator saying "run the degraded harness". The
	// launcher only skipped the startup credential check, so a machine that had a
	// key resolved one anyway and every site still called the control plane: the
	// flag changed nothing about the session it was passed to. `disabled` is the
	// mode every site already understands — each one resolves by its documented
	// fallback and nothing is sent.
	if (env.LEANPI_NO_JEV === "1") jev.setMode("disabled");
	// The compiler uses the session's JEV client: one control plane per process,
	// handed by reference rather than re-created per lane.
	setCompilerContext({ client: jev, config, cwd });
	// PRD-049: each `subagent` child is routed by its own task, on the same client.
	registerSubagentRouting(pi, { config, cwd, client: jev });

	// Skill disclosure (PRD-005): one registry, one selection function, one
	// command surface. The provider fills `capabilities.skills` inside compileTask.
	// Providers are process-global and bound to this session's JEV client, so the
	// session being activated replaces the previous one's set rather than stacking.
	clearCapabilityProviders();
	const trustedProject = config.permissions.trust.trusted;
	const skillRoots = config.capabilities.skillRoots.length > 0
		? [
				...config.capabilities.skillRoots.map((path) => ({ path, class: path.includes(".claude/plugins") ? ("plugin" as const) : ("user" as const) })),
				// The bundled pack is always last, even when the user configures
				// roots explicitly: PRD-026's floor must not be configurable away by
				// omission, only by disabling individual skills.
				{ path: bundledRoot(), class: "bundled" as const },
			]
		// SURF-4: the loader strips declared roots for an untrusted project, so
		// falling back to the raw defaults put `<cwd>/.claude/skills` back on the
		// surface. Keep user/plugin/bundled roots; a project-local root only when
		// the project is trusted.
		: defaultRuntimeSkillRoots(cwd, trustedProject, env.HOME ?? homedir());
	const scan = () => scanSkills(cwd, { roots: skillRoots });
	const skillRecords = scan();
	const skillControl = createSkillControl(config.skills.state, (state) => writeSkillsState(cwd, state));
	registerSkillsCommands(commands, { records: skillRecords, control: skillControl, reload: scan });
	// Runtime and UI verifiers (PRD-022): registering them turns the four kinds
	// PRD-009 left open into real verifier entries rather than `not_run`.
	registerRuntimeVerifiers();

	// The command and session surface (PRD-016). The surface is kept, not
	// discarded: the turn fan-in below feeds it the compiled contract, and the
	// Pi bridge at the end of this function is what puts these handlers on the
	// user's `/` key. The host's manager is LeanPi's own — Pi's live one is
	// read-only and arrives per command invocation, so the bridge hands the
	// commands Pi's session facts through `CommandContext.session` instead.
	// The recap controller is created below, once the todo carrier it reads exists;
	// `/recap` reads it lazily so the command can be registered here with the rest.
	let recapController: RecapController | undefined;
	const surface = registerCommandSurface(commands, {
		cwd,
		config,
		host: createSessionHost({ cwd, manager }),
		jev,
		cost: resolveCostConfig(config),
		env,
		recap: () => recapController,
	});

	// The three capability providers that fill the contract's slots (PRD-004's
	// single registration point, called after the reset above so one activation
	// cannot stack on another's): skills (PRD-005), MCP (PRD-006) and LSP
	// (PRD-018). RTK declares no provider — the deterministic reducer is wired at
	// the tool-output boundary below, where tool output actually exists.
	registerCapabilityProvider({
		kind: "skills",
		supply: async (draft) => {
			const selection = await selectSkills({
				records: scan(),
				control: skillControl,
				request: draft.task.user_request,
				config,
				client: jev,
				// A body belongs in the one-shot executor prompt the compiled path
				// builds. With Pi's own loop as the executor the disclosed block sits
				// in the cacheable prefix of every provider call, and three bodies
				// there cost about what Pi's whole skill catalog did — so that path
				// gets the pointer: name, what it is for, where to read it.
				...(ownsExecutionLoop(config) ? {} : { loadBody: (record: SkillRecord) => `${record.description}\nFull skill: ${record.source.path}` }),
			});
			return selection.skills;
		},
	});
	const reportMcpSetupFailure = (error: unknown): void => {
		process.stderr.write(`leanpi: MCP setup failed: ${error instanceof Error ? error.message : String(error)}\n`);
	};
	const discovery = mcpRuntime.discover().catch(reportMcpSetupFailure);
	const ready = () => discovery;
	registerMcpDisclosure({ cwd, config, home: env.HOME ?? homedir(), client: jev, catalog: mcpRuntime.catalog, ready });
	const toolSurface = createToolSurface(pi);
	const startupCatalog = mcpRuntime.catalog();
	const mcpNames: string[] = [];
	if (startupCatalog.entries.some((entry) => entry.enabled)) {
		const deps = { pool: mcpRuntime.pool, catalog: mcpRuntime.catalog, config, cwd, client: jev, ready };
		for (const definition of [mcpRequestDefinition(deps), mcpCallDefinition(deps)]) {
			pi.registerTool(definition);
			mcpNames.push(definition.name);
		}
	}
	// Only JEV-off sessions wait at boot, to preserve the bounded direct set.
	const mcpReady = jev.getMode() === "disabled" && startupCatalog.maxTools > 0
		? discovery.then(async () => {
			const { tools } = await selectMcpTools({ catalog: mcpRuntime.catalog(), request: "", config, cwd });
			for (const definition of mcpToolDefinitions(tools, mcpRuntime.pool)) {
				pi.registerTool(definition);
				mcpNames.push(definition.name);
			}
		}).catch(reportMcpSetupFailure)
		: Promise.resolve();
	registerCapabilityProvider(createLspProvider({ config, root: cwd, env }));
	// PRD-019 at PRD-014's boundary: capture every tool result into the artifact
	// store, then hand the executor the reduced or raw text the configured mode
	// decides. The RtkConfig's default mode is the measurement-gated one, so this
	// is a capture path first and a reduction path only where that mode allows.
	installToolOutputPipeline(pi, { artifacts, cwd, config, jev });

	// The command surfaces PRD-016 does not own. Each of these was implemented and
	// reachable only from tests before: `/todo` (PRD-025), `/goal` (PRD-013),
	// `/review` (PRD-011) and `/prd` (PRD-012). Their per-turn inputs arrive through
	// `observeTurn` below, so a registered handler reads the turn that just ran
	// rather than a snapshot of activation time.
	const todoCarrier: TodoCarrier = {};
	let todoGate: TodoGate | undefined;
	const reviewDeps: ReviewCommandDeps = { cwd, config, artifacts };
	// The same replace-not-stack rule the owned twelve follow: a second activation
	// in one process supersedes these handlers instead of colliding with them.
	for (const name of PRD_OWNED_COMMANDS) if (commands.has(name)) commands.unregister(name);
	registerTodoCommands(commands, {
		cwd,
		state: todoCarrier,
		gate: { verdict: (criterionId) => todoGate?.verdict(criterionId) },
		prd: () => readPrdState(cwd),
	});
	// The list, on screen instead of behind `/todo`: one row per item above the
	// editor, for as long as the session has a list. Refreshed wherever the list
	// can change — a command, a `todo_add` call, the end of a turn — because Pi's
	// widget slot holds a snapshot, not a live view of the carrier.
	const showTodo = (ctx: TodoWidgetHost): void => {
		// The terminal's own width: a clipped row is one row, a wrapped one is two.
		ctx.ui.setWidget?.(LEANPI_TODO_WIDGET_KEY, todoWidget(itemsOf(todoCarrier), process.stdout.columns));
	};
	pi.on("tool_execution_end", (_event, ctx) => showTodo(ctx));
	registerGoalCommands(commands, { cwd, config, prd: () => readPrdState(cwd), sessionId: manager.getSessionId() });
	// PRD-025's executor-facing `todo_add`. Whether a call appends is the
	// executor's own call: the tool is on the surface, and the list only costs
	// bytes once it has items.
	registerTodoTool(pi, {
		state: todoCarrier,
		gate: () => todoGate,
	});
	registerReviewCommand(commands, reviewDeps);
	// The evidence path for the native loop (§23): Pi's own loop is the executor
	// there, so nothing verifies its work and nothing gates it. This is how the
	// user asks for the same decision an executor-lane turn is held to.
	registerVerifyCommand(commands, {
		cwd,
		config,
		artifacts,
		jev,
		contract: () => lastContext?.contract,
		// Explicit `null` when the session supplied no adapter: an independent
		// session must not inherit another caller's process-global facility.
		browserFacility: options.browserFacility ?? null,
	});
	registerPrdCommandsLazily(commands, {
		cwd,
		config,
		artifactStore: artifacts,
		jev,
		// The two dependencies `/prd create` was missing. Without the author the
		// command refused every invocation; without the objective the status
		// line's own invitation made the user retype the turn that triggered it.
		author: createPrdAuthor({ cwd, registry: surface.backends, env }),
		defaultObjective: () => lastContext?.turn.text,
		prefsEnv: env,
	});
	// The shared entry point captures upstream's limit after LeanPi registers.
	let capturedSubagentLimit: CapturedLimit | undefined;
	registerSubagentsLimitCommand(commands, () => capturedSubagentLimit);

	// The per-turn fan-in: lanes write the turn's compiled state onto the context,
	// the entry points hand it back here, and the command surfaces, the working
	// state and the todo gate read it. Nothing else stores per-turn state here.
	let lastContext: TurnContext | undefined;
	const workingStateSources = workingStateSourcesFor({ cwd, todo: todoCarrier, lastContext: () => lastContext, sessionId: manager.getSessionId() });

	// The turn recap (PRD-036): one sentence of intent per turn, plus a session
	// title, drawn from state LeanPi already holds. Its open-work slot is the same
	// todo list the prompt carries, read live rather than copied at activation.
	const recap = createRecap({
		config,
		cwd,
		sessionId: manager.getSessionId(),
		pi,
		...(options.recapRunner ? { run: options.recapRunner } : {}),
		openWork: () =>
			itemsOf(todoCarrier)
				.filter((item) => item.status !== "done" && item.status !== "dropped")
				.map((item) => item.text),
	});
	recapController = recap;

	// The facts the status line carries that no contract holds: what the session
	// has spent so far, whether a goal is running, how full the context is, and
	// whether a backend is known-unusable. All read at render time — a goal set or
	// stopped between turns must change the next line, and so must a probe.
	const statusGoalStore = createGoalStore(cwd);
	const runningGoal = (): string | undefined => {
		const goal = statusGoalStore.load();
		return isRunningHere(goal, manager.getSessionId()) ? (goal as { text: string }).text : undefined;
	};
	const statusExtras = (ctx: { getContextUsage: () => { percent: number | null } | undefined }): {
		cost: number;
		goal?: string;
		contextPercent?: number;
		degraded?: string;
	} => {
		const goal = runningGoal();
		// Pi's own number, not a second estimate of it: `tokens` is null right after
		// a compaction, and `percent` is null with it, which is the one case the
		// footer must stay silent rather than report a plausible figure.
		const percent = ctx.getContextUsage()?.percent;
		// The probe cache is `/doctor`'s and starts empty, so this says nothing on a
		// session where nobody probed. Session-wide rather than per-role: a backend
		// the operator has bound anywhere is one they are about to route to.
		const unusable = [...surface.probes.entries()].find(([, probe]) => probe.status !== "ok");
		return {
			cost: sessionCost(cwd, manager.getSessionId(), resolveCostConfig(config)),
			...(goal === undefined ? {} : { goal }),
			...(percent === null || percent === undefined ? {} : { contextPercent: percent }),
			...(unusable ? { degraded: `${unusable[0]} ${unusable[1].status}` } : {}),
		};
	};
	const observeTurn = (context: TurnContext): void => {
		lastContext = context;
		// `/route`, `/status` and `/model` read the contract off the surface, and
		// nothing fed it before: every one of them reported "no contract compiled
		// yet" for the whole session, however many turns had been compiled.
		if (context.contract) surface.recordContract(context.contract);
		// A new proof result replaces the previous one; a turn without one keeps the
		// last verdict rather than silently clearing the todo gate.
		if (context.proof) todoGate = gateFromProofResult(context.proof);
		const invocation = context.executor?.invocations[context.executor.invocations.length - 1];
		reviewDeps.contract = context.contract;
		reviewDeps.evidence = context.executor?.evidence;
		reviewDeps.executor = invocation ? { backend: invocation.backend, model: null } : undefined;
		reviewDeps.recordedLevel = () => context.executor?.review.level;
	};

	// The compiler → executor chain (PRD-004 → PRD-007): the compiler lane puts a
	// contract on the turn context and the executor lane is its only consumer.
	registerTurnLanesIfOwned({
		cwd,
		config,
		jev,
		artifacts,
		sessionId: manager.getSessionId(),
		skills: { records: scan, control: skillControl },
		env,
		// Same reason as `/verify`: the lane's facility is this session's, never a
		// global another caller left behind.
		browserFacility: options.browserFacility ?? null,
		// PRD-045: the compiled MCP selection and LSP mode become this turn's active
		// tool set, and the selected servers reach a vendor harness `allow`-only.
		toolSurface,
		mcpResolver: (tools: SelectedMcpTool[]) =>
			resolveVendorServers({ tools, catalog: mcpRuntime.catalog(), permissions: permissions.permissions, env }),
	});

	registerJevCommands(commands, {
		client: jev,
		env,
		// PRD-042: the switch builds a fresh provider and swaps it into the live
		// client, disposing the one it replaces so a Laya server does not outlive
		// the choice. `typesafe` needs no provider object: the client's own
		// resolution is the TypeSafe path.
		provider: {
			current: () => (jev.providerName() === "laya" ? "laya" : "typesafe"),
			async swap(name) {
				await jev.dispose();
				if (name === "laya") {
					provider = layaProvider(config.jev.laya, layaDeps);
					jev.setProvider(provider);
					return;
				}
				provider = typesafeProvider({
						endpoint: config.jev.endpoint,
						model: config.jev.model,
						credential: () => resolveCredential(config, env, cwd),
				});
				jev.setProvider(provider);
			},
			status: () => layaStatus(config.jev.laya, layaDeps),
			async setup() {
				const runtime = await ensureLayaRuntime(config.jev.laya, layaDeps);
				return { home: runtime.home, python: runtime.python, installed: runtime.installed };
			},
		},
	});
	// The reasoning display (folded by default); the launcher reads what this stores.
	registerThinkingFoldCommand(commands, env);

	// The session-lifecycle hooks live in `installSessionHooks` (F7); registered
	// here, in this order, before the per-turn hooks below.
	installSessionHooks(pi, {
		surface,
		recap,
		jev,
		mcp: mcpRuntime.pool,
		provider: () => provider,
		config,
		env,
		cwd,
		sessionId: () => manager.getSessionId(),
	});

	// The per-turn hooks live in `installTurnHooks` (F7), registered after the
	// session-lifecycle hooks above.
	const refreshFooter = installTurnHooks(pi, {
		config,
		cwd,
		env,
		commands,
		jev,
		sessionId: () => manager.getSessionId(),
		recap,
		todo: todoCarrier,
		workingStateSources,
		observeTurn,
		statusExtras,
		showTodo,
	});

	// The remaining per-turn hooks (agent_start, agent_end, agent_settled) are
	// registered inside `installTurnHooks` above.

	// The bridge PRD-016 was missing. Every command above registered into
	// LeanPi's own registry, which nothing in the interactive session reads: in
	// the TUI `/doctor`, `/route`, `/jev`, `/permissions`, `/todo` and the rest
	// were not commands at all, and the text fell through to the model as a
	// prompt. The permission guard's own recovery instruction ("run
	// `/permissions set <capability> ask`") named one of them.
	//
	// The result is printed with `ui.notify`, not `pi.sendMessage`: a custom
	// message would enter the LLM context and every later request in the session
	// would carry the output of every command the user ran.
	// `/goal` sets or stops a goal between turns; a Manual line shows it at once.
	const afterCommand = (ctx: TodoWidgetHost & EffortPickContext): void => {
		showTodo(ctx);
		refreshFooter(ctx);
	};
	bridgeCommands(pi, commands, cwd, afterCommand, { config, cwd, env });
	registerClearAlias(pi);

	return {
		name: LEANPI_EXTENSION_NAME,
		version: LEANPI_VERSION,
		cwd,
		config,
		tools,
		jev,
		observeTurn,
		todo: todoCarrier,
		workingStateSources,
		mcpToolNames: () => [...mcpNames],
		mcpReady: () => mcpReady,
		registerLane(lane) {
			registerTurnLane(lane);
		},
		noteSubagentCapture(captured) {
			capturedSubagentLimit = captured;
		},
	};
}

/** Both the interactive extension and SDK use this complete attachment. */
export default function attach(pi: ExtensionAPI, options: ActivateOptions = {}): LeanPiActivation {
	traceChildStartup(pi);
	const activation = activate(pi, options);
	const captured = subagentsFactory(pi);
	if (captured) activation.noteSubagentCapture?.(captured);
	return activation;
}

export interface CreateLeanPiSessionOptions {
	cwd?: string;
	agentDir?: string;
	/** Reuse a SettingsManager so upstream resource discovery matches the session's own loader. */
	settingsManager?: SettingsManager;
	config?: LeanPiConfig;
	sessionManager?: SessionManager;
	env?: CredentialEnv;
	commands?: CommandRegistry;
	jevTransport?: import("./jev/client.js").JevTransport;
	/** Injected so a test can answer the first-run prompt without a TUI. */
	uiInput?: (message: string) => Promise<string | undefined>;
	/** Overrides the model chosen for the initial turn, e.g. for `/model`. */
	model?: string | { provider: string; model: string };
	/** PRD-022's browser adapter for this session; see `ActivateOptions.browserFacility`. */
	browserFacility?: BrowserFacility | null;
	/** PRD-017's `ask` channel for an isolated worktree; absent means an `ask` posture refuses. */
	worktreeConfirm?: (request: WorktreePermissionRequest) => boolean | Promise<boolean>;
}

export interface LeanPiSession {
	session: AgentSession;
	activation: LeanPiActivation;
	/** The JEV control plane for this session. */
	jev: JevClient;
	/** Command registry `/jev` registered into. */
	commands: CommandRegistry;
	/** Registration identity the session reports (AC-1). */
	leanpi: { name: string; version: string };
	runTurn(turn: TurnInput | string): Promise<TurnContext>;
	/** Resolves a role through the platform registry; throws when unconfigured. */
	modelFor(role: ModelRole): { provider: string; model: string };
}

/**
 * Boot LeanPi through the real Pi SDK. The extension is installed as an
 * extension factory so the production `activate()` runs inside the session
 * rather than being called by the test.
 */
export async function createLeanPiSession(options: CreateLeanPiSessionOptions = {}): Promise<LeanPiSession> {
	const cwd = options.cwd ?? process.cwd();
	// Upstream's global settings use getAgentDir independently of this SDK path.
	const agentDir = options.agentDir ?? getAgentDir();
	if (!options.settingsManager || options.agentDir !== undefined) ensureRetryDefaults(agentDir);
	const retryOverride = options.settingsManager?.getSettings().retry;
	// One manager for resource discovery and the session's own loader: Pi's
	// canonical-path merge then dedupes LeanPi's selected upstream entry against
	// any copy the same settings already expose.
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const subagents = await prepareSubagents({ cwd, agentDir, settingsManager });
	let activation: LeanPiActivation | undefined;
	// The session's extension API, kept so the active-tool set can be built from
	// the tools that actually registered (the package's parent tools included)
	// rather than a blanket activation of names the package may not expose.
	let extensionApi: ExtensionAPI | undefined;
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: {
			// Upstream is attached as a real resource path, so Pi loads it once and
			// dedupes it by canonical path against the operator's own copy.
			additionalExtensionPaths: [subagents.entry],
			// LeanPi owns skill disclosure (PRD-005): the contract's skill slots are
			// filled by `selectSkills`, so Pi's blanket `<available_skills>` block is
			// duplicate surface — and it is not small. Measured on this machine it
			// was 82,343 bytes of an 87,932-byte system prompt (~20.6k tokens), in
			// every request of every turn. The same reasoning as `noTools:
			// "builtin"` below: LeanPi supplies the surface, so Pi should not also
			// supply its own.
			skillsOverride: (base) => ({ skills: [], diagnostics: base.diagnostics }),
			extensionFactories: [
				(pi: ExtensionAPI) => {
					extensionApi = pi;
					activation = attach(pi, {
						cwd,
						config: options.config,
						env: options.env,
						commands: options.commands,
						jevTransport: options.jevTransport,
						...(options.browserFacility !== undefined ? { browserFacility: options.browserFacility } : {}),
					});
				},
			],
		},
	});
	// Pi reloads settings during resource discovery, discarding in-memory overrides.
	if (retryOverride !== undefined || settingsManager.getSettings().retry === undefined) {
		settingsManager.applyOverrides({ retry: retryOverride ?? RETRY_DEFAULTS });
	}
	if (!activation) {
		const loadErrors = services.resourceLoader.getExtensions().errors.map((failure) => `${failure.path}: ${failure.error}`);
		const diagnostics = services.diagnostics.filter((entry) => entry.type === "error").map((entry) => entry.message);
		throw new Error(`LeanPi extension did not load${[...loadErrors, ...diagnostics].length > 0 ? `: ${[...loadErrors, ...diagnostics].join("; ")}` : ""}`);
	}
	const loaded: LeanPiActivation = activation;

	const ref = options.model
		? typeof options.model === "string"
			? { provider: options.model.split("/")[0] ?? "", model: options.model.split("/")[1] ?? "" }
			: options.model
		: (() => {
				const resolved = resolveRole(loaded.config, "balanced");
				return { provider: resolved.backend, model: resolved.model };
			})();
	// An external-only configuration runs every executor role through an external
	// harness, so Pi's own loop never serves a request and the balanced role has
	// no model in Pi's runtime. Boot without one rather than inventing a native
	// role to hold the session open. An explicit `model` override, or a config
	// that does route execution through Pi, still has to name a registered model.
	const model = services.modelRuntime.getModel(ref.provider, ref.model);
	if (!model && (options.model !== undefined || !ownsExecutionLoop(loaded.config))) {
		throw new Error(
			`Model ${ref.provider}/${ref.model} is not registered. Configure "backends.${ref.provider}.baseUrl" in leanpi.config.yaml.`,
		);
	}

	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	await loaded.mcpReady();
	const mcpToolNames = loaded.mcpToolNames();
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		model,
		noTools: "builtin",
		// Admit the LSP candidates, startup MCP tools and subagent parent tools.
		tools: [
			...BASELINE_TOOL_NAMES,
			...LSP_TOOL_NAMES,
			ARTIFACT_TOOL_NAME,
			...SUBAGENT_PARENT_TOOL_NAMES,
			...mcpToolNames,
		],
	});
	// LSP starts inactive until a turn selects a mode. The parent tools depend
	// on which subagent tools the package registered.
	const registered = new Set((extensionApi?.getAllTools() ?? []).map((tool) => tool.name));
	const activeSubagents = SUBAGENT_ACTIVE_TOOL_NAMES.filter((name) => registered.has(name));
	session.setActiveToolsByName([
		...BASELINE_TOOL_NAMES,
		ARTIFACT_TOOL_NAME,
		...activeSubagents,
		...mcpToolNames,
	]);

	// One §52 record per turn that compiled a contract: the seam runs the real
	// `runTurn()`, hands the context to the activation's fan-in, and prices the
	// turn from the collector the run accumulated into. A turn with no contract
	// (native executor roles) writes nothing here — it was not a compiled run.
	const sessionId = sessionManager.getSessionId();
	return {
		session,
		activation: loaded,
		jev: loaded.jev,
		commands: options.commands ?? commandRegistry,
		leanpi: { name: LEANPI_EXTENSION_NAME, version: LEANPI_VERSION },
		runTurn: (turn) => {
			const input = typeof turn === "string" ? { text: turn } : turn;
			// One accumulator per run, set before the lanes execute so the executor
			// lane's invocations land in the same record this call emits.
			const collector = createRunCollector({ taskId: input.text.slice(0, 64), sessionId });
			setLaneCollector(collector);
			return runTurnWithTelemetry(
				input,
				{
					config: loaded.config,
					cwd,
					session,
					runtime: services.modelRuntime,
					todo: loaded.todo,
					workingStateSources: loaded.workingStateSources,
					...(options.worktreeConfirm ? { worktreeConfirm: options.worktreeConfirm } : {}),
					onContext: (context) => loaded.observeTurn(context),
				},
				{
					collector,
					verdict: (context) => verdictOf(context),
					cost: resolveCostConfig(loaded.config),
				},
			).finally(() => setLaneCollector(undefined));
		},
		modelFor(role) {
			const roleRef = resolveRole(loaded.config, role);
			return { provider: roleRef.backend, model: roleRef.model };
		},
	};
}

export {
	buildStaticPrefix,
	PONYTAIL_MARKER,
	PONYTAIL_VERSION,
	PREFIX_MAX_BYTES,
	TOOL_PROTOCOL,
	readVendoredPonytail,
} from "./core/instructions/prefix.js";
export type { PrefixVariant } from "./core/types.js";
export { ConfigError, CONFIG_FILENAME, configPathFor, loadConfig, toPiConfigValue, writeSkillsState } from "./core/config.js";
export { resolveRole, resolveRoleAvoiding, ROLE_FALLBACK_CHAINS, UnresolvedRoleError } from "./core/roles.js";
export { BASELINE_TOOL_NAMES, YIELDED_TOOL_NAMES, baselineToolDefinitions, compactUiAttached, registerBaselineTools } from "./core/tools.js";
export {
	clearLanes,
	getActivePrefix,
	listLanes,
	registerLane,
	registerOwnedLanes,
	runLanes,
	runTurn,
	setActivePrefix,
	type Lane,
	type TurnContext,
	type TurnDeps,
	type TurnInput,
} from "./commands/session.js";
export { LEANPI_EXTENSION_NAME, LEANPI_VERSION, PACKAGE_ROOT } from "./core/package-info.js";
export {
	clearCapabilityProviders,
	compileRecordOf,
	compileTask,
	getCompilerContext,
	registerCapabilityProvider,
	setCompilerContext,
	type CompilerContext,
} from "./compiler/index.js";
export { classifyExecution, classifyReviewRisk, deriveRequiredCapability, heuristicBand, reviewRiskFromSignals, reviewRiskSignals } from "./compiler/classify.js";
export { gateSignals, GATE_SITE_ID, heuristicGate, runGate } from "./compiler/gate.js";
export { applyDeviations, matrixDefault, REVIEWER_BY_RISK, ROUTING_MATRIX } from "./compiler/route.js";
export { createTaskState, deepFreeze } from "./compiler/state.js";
export type { TaskState, TaskStateSnapshot } from "./compiler/state.js";
export type {
	CapabilityProvider,
	CapabilitySlots,
	CompileRecord,
	DeviationInput,
	DeviationKind,
	ExecutionBand,
	ExecutionComplexity,
	ExecutionContract,
	ExecutorClass,
	PlanningDecision,
	RequiredCapability,
	ReviewRisk,
	ReviewerClass,
	RouteDeviation,
	SiteTelemetryRow,
} from "./compiler/contract.js";
export { SCOUT_PACKET_MAX_BYTES, scoutTask } from "./scout/index.js";
export * from "./permissions/index.js";
// `billingOf` exists in both barrels; the backend derivation (PRD-008) is the
// canonical one, so the ambiguity is resolved explicitly here.
export { billingOf } from "./backends/index.js";
export * from "./telemetry/index.js";
export * from "./lsp/index.js";
export * from "./mcp/index.js";
export * from "./review/index.js";
export * from "./proof/index.js";
export * from "./capability/index.js";
export * from "./routing/index.js";
export * from "./exploration/index.js";
export * from "./runtime/index.js";
export * from "./bench/index.js";
export { levenshtein, upsertCommand } from "./commands/registry.js";
export type { Command, CommandInit } from "./commands/registry.js";
export { createCommandSurface, createSessionHost, OWNED_COMMANDS, registerCommandSurface } from "./commands/index.js";
export { fetchOpenCodeGoUsage, harnessToken, usageAdapter, usageInventory, renderUsage } from "./cli/usage.js";
export type { Quota, UsageRow } from "./cli/usage.js";
export { compilerLane, executorLane, ownsExecutionLoop, ownsTurn, registerTurnLanes, registerTurnLanesIfOwned, toolSurfaceLane, type TurnLaneDeps } from "./commands/turn-lanes.js";
export type { CommandSurface, CommandSurfaceDeps, ProbeResult, RoleBinding, SessionHost } from "./commands/index.js";
export { applyRoutePins, clearRoutePins, pinOwner, pinnedDecision, routePins, setRoutePins } from "./compiler/pins.js";
export type { RoutePins } from "./compiler/pins.js";
export * from "./todo/index.js";
export * from "./goal/index.js";
export * from "./rtk/index.js";
export { verifyTask, WORKSPACE_HASH_KIND } from "./verify/index.js";
// The PRD lane is reached through its gate only: `dispatch.js` holds no lane
// module, so importing it cannot load the PRD machinery FR-032/AC-7 require to
// stay absent on the quick path. Everything else lives in `src/prd/*` and is
// imported directly by the lane's consumers.
export { createPrdAuthor, laneLoads, openPrdLane, PRD_COMMAND_HELP, registerPrdCommandsLazily, resetLaneLoads } from "./prd/dispatch.js";
export type { PrdLaneOptions } from "./prd/dispatch.js";
export { deriveGoal } from "./prd/goal.js";
export type { GoalCriterion } from "./prd/goal.js";
export type { VerifyOptions, VerifyResult, VerifySettings } from "./verify/index.js";
export { aggregate, type VerificationStatus } from "./verify/aggregate.js";
export type { EvidenceRecord, EvidenceStore, EvidenceView, ModelAssertion, VerifierResult } from "./verify/evidence.js";
export { registerRegressionScopeSite, selectVerifiers, verificationBlockOf } from "./verify/select.js";
export { workspaceHash } from "./verify/hash.js";
export * from "./backends/index.js";
export * from "./executor/index.js";
// Both barrels legitimately name a failure classifier: the executor's is the §33
// attempt signature, routing's is the telemetry-bucket one. The ambiguity is
// resolved explicitly here rather than by dropping either.
export {
	createSkillControl,
	defaultRuntimeSkillRoots,
	defaultSkillRoots,
	frontmatterOf,
	FRONTMATTER_READ_LIMIT,
	loadSkillBody,
	pluginSkillRoots,
	resetScanStats,
	scanSkills,
	scanStats,
	withoutSkillCatalog,
} from "./capabilities/skills.js";
export type { ScanOptions, ScanStats, SkillControl, SkillRecord, SkillRoot, SkillStateEntry, SourceClass } from "./capabilities/skills.js";
export { lexicalSelect, registerSkillSite, selectSkills, SKILL_SITE_ID, DEFAULT_TOP_K } from "./capabilities/skill-select.js";
export type { SelectSkillsInput, SelectSkillsResult, SkillDisclosureDecision } from "./capabilities/skill-select.js";
export { registerSkillsCommands } from "./commands/skills.js";
export { bundledRoot, BundledIntegrityError, clearPackCache, isBundledPath, packEntries, packLock, packVersion, verifyBundledFile, type PackEntry, type PackFile, type PackLock } from "./skills/pack.js";
export type { SkillsCommandDeps } from "./commands/skills.js";
export { ArtifactNotFoundError, createArtifactStore, renderCompactRecord, sha256 } from "./context/artifacts.js";
export type { ArtifactStore, CaptureInput, CaptureResult, CompactRecord } from "./context/artifacts.js";
export { buildExcerpt } from "./context/excerpt.js";
export {
	classifyCandidates,
	compact,
	registerRetentionSite,
	RETENTION_QUESTIONS,
	RETENTION_SITE_ID,
} from "./context/compaction.js";
export type { CompactOptions, CompactResult, ContextItem, Decision, ItemKind, Verdict } from "./context/compaction.js";
export { assemble } from "./context/prompt.js";
export type { AssembledPrompt, AssembleParts } from "./context/prompt.js";
export { buildWorkingState, serializeWorkingState, stubSources, WORKING_STATE_MAX_BYTES } from "./context/working-state.js";
export type { WorkingState, WorkingStateSession, WorkingStateSources } from "./context/working-state.js";
export type { TaskPacket } from "./scout/index.js";
export { createJevClient, JEV_ENDPOINT_DEFAULT, JEV_INPUT_COST_PER_MILLION, JEV_MODEL_DEFAULT } from "./jev/client.js";
export { defaultLayaDeps, ensureLayaRuntime, layaHome, layaProvider, layaPython, layaStatus, startLayaServer, LayaRuntimeError } from "./jev/laya.js";
export type { LayaDeps, LayaProcess, LayaRuntime, LayaServer, LayaStatus } from "./jev/laya.js";
export type { JevClient, JevStatus, JevTestResult, JevTransport, JevTransportRequest, JevTransportResponse } from "./jev/client.js";
export { CONFIDENCE_THRESHOLDS, accept } from "./jev/confidence.js";
export {
	clearStoredKey,
	credentialsPath,
	describeCredential,
	readStoredKey,
	resolveCredential,
	writeStoredKey,
} from "./jev/credentials.js";
export type { CredentialEnv, CredentialSource, ResolvedCredential } from "./jev/credentials.js";
export { createDecisionLog, decisionLogPath, readDecisions } from "./jev/log.js";
export { typesafeProvider } from "./jev/provider.js";
export type { ControlPlaneProvider, ControlPlaneTarget, TypesafeProviderOptions } from "./jev/provider.js";
export type { DecisionLog, DecisionRow } from "./jev/log.js";
export { applyPrivacy, metadataSummary, redactSecrets, REDACTED } from "./jev/privacy.js";
export {
	clearSites,
	DuplicateSiteError,
	getSite,
	listSites,
	MissingFallbackError,
	registerSite,
	UnknownSiteError,
} from "./jev/registry.js";
export type { DecisionSite, FallbackContext, SiteFallback } from "./jev/registry.js";
export { answerValue, decisiveness } from "./jev/types.js";
export type {
	ChoiceAnswer,
	ChoiceQuestion,
	Consequence,
	JevQuestion,
	JevResult,
	JevUsage,
	NoulAnswer,
	NoulQuestion,
	QuestionKind,
	ScoreAnswer,
	ScoreQuestion,
} from "./jev/types.js";
export { commandRegistry, createCommandRegistry, DuplicateCommandError } from "./commands/registry.js";
export type { CommandContext, CommandHandler, CommandRegistry, CommandResult } from "./commands/registry.js";
export { jevStatus, registerJevCommands } from "./commands/jev.js";
export { registerThinkingFoldCommand } from "./commands/thinking-fold.js";
export { MODEL_ROLES, isModelRole } from "./core/types.js";
export type {
	BackendConfig,
	BackendRef,
	BackendType,
	BenchConfig,
	CapabilitiesConfig,
	JevConfig,
	JevMode,
	LeanPiConfig,
	LimitsConfig,
	ModelRole,
	SelectedSkill,
	SkillsConfig,
} from "./core/types.js";
