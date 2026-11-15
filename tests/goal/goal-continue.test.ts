/**
 * `/goal` continuation: a settled turn with an active goal starts the next turn.
 *
 * Before this, nothing re-prompted the agent: a goal session stopped whenever
 * the model chose to, with the goal still `active` and `turns_used: 0`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activate } from "../../src/index.js";
import { clearLanes } from "../../src/commands/session.js";
import { loadConfig } from "../../src/core/config.js";
import { createGoalHandler, createGoalStore, GOAL_BLOCKED_PREFIX, GOAL_CONTINUE_PREFIX, GOAL_VERIFY_PREFIX, goalContinuation, newGoalState, type SettledTurn } from "../../src/goal/index.js";
import { fixtureCwd } from "./helpers.js";

const SESSION = "s1";

function setup(limits = { max_turns: 0, max_cost: 0 }) {
	const store = createGoalStore(fixtureCwd());
	store.save(newGoalState("finish PRD-828 to 100%", limits, "2026-11-06T00:00:00.000Z", SESSION));
	return store;
}

const turn = (over: Partial<SettledTurn> = {}): SettledTurn => ({ completed: true, usedTools: true, ask: "do it", answer: "Phase 1 done.", ...over });

const say = (role: "user" | "assistant", text: string) => ({ role, content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() });

/** One wired session: Pi's event handlers, the command table, and what the hooks sent. */
function harness(prefix: string) {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	const env = { HOME: cwd, PATH: "", XDG_CONFIG_HOME: join(cwd, ".config") };
	writeFileSync(join(cwd, "leanpi.config.yaml"), "backends:\n  local: { type: native, baseUrl: https://example.test }\nmodels:\n  quick: { backend: local, model: cheap }\nlsp: { mode: off }\njev: { mode: disabled }\n");
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sent: string[] = [];
	const notifies: string[] = [];
	// Pi's own number, mutable like the footer's: null right after a compaction.
	const usage: { percent: number | null } = { percent: 1 };
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(event, handler),
		registerTool: () => {},
		registerCommand: (name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, definition),
		registerProvider: () => {},
		setModel: async () => true,
		setThinkingLevel: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		appendEntry: () => {},
		sendUserMessage: (text: string) => sent.push(text),
	};
	const ctx = {
		hasUI: true,
		cwd,
		isIdle: () => true,
		sessionManager: { getSessionId: () => "pi-session", getEntries: () => [], getBranch: () => [] },
		getContextUsage: () => ({ tokens: 1, contextWindow: 200_000, percent: usage.percent }),
		modelRegistry: { find: () => undefined },
		ui: { notify: (text: string) => notifies.push(text), setStatus: () => {}, setWidget: () => {}, input: async () => undefined },
	};
	clearLanes();
	activate(pi as never, { cwd, config: loadConfig(cwd, {}, env), env });
	return { cwd, ctx, handlers, commands, sent, notifies, usage };
}

