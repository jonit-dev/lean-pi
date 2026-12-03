/**
 * The extension entry the `leanpi` launcher attaches.
 *
 * Pi names a loaded extension after its file, so attaching `dist/index.js`
 * puts `[Extensions] dist` on the user's first screen. This file exists so the
 * name reads `leanpi`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import attach from "./index.js";

export default async function leanpi(pi: ExtensionAPI): Promise<void> {
	await attach(pi).mcpReady();
}
