import { basename } from "node:path";

export const lazyCrypto = () =>
	process.getBuiltinModule("node:crypto") as typeof import("node:crypto");

export function pulsarRuntime(
	execPath = process.execPath,
	entry = process.argv[1],
) {
	if (entry && /[\\/]\$bunfs[\\/]/.test(entry)) return "node";
	if (process.versions.bun && !/^bun(?:\.exe)?$/i.test(basename(execPath)))
		return "node";
	return execPath;
}

export function daemonRuntimeFlags(runtime = process.execPath): string[] {
	const bun =
		runtime === process.execPath
			? !!process.versions.bun
			: (runtime.split(/[\\/]/).pop() ?? "").startsWith("bun");
	return bun ? [] : ["--max-semi-space-size=2"];
}
