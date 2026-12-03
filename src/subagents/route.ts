/**
 * Per-subagent model and effort routing (PRD-049, FR-153).
 *
 * The parent turn is routed in `before_agent_start`; a `subagent` child was not,
 * so it ran on whatever pi-subagents resolved — usually the parent's model. This
 * hook classifies the handed-off task the same way the compiler classifies a
 * turn and writes `provider/id:level` into the call's `model`, the one field
 * upstream reads a thinking level from. Upstream's own resolution still runs
 * whenever this declines, so routing can only refine a dispatch, never block it.
 *
 * PRD-052: an external runner is declined before classification (it is a command,
 * not a Pi child), and every call's card title is recorded here, because this hook
 * is where the routed model — the one the card names — is decided.
 */
import { resolve } from "node:path";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { classifyExecution, type ComplexityInput } from "../compiler/classify.js";
import { EFFORT_BY_COMPLEXITY } from "../compiler/index.js";
import { routePins } from "../compiler/pins.js";
import { matrixDefault } from "../compiler/route.js";
import { piProviderFor } from "../backends/cli-provider.js";
import { learnedModels } from "../backends/learned-models.js";
import { thinkingLevelFor } from "../commands/session.js";
import { ownsExecutionLoop } from "../commands/turn-lanes.js";
import { resolveRole } from "../core/roles.js";
import { isThinkingLevel, MODEL_ROLES, type LeanPiConfig } from "../core/types.js";
import { scoutTask } from "../scout/index.js";
import { agentRunner, resolveAgentAlias } from "./agents.js";
import { recordSubagentCard } from "./card.js";

export interface SubagentRoutingDeps {
	config: LeanPiConfig;
	cwd: string;
	client: ComplexityInput["client"];
}

const GUESSED_PROVIDERS = new Set(["anthropic", "claude-cli", "opencode-go", "codex"]);

function normalizeExplicitModel(input: string, config: LeanPiConfig, registry: Pick<ModelRegistry, "find">, asyncChild: boolean): { model?: string; reason?: string } {
	const slash = input.indexOf("/");
	const provider = input.slice(0, slash);
	if (slash < 0 || !GUESSED_PROVIDERS.has(provider)) return {};
	const requested = input.slice(slash + 1);
	const colon = requested.lastIndexOf(":");
	const suffix = colon >= 0 && isThinkingLevel(requested.slice(colon + 1)) ? requested.slice(colon) : "";
	const id = suffix ? requested.slice(0, colon) : requested;
	if (registry.find(provider, id)) return {};
	const configured = new Map<string, string>();
	const learned = learnedModels();
	for (const role of MODEL_ROLES) {
		const ref = config.models[role];
		if (!ref) continue;
		const backend = config.backends[ref.backend];
		if (!backend || backend.enabled === false || (asyncChild && backend.type === "external_harness")) continue;
		const actualProvider = piProviderFor({ ...ref, type: backend.type });
		if (registry.find(actualProvider, ref.model)) configured.set(`${actualProvider}/${ref.model}`, backend.type === "external_harness" ? learned[ref.model]?.id ?? ref.model : ref.model);
	}
	const matches = [...configured].filter(([qualified, knownId]) => knownId === id || qualified.slice(qualified.indexOf("/") + 1) === id);
	if (matches.length === 1) return { model: matches[0]![0] + suffix };
	return { reason: `Unknown or ambiguous subagent model "${input}". Configured models: ${[...configured.keys()].join(", ") || "none available"}.` };
}

export function registerSubagentRouting(pi: Pick<ExtensionAPI, "on">, deps: SubagentRoutingDeps): void {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "subagent") return;
		const input = event.input as Record<string, unknown>;
		try {
			if (typeof input.task !== "string") return;
			const scope = input.agentScope === "user" || input.agentScope === "project" ? input.agentScope : "both";
			const projectTrusted = ctx.isProjectTrusted?.();
			const cwd = resolve(ctx.cwd ?? deps.cwd, typeof input.cwd === "string" ? input.cwd : ".");
			if (scope === "project" && projectTrusted === false) return; // Upstream reports the trust requirement.
			if (typeof input.agent === "string") {
				const alias = await resolveAgentAlias(cwd, input.agent, scope, ctx.model?.provider, projectTrusted);
				if (alias.reason) return { block: true, reason: alias.reason };
				if (alias.name) input.agent = alias.name;
			}
			const agent = typeof input.agent === "string" ? input.agent : "child";
			// An external runner has no child registry. It handles its own model settings.
			if ((await agentRunner(cwd, agent, scope, ctx.model?.provider, projectTrusted)) !== "native") return;
			if (typeof input.model === "string") {
				const normalized = normalizeExplicitModel(input.model, deps.config, ctx.modelRegistry, input.async === true);
				if (normalized.reason) return { block: true, reason: normalized.reason };
				if (normalized.model) input.model = normalized.model;
				return;
			}
			if (input.model !== undefined || input.async === true || routePins().model !== undefined || ownsExecutionLoop(deps.config)) return;
			const { complexity } = await classifyExecution({ client: deps.client, request: input.task, packet: scoutTask(deps.cwd, input.task), config: deps.config });
			const role = matrixDefault(false, complexity, "R0").executor_class;
			const ref = resolveRole(deps.config, role);
			// A subscription role is a Pi provider under `<backend>-cli` (PRD-051),
			// never the backend's own name — Pi's built-ins own `opencode`/`opencode-go`.
			// Looking up `ref.backend` for an `external_harness` role finds nothing and
			// the child inherits the parent, which is how an Opus task used to leave
			// the operator's Claude subscription unused.
			const model = ctx.modelRegistry.find(piProviderFor(ref), ref.model);
			if (!model) {
				if (ctx.hasUI) ctx.ui.notify(`subagent ${agent} → inherit (${role} role has no native model)`, "info");
				return;
			}
			const level = thinkingLevelFor(deps.config, ref.backend, EFFORT_BY_COMPLEXITY[complexity]);
			input.model = `${model.provider}/${model.id}${level === undefined ? "" : `:${level}`}`;
			if (ctx.hasUI) ctx.ui.notify(`subagent ${agent} → ${model.id} · ${level ?? "default"} (${complexity})`, "info");
		} catch (error) {
			// An unresolved role or a scout failure leaves the call to upstream.
			process.stderr.write(`leanpi: subagent routing skipped: ${error instanceof Error ? error.message : String(error)}\n`);
		} finally {
			// The card names this child from what routing decided, so it is recorded
			// on every path, after the decision (PRD-052). A card that cannot be named
			// is no reason to block the call: Pi treats a throwing hook as a refusal.
			if (typeof input.task === "string") await recordSubagentCard(event.toolCallId, input, ctx.modelRegistry, deps.cwd).catch(() => undefined);
		}
	});
}