describe("goal continuation on a settled turn", () => {
	it("continues an active goal after a completed turn and counts the turn", () => {
		const store = setup();
		const next = goalContinuation(store, SESSION, turn(), () => 0);
		expect(next && "continue" in next && next.continue.startsWith(GOAL_CONTINUE_PREFIX)).toBe(true);
		expect(store.load()).toMatchObject({ active: true, turns_used: 1 });
	});

	it("does nothing for an aborted turn, another session's goal, or a stopped goal", () => {
		const store = setup();
		expect(goalContinuation(store, SESSION, turn({ completed: false }), () => 0)).toBeUndefined();
		expect(goalContinuation(store, "other", turn(), () => 0)).toBeUndefined();
		store.save({ ...store.load()!, active: false });
		expect(goalContinuation(store, SESSION, turn(), () => 0)).toBeUndefined();
	});

	it("challenges a first GOAL_MET and stops only when the verification turn repeats it", () => {
		const met = setup();
		const claim = goalContinuation(met, SESSION, turn({ answer: "Remaining items are your laptop runs and your deploy.\n\nGOAL_MET" }), () => 0);
		expect(claim && "continue" in claim && claim.continue.startsWith(GOAL_VERIFY_PREFIX)).toBe(true);
		expect(met.load()?.active).toBe(true);
		const reopened = goalContinuation(met, SESSION, turn({ ask: (claim as { continue: string }).continue, answer: "PRD 06 is still open. Starting it." }), () => 0);
		expect(reopened && "continue" in reopened).toBe(true);
		expect(met.load()?.active).toBe(true);
		const verify = goalContinuation(met, SESSION, turn({ answer: "done\nGOAL_MET" }), () => 0) as { continue: string };
		expect(goalContinuation(met, SESSION, turn({ ask: verify.continue, usedTools: false, answer: "Every part checked.\n\n**GOAL_MET**" }), () => 0)).toMatchObject({ stopped: expect.stringMatching(/^GOAL_MET/) });
		expect(met.load()?.active).toBe(false);
	});

	it("challenges a first BLOCKED and waits for the user only when the check turn repeats it", () => {
		const blocked = setup();
		// The live-studio roadmap stopped here with PRD-005 and PRD-010 still open.
		const claim = goalContinuation(blocked, SESSION, turn({ answer: "x\nBLOCKED: PRD-003 needs João's decision" }), () => 0);
		expect(claim && "continue" in claim && claim.continue.startsWith(GOAL_BLOCKED_PREFIX)).toBe(true);
		expect(blocked.load()?.active).toBe(true);
		const ask = (claim as { continue: string }).continue;
		expect(goalContinuation(blocked, SESSION, turn({ ask, answer: "nothing else can move\nBLOCKED: needs the npm token" }), () => 0)).toMatchObject({ stopped: expect.stringMatching(/^BLOCKED: needs the npm token/) });
		expect(blocked.load()).toMatchObject({ active: false, blocked: true });
	});

	it("resumes a goal blocked on the user when the user answers in the same session", () => {
		const store = setup();
		store.save({ ...store.load()!, active: false, blocked: true });
		expect(goalContinuation(store, "other", turn({ ask: "keep going" }), () => 0)).toBeUndefined();
		const next = goalContinuation(store, SESSION, turn({ ask: "keep going", answer: "GOAL_MET — no. PRD-003 onward remain." }), () => 0);
		expect(next && "continue" in next && next.continue.startsWith(GOAL_CONTINUE_PREFIX)).toBe(true);
		expect(store.load()).toMatchObject({ active: true });
		expect(store.load()?.blocked).toBeUndefined();
	});

	it("lets /goal stop drop a goal that waits on the user", async () => {
		const store = setup();
		store.save({ ...store.load()!, active: false, blocked: true });
		const result = await createGoalHandler({ cwd: "", store, sessionId: SESSION, costSoFar: () => 0 })("stop", { cwd: "" } as never);
		expect(result.ok).toBe(true);
		expect(goalContinuation(store, SESSION, turn({ ask: "hi" }), () => 0)).toBeUndefined();
	});

	it("does not stop on a marker that is not the last line", () => {
		const store = setup();
		const next = goalContinuation(store, SESSION, turn({ answer: "GOAL_MET is what I will say later.\nStill on phase 2." }), () => 0);
		expect(next && "continue" in next).toBe(true);
	});

	it("AC-1: a no-tool continuation turn ending BLOCKED gets the check turn, not the guard", () => {
		const store = setup();
		// Row 2132 of the live-studio session: "working context exhausted mid-goal".
		const next = goalContinuation(store, SESSION, turn({ ask: `${GOAL_CONTINUE_PREFIX} "x"`, usedTools: false, answer: "context is low\n\nBLOCKED: working context exhausted mid-goal" }), () => 0);
		expect(next && "continue" in next && next.continue.startsWith(GOAL_BLOCKED_PREFIX)).toBe(true);
		expect(store.load()?.active).toBe(true);
	});

	it("AC-2: a no-tool continuation turn ending GOAL_MET gets the verify turn", () => {
		const store = setup();
		const next = goalContinuation(store, SESSION, turn({ ask: `${GOAL_CONTINUE_PREFIX} "x"`, usedTools: false, answer: "all done\nGOAL_MET" }), () => 0);
		expect(next && "continue" in next && next.continue.startsWith(GOAL_VERIFY_PREFIX)).toBe(true);
		expect(store.load()?.active).toBe(true);
	});

	it("stops when a continuation turn makes no tool call, so it cannot spin", () => {
		const store = setup();
		const next = goalContinuation(store, SESSION, turn({ ask: `${GOAL_CONTINUE_PREFIX} "x"`, usedTools: false }), () => 0);
		expect(next).toMatchObject({ stopped: expect.stringMatching(/^BLOCKED/) });
		expect(store.load()?.active).toBe(false);
	});

	it("stops at the turn and cost caps", () => {
		const turns = setup({ max_turns: 1, max_cost: 0 });
		expect(goalContinuation(turns, SESSION, turn(), () => 0)).toMatchObject({ stopped: "BUDGET_EXCEEDED: turns 1/1" });
		const cost = setup({ max_turns: 0, max_cost: 2 });
		expect(goalContinuation(cost, SESSION, turn(), () => 2.5)).toMatchObject({ stopped: "BUDGET_EXCEEDED: cost $2.50/$2.00" });
	});
});

