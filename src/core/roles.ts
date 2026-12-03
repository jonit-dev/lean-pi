/**
 * Role → backend resolution (PRD-001, FR-041–FR-045).
 *
 * Routing code calls `resolveRole` and never names a vendor, so a local
 * self-hosted endpoint and a metered API provider are usable in the same
 * session with no reconfiguration.
 */
import type { BackendRef, LeanPiConfig, ModelRole } from "./types.js";
import { resolveRoleViaRanking } from "../capability/index.js";

export class UnresolvedRoleError extends Error {
	constructor(role: ModelRole) {
		super(`No backend configured for role "${role}" and no role is available to fall back to.`);
		this.name = "UnresolvedRoleError";
	}
}

/**
 * The explicit ladder (§27). A role with no configured entry resolves down its
 * own chain, which never crosses the executor/review families except at the
 * shared `quick` floor.
 */
export const ROLE_FALLBACK_CHAINS: Record<ModelRole, ModelRole[]> = {
	quick: ["quick", "balanced", "strong", "specialist"],
	balanced: ["balanced", "quick", "strong", "specialist"],
	strong: ["strong", "balanced", "quick", "specialist"],
	specialist: ["specialist", "balanced", "quick", "strong"],
	review_quick: ["review_quick", "quick"],
	review_strong: ["review_strong", "review_quick", "quick"],
};

/**
 * The nearest configured role in the ladder wins when no ranking is available;
 * with one (PRD-024), the capability index picks the cheapest bound model that
 * clears the role's floor and price ceiling, and an unreadable or invalid
 * ranking falls back to the static `models:` map with the reason reported once.
 */
export function resolveRole(config: LeanPiConfig, role: ModelRole): BackendRef {
	const ranked = resolveRoleViaRanking(config, role);
	if (ranked) return ranked;
	for (const candidate of ROLE_FALLBACK_CHAINS[role]) {
		const entry = config.models[candidate];
		if (!entry) continue;
		const backend = config.backends[entry.backend];
		if (!backend || backend.enabled === false) continue;
		return { backend: entry.backend, model: entry.model, type: backend.type };
	}
	throw new UnresolvedRoleError(role);
}

/** The role whose chain entry answered an avoidance request. */
export interface RoleAvoidance {
	ref: BackendRef;
	/** `role` when nothing was avoided; the ladder entry that filled it otherwise. */
	from: ModelRole;
}

/**
 * The role's backend, walked down `ROLE_FALLBACK_CHAINS` past any backend the
 * caller calls unavailable. Used when a provider has just refused the session
 * (a 402/429 Pi's own loop had nothing to fall back to), so the next turn runs
 * on a backend that can still answer instead of failing the same way again.
 *
 * A backend two roles share is skipped for both, which is the point: `balanced`
 * and `quick` on one provider reach `strong` when that provider is down. When
 * every entry is unavailable the requested role is returned unchanged — the
 * caller's fallback is not this function's to invent. Native-only recovery
 * returns undefined when no eligible native backend remains.
 */
export function resolveRoleAvoiding(
	config: LeanPiConfig,
	role: ModelRole,
	unavailable: (backend: string) => boolean,
): RoleAvoidance;
export function resolveRoleAvoiding(
	config: LeanPiConfig,
	role: ModelRole,
	unavailable: (backend: string) => boolean,
	options: { nativeOnly?: boolean },
): RoleAvoidance | undefined;
export function resolveRoleAvoiding(
	config: LeanPiConfig,
	role: ModelRole,
	unavailable: (backend: string) => boolean,
	options?: { nativeOnly?: boolean },
): RoleAvoidance | undefined {
	const eligible = options?.nativeOnly
		? { ...config, backends: Object.fromEntries(Object.entries(config.backends).filter(([name, backend]) => backend.type === "native" && !unavailable(name))) }
		: config;
	for (const candidate of ROLE_FALLBACK_CHAINS[role]) {
		let ref: BackendRef;
		try {
			ref = resolveRole(eligible, candidate);
		} catch {
			continue;
		}
		if (!unavailable(ref.backend)) return { ref, from: candidate };
	}
	return options?.nativeOnly ? undefined : { ref: resolveRole(config, role), from: role };
}
