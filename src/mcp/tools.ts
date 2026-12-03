/**
 * Pi tool definitions for MCP discovery and invocation. Both use the session's
 * existing dispatch guard and the same lazily connected MCP pool.
 */
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorkerMcpServer } from "../backends/worker.js";
import type { LeanPiConfig } from "../core/types.js";
import type { LspMode } from "../lsp/mode.js";
import { lspToolsForMode, LSP_TOOL_NAMES, setActiveLspTurn } from "../lsp/tools.js";
import { resolve, type PermissionDecision, type PermissionsConfig } from "../permissions/rules.js";
import { readSchemaCache, writeServerSchemas, type McpCatalog, type McpServerEntry } from "./catalog.js";
import type { McpPool } from "./client.js";
import { fallbackServers, mcpToolId, requestCapability, type JevSelector, type SelectedMcpTool } from "./select.js";

export const MCP_REQUEST_TOOL_NAME = "mcp_request";
export const MCP_CALL_TOOL_NAME = "mcp_call";

export function mcpToolName(server: string, tool: string): string {
	return `mcp__${server}__${tool}`;
}

/** True for the names this module owns on the surface. */
export function isMcpToolName(name: string): boolean {
	return name.startsWith("mcp__");
}

async function executeMcpTool(pool: McpPool, server: string, tool: string, args: Record<string, unknown>): Promise<AgentToolResult<unknown>> {
	const result = await pool.callTool(server, tool, args);
	return {
		content: result.content as AgentToolResult<unknown>["content"],
		details: { server, tool },
		...(result.isError ? { isError: true } : {}),
	};
}

export function mcpToolDefinition(tool: SelectedMcpTool, pool: McpPool): ToolDefinition {
	const parameters = (tool.inputSchema ?? {}) as Record<string, unknown>;
	return {
		name: mcpToolName(tool.server, tool.tool),
		label: `${tool.server}/${tool.tool}`,
		description: tool.description || `MCP tool ${tool.server}/${tool.tool}`,
		parameters: Object.keys(parameters).length > 0 ? (parameters as never) : (Type.Object({}) as never),
		execute: async (_id: string, args: Record<string, unknown>) => executeMcpTool(pool, tool.server, tool.tool, args),
	} as unknown as ToolDefinition;
}

/** One definition per admitted tool; the executor tool set's MCP half. */
export function mcpToolDefinitions(tools: SelectedMcpTool[], pool: McpPool): ToolDefinition[] {
	return tools.map((tool) => mcpToolDefinition(tool, pool));
}

/** The turn lane owns only the LSP portion of Pi's active tools. */
export interface ToolSurfaceHost {
	getActiveTools?(): string[];
	setActiveTools?(names: string[]): void;
}

export interface ToolSurface {
	apply(mode: LspMode): void;
}

export function createToolSurface(host: ToolSurfaceHost): ToolSurface {
	return {
		apply(mode) {
			setActiveLspTurn(mode);
			if (host.getActiveTools === undefined || host.setActiveTools === undefined) return;
			const current = host.getActiveTools();
			const kept = current.filter((name) => !(LSP_TOOL_NAMES as readonly string[]).includes(name));
			const next = [...kept, ...lspToolsForMode(mode)];
			if (next.length !== current.length || next.some((name, index) => name !== current[index])) host.setActiveTools(next);
		},
	};
}

export interface McpRequestDeps {
	pool: McpPool;
	/** Rebuilt per call, so a `/mcp refresh` is visible to the next request. */
	catalog: () => McpCatalog;
	config: LeanPiConfig;
	cwd: string;
	client?: JevSelector;
	ready?: () => Promise<void>;
	maxTools?: number;
}

/** Discover one schema while keeping the startup tool definitions fixed. */
export function mcpRequestDefinition(deps: McpRequestDeps): ToolDefinition {
	let description: string | undefined;
	return {
		name: MCP_REQUEST_TOOL_NAME,
		label: MCP_REQUEST_TOOL_NAME,
		get description(): string {
			if (description !== undefined) return description;
			// Capture the catalog when Pi first reads the tool. JEV-off startup has
			// discovered its direct set by then, and later refreshes cannot change it.
			const catalog = deps.catalog();
			const eligible = !deps.client || deps.client.getMode?.() === "disabled" ? new Set(fallbackServers(catalog)) : undefined;
			const rows = catalog.tools
				.filter((record) => eligible === undefined || eligible.has(record.server))
				.map((record) => `- ${mcpToolId(record.server, record.tool)}: ${record.summary.split("\n")[0]!.slice(0, 100)}`);
			const bundled = catalog.entries.filter((entry) => entry.bundled && entry.enabled).map((entry) => entry.name);
			description = [
				"Get the input schema for one MCP tool. Give its exact name (server/tool), or describe what you need. Then invoke it with mcp_call.",
				...(bundled.length > 0 ? [`Browser automation and debugging servers: ${bundled.join(", ")}. Ask for a server by name to list its tools.`] : []),
				...(rows.length > 0 ? ["Available at startup:", ...rows] : []),
			].join("\n");
			return description;
		},
		parameters: Type.Object({ query: Type.String({ description: "What capability you need, in one sentence." }) }),
		execute: async (_id: string, params: Record<string, unknown>): Promise<AgentToolResult<unknown>> => {
			await deps.ready?.();
			const query = typeof params.query === "string" ? params.query : "";
			const admission = await requestCapability({
				query,
				catalog: deps.catalog(),
				config: deps.config,
				cwd: deps.cwd,
				live: [],
				loadBundledTools: async (server) => {
					const cached = readSchemaCache(deps.cwd)[server];
					if (cached?.length) return cached;
					const tools = await deps.pool.listTools(server);
					writeServerSchemas(deps.cwd, server, tools);
					return tools;
				},
				...(deps.client ? { client: deps.client } : {}),
				...(deps.maxTools === undefined ? {} : { maxTools: deps.maxTools }),
			});
			if (!admission.ok || admission.admitted === null) {
				const message = admission.refusal?.message ?? "no capability was admitted";
				return { content: [{ type: "text", text: `mcp_request refused: ${message}` }], details: { ok: false } };
			}
			const { server, tool, description, inputSchema } = admission.admitted;
			const schema = { server, tool, description, inputSchema };
			return {
				content: [{ type: "text", text: JSON.stringify(schema) }],
				details: { ok: true, server, tool },
			};
		},
	} as unknown as ToolDefinition;
}