describe("goal continuation through activate()", () => {
	it("a settled turn with a running goal sends the next turn; Escape does not", async () => {
		const h = harness("leanpi-goal-wire-");
		await h.commands.get("goal")!.handler("finish PRD-828", h.ctx);
		expect(h.sent).toEqual(["finish PRD-828"]);

		await h.handlers.get("agent_end")?.({ messages: [say("user", "finish PRD-828"), say("assistant", "Phase 1 done.")] }, h.ctx);
		await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
		expect(h.sent).toHaveLength(2);
		expect(h.sent[1]).toContain(GOAL_CONTINUE_PREFIX);

		await h.handlers.get("agent_end")?.({ messages: [say("user", "x"), say("assistant", "half")] }, h.ctx);
		await h.handlers.get("agent_settled")?.({ aborted: true }, h.ctx);
		expect(h.sent).toHaveLength(2);
		clearLanes();
	});

	it("AC-4: the continuation prompt carries Pi's context level, and no number when Pi has none", async () => {
		const h = harness("leanpi-goal-context-");
		await h.commands.get("goal")!.handler("finish PRD-828", h.ctx);

		h.usage.percent = 41;
		await h.handlers.get("agent_end")?.({ messages: [say("user", "x"), say("assistant", "Phase 1 done.")] }, h.ctx);
		await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
		expect(h.sent[1]).toContain("Context: 41% of the window is in use");

		h.usage.percent = null;
		await h.handlers.get("agent_end")?.({ messages: [say("user", "x"), say("assistant", "Phase 2 done.")] }, h.ctx);
		await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
		expect(h.sent[2]).not.toMatch(/Context: \d/);
		expect(h.sent[2]).toContain("LeanPi compacts it automatically");
		clearLanes();
	});

	it("AC-5: session_start says when an earlier session's goal is not running here", async () => {
		const earlier = harness("leanpi-goal-earlier-");
		createGoalStore(earlier.cwd).save(newGoalState("finish PRD-828", { max_turns: 0, max_cost: 0 }, "2026-11-14T23:57:10.000Z", "an-earlier-session"));
		await earlier.handlers.get("session_start")?.({ reason: "startup" }, earlier.ctx);
		expect(earlier.notifies.some((text) => text.includes("a goal from an earlier session is not running here"))).toBe(true);

		const mine = harness("leanpi-goal-mine-");
		await mine.commands.get("goal")!.handler("finish PRD-828", mine.ctx);
		await mine.handlers.get("session_start")?.({ reason: "startup" }, mine.ctx);
		expect(mine.notifies.some((text) => text.includes("a goal from an earlier session is not running here"))).toBe(false);
		clearLanes();
	});
});
