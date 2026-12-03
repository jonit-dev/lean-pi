import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { resizeImage, type AgentBeforeSettleEvent, type ContextEditEntryDraft } from "@earendil-works/pi-coding-agent";
import type { ContextConfig } from "../core/types.js";
import type { ArtifactStore } from "./artifacts.js";

/** Pi's resize limit and the live watermark both measure encoded base64 bytes. */
export async function compressToolImages(
	content: (TextContent | ImageContent)[],
	artifacts: ArtifactStore,
	config: ContextConfig,
	sourceRef: string,
): Promise<(TextContent | ImageContent)[] | undefined> {
	if (!content.some((part) => part.type === "image" && part.data.length > config.image_max_bytes)) return undefined;
	const result: (TextContent | ImageContent)[] = [];
	for (const part of content) {
		if (part.type !== "image" || part.data.length <= config.image_max_bytes) {
			result.push(part);
			continue;
		}
		const bytes = Buffer.from(part.data, "base64");
		const ref = artifacts.store(bytes, "image", sourceRef);
		const resized = await resizeImage(bytes, part.mimeType, {
			maxWidth: config.image_max_width,
			maxHeight: config.image_max_height,
			maxBytes: config.image_max_bytes,
			jpegQuality: 80,
		}).catch(() => null);
		if (resized?.wasResized && resized.data.length <= config.image_max_bytes) {
			result.push({ type: "image", data: resized.data, mimeType: resized.mimeType }, { type: "text", text: `[original image: ${ref}]` });
		} else {
			result.push({ type: "text", text: `[image exceeded the inline budget. Original: ${ref}]` });
		}
	}
	return result;
}

/** Edit the projected history only on a watermark breach to preserve the prompt prefix between batches. */
export function pruneImageHighWater(event: AgentBeforeSettleEvent, config: ContextConfig): ContextEditEntryDraft[] {
	let count = 0;
	let bytes = 0;
	const entries = event.context.contextEntries.flatMap((entry) => {
		const [message] = entry.messages;
		if (entry.messages.length !== 1 || (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom")) return [];
		if (!Array.isArray(message.content)) return [];
		let images = 0;
		for (const part of message.content) {
			if (part.type !== "image") continue;
			images++;
			bytes += part.data.length;
		}
		count += images;
		return images ? [{ targetId: entry.sourceEntry.id, content: message.content }] : [];
	});
	if (count <= config.image_max_live && bytes <= config.image_total_max_bytes) return [];

	const edits: ContextEditEntryDraft[] = [];
	let remaining = count - config.image_keep_recent;
	for (const { targetId, content } of entries) {
		if (remaining <= 0) break;
		// Text, including admission's original artifact references, stays with the message.
		const replacement = content.map((part) => {
			if (part.type !== "image" || remaining <= 0) return part;
			remaining--;
			return { type: "text" as const, text: "[older image removed from live context]" };
		});
		edits.push({ type: "context_edit", targetId, replacement: { content: replacement } });
	}
	return edits;
}