export function mcpCallDefinition(deps: Pick<McpRequestDeps, "pool" | "catalog" | "client" | "ready">): ToolDefinition {
	const parameters = Type.Object({
		server: Type.String({ minLength: 1 }),
		tool: Type.String({ minLength: 1 }),
		arguments: Type.Object({}, { additionalProperties: true }),
	});
	return {
		name: MCP_CALL_TOOL_NAME,
		label: MCP_CALL_TOOL_NAME,
		description: "Invoke an MCP tool with its server name, tool name and arguments object. Use mcp_request to get the tool's input schema.",
		parameters,
		execute: async (_id, { server, tool, arguments: args }) => {
			await deps.ready?.();
			const catalog = deps.catalog();
			const entry = catalog.entries.find((entry) => entry.name === server && entry.enabled);
			const fallback = !deps.client || deps.client.getMode?.() === "disabled";
			if (
				catalog.maxTools === 0 ||
				!entry ||
				(fallback && !entry.bundled && !fallbackServers(catalog).includes(server)) ||
				!catalog.tools.some((record) => record.server === server && record.tool === tool)
			) {
				throw new Error(`MCP tool ${server}/${tool} is unavailable. Use mcp_request to discover available tools.`);
			}
			return executeMcpTool(deps.pool, server, tool, args as Record<string, unknown>);
		},
	} as ToolDefinition<typeof parameters>;
}

// ---------------------------------------------------------------------------
// The vendor harness projection (PRD-045 Phase 3)
// ---------------------------------------------------------------------------

/** One MCP server as a vendor CLI configures it; the packet's own shape. */
export type VendorMcpServer = WorkerMcpServer;

export interface VendorMcpResolution {
	servers: VendorMcpServer[];
	/** Selected tools the guard did not resolve to `allow`, and why. */
	withheld: Array<{ capability: string; decision: Exclude<PermissionDecision, "allow"> }>;
}

function serverConfigOf(entry: McpServerEntry, env?: NodeJS.ProcessEnv): VendorMcpServer {
	if (entry.transport === "stdio") {
		return { name: entry.name, transport: "stdio", command: entry.command ?? "", args: [...entry.args], env: { ...entry.env }, tools: [] };
	}
	const headers = { ...entry.headers };
	// A `tokenEnv` reference resolves here, at the spawn boundary: the value belongs
	// in the child's transport, never in a catalog row or a model prompt.
	const token = entry.tokenEnv ? env?.[entry.tokenEnv] : undefined;
	if (token && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) headers.authorization = `Bearer ${token}`;
	return {
		name: entry.name,
		transport: "http",
		url: entry.url ?? "",
		...(Object.keys(headers).length > 0 ? { headers } : {}),
		tools: [],
	};
}

/**
 * Project the selected tools onto vendor-ready server configs. A vendor loop is
 * outside PRD-017's guard and cannot `ask`, so only tools that resolve to
 * `allow` are handed over; `ask` and `deny` are withheld and reported.
 *
 * Secrets in a server's `env` travel in the child's argv/env and nowhere else:
 * this returns them, and the caller passes them straight to the spawn.
 */
export function resolveVendorServers(input: {
	tools: SelectedMcpTool[];
	catalog: McpCatalog;
	permissions: PermissionsConfig;
	/** The environment a `tokenEnv` reference resolves against. */
	env?: NodeJS.ProcessEnv;
}): VendorMcpResolution {
	const entries = new Map(input.catalog.entries.map((entry) => [entry.name, entry]));
	const byServer = new Map<string, VendorMcpServer>();
	const withheld: VendorMcpResolution["withheld"] = [];
	for (const tool of input.tools) {
		const capability = `mcp:${tool.server}/${tool.tool}`;
		const decision = resolve(capability, input.permissions).decision;
		if (decision !== "allow") {
			withheld.push({ capability, decision });
			continue;
		}
		const entry = entries.get(tool.server);
		if (!entry) continue;
		const server = byServer.get(tool.server) ?? serverConfigOf(entry, input.env);
		server.tools.push(mcpToolName(tool.server, tool.tool));
		byServer.set(tool.server, server);
	}
	return { servers: [...byServer.values()], withheld };
}
