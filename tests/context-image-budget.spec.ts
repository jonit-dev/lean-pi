import { globSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import type { ContextConfig } from "../src/core/types.js";
import { fixtureRepo, bootSession, bindHeadlessUI, nativeBackend, writeConfig } from "./helpers/fixtures.js";
import { startStubBackend, type StubStep } from "./helpers/stub-backend.js";

const PNG = readFileSync(new URL("./runtime/fixtures/web/baseline.png", import.meta.url));
const image = (bytes: Buffer) => ({ type: "image" as const, data: bytes.toString("base64"), mimeType: "image/png" });
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function visionSession(
	context: Record<string, number> = {},
	options: { steps?: StubStep[]; modifyContext?: (context: ContextConfig) => void } = {},
) {
	const stub = await startStubBackend(options.steps ?? [{ text: "done" }]);
	cleanup.push(() => stub.close());
	const { cwd, agentDir } = fixtureRepo();
	cleanup.push(() => {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});
	writeConfig(cwd, {
		backends: { local: nativeBackend(stub.baseUrl, { input: ["text", "image"] }) },
		models: { quick: { backend: "local", model: "vision" }, balanced: { backend: "local", model: "vision" } },
		lsp: { mode: "off" },
		jev: { mode: "disabled" },
		context,
	});
	const config = options.modifyContext ? loadConfig(cwd) : undefined;
	if (config) options.modifyContext?.(config.context);
	const app = await bootSession({ cwd, agentDir, config });
	cleanup.push(() => app.session.dispose());
	await bindHeadlessUI(app);
	return { cwd, session: app.session, config: app.activation.config.context };
}

async function screenshot(context: Record<string, number>, input = image(PNG)) {
	const { cwd, session } = await visionSession(context);
	const result = await session.extensionRunner.emitToolResult({
		type: "tool_result",
		toolCallId: "capture-1",
		toolName: "take_screenshot",
		input: {},
		isError: false,
		content: [input],
		structuredContent: { captured: true },
	});
	return { cwd, result };
}

function expectArchivedPng(cwd: string, ref: string | undefined) {
	expect(ref).toMatch(/^artifact:\/\/image\/[a-f\d]{64}$/);
	const hash = ref!.split("/").at(-1)!;
	const [path] = globSync(join(cwd, ".leanpi", "artifacts", "*", "artifacts", "image", hash));
	expect(path).toBeDefined();
	expect(readFileSync(path!)).toEqual(PNG);
}

it("compresses an image-only tool result before admission and archives the original PNG", async () => {
	const { cwd, result } = await screenshot({ image_max_bytes: 256, image_max_width: 8, image_max_height: 8 });
	const resized = result?.content?.find((part) => part.type === "image");
	expect(resized?.data.length).toBeLessThan(256);
	expect(resized?.data).not.toBe(image(PNG).data);
	expect(result?.structuredContent).toEqual({ captured: true });
	const note = result?.content?.find((part) => part.type === "text");
	expectArchivedPng(cwd, note?.text.match(/artifact:\/\/image\/[a-f\d]{64}/)?.[0]);
});

it("uses an artifact note when the tool image cannot fit the configured byte cap", async () => {
	const { cwd, result } = await screenshot({ image_max_bytes: 4 });
	expect(result?.content?.some((part) => part.type === "image")).toBe(false);
	const note = result?.content?.find((part) => part.type === "text");
	expectArchivedPng(cwd, note?.text.match(/artifact:\/\/image\/[a-f\d]{64}/)?.[0]);
});

it.each([
	{ budget: {}, first: 8, edits: 1 },
	{ budget: { image_total_max_bytes: 920 }, first: 2, edits: 1 },
])("keeps history intact at the watermark and prunes in one batch after crossing $budget", async ({ budget, first, edits }) => {
	const { session } = await visionSession(budget);
	const manager = session.sessionManager;
	const editEntries = () => manager.getEntries().filter((entry) => entry.type === "context_edit");
	const payloads = Array.from({ length: first + 1 }, (_, index) => image(Buffer.concat([PNG, Buffer.from([index])])));
	await session.prompt("look at these screenshots", { images: payloads.slice(0, first) });
	await session.prompt("same screenshots, different question");
	expect(editEntries()).toEqual([]);

	await session.prompt("here is one more", { images: payloads.slice(first) });
	expect(editEntries()).toHaveLength(edits);
	const liveImages = () =>
		manager.buildSessionContext().messages.flatMap((message) =>
			message.role === "user" && Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : [],
		);
	expect(liveImages()).toEqual(payloads.slice(-2));
	const original = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
	expect(original).toMatchObject({ message: { content: expect.arrayContaining(payloads.slice(0, first)) } });
	await session.prompt("answer using the retained screenshots");
	expect(editEntries()).toHaveLength(edits);
	expect(liveImages()).toEqual(payloads.slice(-2));
});

it("uses image budget defaults for an SDK config created before the image settings existed", async () => {
	const { session } = await visionSession({}, {
		modifyContext: (context) => {
			for (const key of Object.keys(context)) {
				if (key.startsWith("image_")) Reflect.deleteProperty(context, key);
			}
		},
	});
	await session.prompt("keep this screenshot", { images: [image(PNG)] });
	expect(session.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toEqual([]);
});

it("keeps a bounded normalized Pi image without requiring a resize", async () => {
	const canonical = image(PNG);
	const { result } = await screenshot({ image_max_bytes: 460 }, { ...canonical, data: canonical.data + "\n".repeat(32) });
	expect(result?.content).toContainEqual(canonical);
});

it("avoids pruning on every small addition when the protected images exceed the watermark", async () => {
	const small = { ...image(PNG), data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" };
	const { session } = await visionSession({ image_total_max_bytes: 350 });
	const manager = session.sessionManager;
	const edits = () => manager.getEntries().filter((entry) => entry.type === "context_edit");
	await session.prompt("remember these", { images: [small, image(PNG)] });
	await session.prompt("add a small screenshot", { images: [small] });
	expect(edits()).toEqual([]);
	await session.prompt("add another small screenshot", { images: [small] });
	expect(edits()).toHaveLength(1);
});

it("uses the file parser's retention default and validation for SDK-supplied context", async () => {
	const { config } = await visionSession({}, {
		modifyContext: (context) => {
			context.image_max_live = 1;
			Reflect.deleteProperty(context, "image_keep_recent");
		},
	});
	expect(config.image_keep_recent).toBe(1);
	await expect(visionSession({}, { modifyContext: (context) => { context.image_keep_recent = 9; } })).rejects.toThrow("context.image_keep_recent");
});

it("prunes a real tool result while preserving its call metadata, text, and artifact note", async () => {
	const { cwd, session } = await visionSession({ image_max_live: 2, image_max_bytes: 256, image_max_width: 8, image_max_height: 8 }, {
		steps: [
			{ toolCalls: ["old", "new", "newest"].map((id) => ({ id, name: "read", args: { path: "capture.png" } })) },
			{ text: "done" },
		],
	});
	writeFileSync(join(cwd, "capture.png"), PNG);
	await session.prompt("read the screenshot three times");
	const manager = session.sessionManager;
	const raw = manager.getEntries().flatMap((entry) => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
	const live = manager.buildSessionContext().messages.filter((message) => message.role === "toolResult");
	expect(raw).toHaveLength(3);
	expect(live).toHaveLength(3);
	const [old, ...recent] = raw;
	const [edited, ...retained] = live;
	expect(edited).toMatchObject({ toolCallId: old!.toolCallId, toolName: "read" });
	expect(old!.content.filter((part) => part.type === "image")).toHaveLength(1);
	expect(edited!.content.some((part) => part.type === "image")).toBe(false);
	const originalText = old!.content.filter((part) => part.type === "text");
	expect(originalText).toHaveLength(2);
	expect(edited!.content).toEqual(expect.arrayContaining(originalText));
	expectArchivedPng(cwd, originalText[1]?.text.match(/artifact:\/\/image\/[a-f\d]{64}/)?.[0]);
	expect(retained).toEqual(recent);
	expect(retained.every((message) => message.content.some((part) => part.type === "image"))).toBe(true);
});
