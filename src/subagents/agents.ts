/**
 * The target agent's runner, read through pi-subagents' own discovery.
 *
 * An `external-cli` or `external-job` agent is a command, not a Pi child: it has
 * no registry to route a model into, and upstream refuses the call outright when
 * one is written (`uses runner.type='external-cli' and does not support: model
 * override`) — so routing one there failed every spawn of `claude-code`, whether
 * or not the caller had named a model. Anything else is native Pi, which is the
 * same test upstream applies, so no name list is maintained here.
 *
 * pi-subagents does not export discovery from its package map, so it is imported
 * by path, resolved through the installed package: npm's hoisted layout and
 * pnpm's symlink both work the way Node resolves a bare specifier.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { packageRootForPath } from "./package-root.js";

interface DiscoveredAgent {
	name: string;
	runner?: { type?: string };
}

interface AgentDiscovery {
	discoverAgents(cwd: string, scope: string, provider?: string, options?: { projectTrusted?: boolean }): { agents: DiscoveredAgent[] };
	resolveAgentName(name: string, agents: DiscoveredAgent[]): { agent?: DiscoveredAgent; error?: string };
}

/**
 * `native` is a Pi child and can carry a routed model, `external` is a command and
 * refuses one, and `unknown` is a lookup that could not answer. Only a proven
 * native child is routed: an unreadable profile is not proof, so it leaves
 * `input.model` untouched — the pre-052 path, never a crash (PRD-052 Phase 1).
 */
export type AgentRunner = "native" | "external" | "unknown";

type DiscoveryLoader = () => Promise<AgentDiscovery | undefined>;

let loader: DiscoveryLoader = loadPiSubagentsAgents;
let discovery: Promise<AgentDiscovery | undefined> | undefined;

function loadPiSubagentsAgents(): Promise<AgentDiscovery | undefined> {
	// 0.88 resolves the entry to `bundle/index.js`, so the root is the nearest manifest above it.
	const root = packageRootForPath(createRequire(import.meta.url).resolve("pi-subagents"), {});
	if (root === undefined) {
		process.stderr.write("leanpi: subagent discovery unavailable: pi-subagents has no package manifest\n");
		return Promise.resolve(undefined);
	}
	discovery ??= import(pathToFileURL(join(root, "src/agents/agents.js")).href)
		.then((module) => module as AgentDiscovery)
		.catch((error: unknown) => {
			// A failed import is not an answer: drop it so the next call retries.
			discovery = undefined;
			process.stderr.write(`leanpi: subagent discovery unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
			return undefined;
		});
	return discovery;
}

/** cwd + name → this agent's runner. Cached per session, cleared on a switch. */
const runnerByAgent = new Map<string, AgentRunner>();

/** Upstream's own rule: a runner that is not one of the external ones is native Pi. */
const EXTERNAL_RUNNERS = new Set(["external-cli", "external-job"]);

const AGENT_ALIASES = new Map([
	["general", ["worker", "delegate"]],
	["general-purpose", ["worker", "delegate"]],
	["review", ["reviewer", "evidence-auditor"]],
	["explore", ["scout", "researcher"]],
	["plan", ["oracle", "scout"]],
]);

export async function resolveAgentAlias(cwd: string, name: string, scope: string, provider?: string, projectTrusted?: boolean): Promise<{ name?: string; reason?: string }> {
	const selector = name.trim();
	const aliases = AGENT_ALIASES.get(selector);
	if (!aliases) return {};
	const api = await loader();
	if (!api) return {};
	const { agents } = api.discoverAgents(cwd, scope, provider, { projectTrusted });
	const explicit = api.resolveAgentName(selector, agents);
	if (explicit.agent || explicit.error) return {};
	for (const alias of aliases) {
		const matched = api.resolveAgentName(alias, agents).agent;
		if (matched) return { name: matched.name };
	}
	const options = [...new Set(agents.map((agent) => agent.name))].sort();
	return { reason: `Unknown subagent "${name}". Available agents: ${options.join(", ") || "none"}.` };
}

/**
 * A native built-in carries no `runner` field at all, and a call that names no agent
 * resolves no profile either, so both answer `native` — the same answer upstream
 * reaches by refusing a model override on its external runners only.
 */
export async function agentRunner(cwd: string, name: string, scope = "both", provider?: string, projectTrusted?: boolean): Promise<AgentRunner> {
	const key = JSON.stringify([cwd, name, scope, provider, projectTrusted]);
	const cached = runnerByAgent.get(key);
	if (cached !== undefined) return cached;
	let runner: AgentRunner;
	try {
		const api = await loader();
		if (api === undefined) runner = "unknown";
		else {
			const type = api.resolveAgentName(name, api.discoverAgents(cwd, scope, provider, { projectTrusted }).agents).agent?.runner?.type;
			runner = type !== undefined && EXTERNAL_RUNNERS.has(type) ? "external" : "native";
		}
	} catch (error) {
		process.stderr.write(`leanpi: subagent runner lookup failed: ${error instanceof Error ? error.message : String(error)}\n`);
		runner = "unknown";
	}
	// Only a real answer is worth keeping; an uncertain one is re-read, never remembered.
	if (runner !== "unknown") runnerByAgent.set(key, runner);
	return runner;
}

/** A session switch re-reads the agent profiles; a `/new` must not inherit the last one's. */
export function resetAgentRunners(): void {
	runnerByAgent.clear();
}

/** Read the agent profiles from somewhere else: the specs drive a controlled lookup through it. */
export function setAgentDiscovery(use: DiscoveryLoader | undefined): void {
	loader = use ?? loadPiSubagentsAgents;
	runnerByAgent.clear();
}
