import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * NodeNext TypeScript requires explicit `.js` specifiers on relative imports so
 * `tsc`'s output runs under Node ESM (`pi --extension ./dist/index.js`). Vitest
 * resolves the same specifier against the `.ts` source here.
 */
const PI_AI_HOST = resolve(import.meta.dirname, "tests/setup/pi-ai-host.ts");

const tsSpecifierPlugin = {
	name: "leanpi-ts-specifier",
	enforce: "pre" as const,
	resolveId(source: string, importer?: string) {
		// A bundled extension package gets pi-ai the way Pi hands it to extensions.
		if (source === "@earendil-works/pi-ai" && importer?.includes("node_modules") && !importer.includes("/node_modules/@earendil-works/")) return PI_AI_HOST;
		if (!importer || !source.startsWith(".") || !source.endsWith(".js")) return null;
		if (importer.includes("node_modules")) return null;
		const candidate = resolve(dirname(importer), `${source.slice(0, -3)}.ts`);
		return existsSync(candidate) ? candidate : null;
	},
};

export default defineConfig({
	plugins: [tsSpecifierPlugin],
	test: {
		include: ["tests/**/*.spec.ts", "tests/**/*.test.ts"],
		// `$HOME`/`$XDG_CONFIG_HOME` point at an empty directory: config discovery
		// falls back to the machine-wide file, so without this the suite reads the
		// developer's own `~/.config/leanpi/leanpi.config.yaml`.
		setupFiles: ["tests/setup/machine-isolation.ts"],
		// One `$TMPDIR` per run, removed at teardown: specs never clean their own.
		globalSetup: ["tests/setup/run-tmpdir.ts"],
		// Integration specs boot real Pi sessions and real stub HTTP servers.
		testTimeout: 30_000,
		hookTimeout: 30_000,
		pool: "forks",
	},
});
