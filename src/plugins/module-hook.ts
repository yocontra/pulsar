import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

let installed = false;

function sdkUrlMap(): Record<string, string> {
	const here = import.meta.url;
	const isTs = here.endsWith(".ts");
	const base = isTs ? "../" : "./";
	const ext = isTs ? ".ts" : ".js";
	const map: Record<string, string> = {
		"pulsar/plugin": new URL(`${base}plugin-sdk${ext}`, here).href,
		"pulsar/client": new URL(`${base}sdk${ext}`, here).href,
		"pulsar/web-plugin": new URL(`${base}web-plugin-sdk${ext}`, here).href,
		"pulsar/browser": new URL(`${base}browser-sdk${ext}`, here).href,
	};
	// If running from compiled dist/, ensure path stays valid.
	if (!isTs) {
		const dirUrl = pathToFileURL(fileURLToPath(new URL("./", here))).href;
		map["pulsar/plugin"] = `${dirUrl}plugin-sdk.js`;
		map["pulsar/client"] = `${dirUrl}sdk.js`;
		map["pulsar/web-plugin"] = `${dirUrl}web-plugin-sdk.js`;
		map["pulsar/browser"] = `${dirUrl}browser-sdk.js`;
	}
	return map;
}

/**
 * Registers an ESM resolve hook so external npm plugins (under `<stateDir>/plugins/`)
 * and linked local plugins can `import { definePlugin } from "pulsar/plugin"`
 * regardless of where Pulsar is installed.
 *
 * Works in Node >=22.15 (`registerHooks`), Node >=22.13 (`register`), and Bun.
 */
export function ensurePulsarPluginResolver(): void {
	if (installed) return;
	installed = true;
	const map = sdkUrlMap();

	// Bun runtime plugin: rewrite bare `pulsar/*` SDK specifiers on load
	// (Bun ignores `onResolve` for bare imports inside dynamically imported files).
	const bunGlobal = (
		globalThis as unknown as {
			Bun?: {
				file?: (path: string) => { text: () => Promise<string> };
				plugin?: (p: {
					name: string;
					setup: (build: {
						onLoad: (
							filter: { filter: RegExp },
							cb: (args: {
								path: string;
							}) => Promise<
								{ contents: string; loader: "ts" | "js" } | undefined
							>,
						) => void;
					}) => void;
				}) => void;
			};
		}
	).Bun;
	if (
		typeof bunGlobal?.plugin === "function" &&
		typeof bunGlobal.file === "function"
	) {
		const bunFile = bunGlobal.file.bind(bunGlobal);
		try {
			bunGlobal.plugin({
				name: "pulsar-plugin-sdk-resolver",
				setup(build) {
					build.onLoad({ filter: /\.(m?js|ts)$/ }, async (args) => {
						const text = await bunFile(args.path).text();
						const loader = args.path.endsWith(".ts") ? "ts" : "js";
						if (!text.includes("pulsar/")) {
							return { contents: text, loader };
						}
						const next = text.replaceAll(
							/(["'])(pulsar\/(?:plugin|client|browser|web-plugin))\1/g,
							(m, _q, spec: string) =>
								Object.hasOwn(map, spec) ? JSON.stringify(map[spec]) : m,
						);
						return { contents: next, loader };
					});
				},
			});
			return;
		} catch {
			// Fall through to Node module hooks.
		}
	}

	// Node >=22.15 synchronous in-process hooks.
	const registerHooks = (
		nodeModule as unknown as {
			registerHooks?: (hooks: {
				resolve: (
					specifier: string,
					context: unknown,
					nextResolve: (
						s: string,
						c: unknown,
					) => { url: string; shortCircuit?: boolean },
				) => { url: string; shortCircuit?: boolean };
			}) => void;
		}
	).registerHooks;

	if (typeof registerHooks === "function") {
		try {
			registerHooks({
				resolve(specifier, context, nextResolve) {
					const target = Object.hasOwn(map, specifier)
						? map[specifier]
						: undefined;
					if (target) return { url: target, shortCircuit: true };
					return nextResolve(specifier, context);
				},
			});
			return;
		} catch {
			// Fall through to async register() hook.
		}
	}

	// Node >=22.13 worker-thread loader hook.
	if (typeof nodeModule.register === "function") {
		const source = `
const MAP = ${JSON.stringify(map)};
export async function resolve(specifier, context, nextResolve) {
	if (Object.hasOwn(MAP, specifier)) {
		return { url: MAP[specifier], shortCircuit: true };
	}
	return nextResolve(specifier, context);
}
`;
		try {
			nodeModule.register(
				`data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`,
			);
		} catch {
			// Non-fatal; package symlink fallback still applies.
		}
	}
}
