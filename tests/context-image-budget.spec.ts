import { globSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { fixtureRepo, bootSession, bindHeadlessUI, nativeBackend, writeConfig } from "./helpers/fixtures.js";
import { startStubBackend } from "./helpers/stub-backend.js";

const PNG = readFileSync(new URL("./runtime/fixtures/web/baseline.png", import.meta.url));
const image = (bytes: Buffer) => ({ type: "image" as const, data: bytes.toString("base64"), mimeType: "image/png" });
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function visionSession(context: Record<string, number> = {}, useLegacyConfig = false) {
	const stub = await startStubBackend([], { respond: () => ({ text: "done" }) });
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
	const config = useLegacyConfig ? loadConfig(cwd) : undefined;
	if (config) {
		for (const key of Object.keys(config.context)) {
			if (key.startsWith("image_")) Reflect.deleteProperty(config.context, key);
		}
	}
	const app = await bootSession({ cwd, agentDir, config });
	cleanup.push(() => app.session.dispose());
	await bindHeadlessUI(app);
	return { cwd, session: app.session };
}

async function screenshot(context: Record<string, number>) {
	const { cwd, session } = await visionSession(context);
	const result = await session.extensionRunner.emitToolResult({
		type: "tool_result",
		toolCallId: "capture-1",
		toolName: "take_screenshot",
		input: {},
		isError: false,
		content: [image(PNG)],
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
	const { session } = await visionSession({}, true);
	await session.prompt("keep this screenshot", { images: [image(PNG)] });
	expect(session.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toEqual([]);
});
