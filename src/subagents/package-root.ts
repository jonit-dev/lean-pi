/**
 * Where a resolved pi-subagents resource lives.
 *
 * Pi resolves the package entry, not the package root: 0.88 moved it to `bundle/index.js`, so a
 * caller that assumes the entry sits one level under the root (or that `dirname(entry)` is the root)
 * breaks. The manifest is the nearest one above the path.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The package root a resolved resource belongs to, ascending to the nearest manifest for a plain local file. */
export function packageRootForPath(resourcePath: string, metadata: { origin?: string; baseDir?: string }): string | undefined {
	if (metadata.origin === "package" && metadata.baseDir) return metadata.baseDir;
	let dir = dirname(resourcePath);
	for (;;) {
		if (existsSync(join(dir, "package.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}
