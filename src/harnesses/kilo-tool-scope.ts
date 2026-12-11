import { acpToolProof } from "./acp-tool-scope.ts";

const SESSION = /^ses_[A-Za-z0-9]{8,100}$/;

export function kiloLineage(path: unknown): path is string[] {
	return (
		Array.isArray(path) &&
		path.length > 0 &&
		path.length <= 16 &&
		path.every((id) => typeof id === "string" && SESSION.test(id)) &&
		new Set(path).size === path.length
	);
}

export function kiloToolClaim(
	key: string,
	root: string,
	tool: string,
	input: unknown,
) {
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	const { _pulsarKilo: scope, ...args } = input as Record<string, unknown>;
	if (!scope || typeof scope !== "object") return;
	const { path, id, issued, proof } = scope as Record<string, unknown>;
	if (
		!kiloLineage(path) ||
		path[0] !== root ||
		typeof id !== "string" ||
		typeof issued !== "number" ||
		!Number.isSafeInteger(issued) ||
		issued > Date.now() ||
		Date.now() - issued >= 30_000 ||
		typeof proof !== "string" ||
		acpToolProof(key, id, tool, { args, issued, path }) !== proof
	)
		return;
	const callId = `${path.at(-1)}_${issued.toString(36)}_${id}`;
	const scopeProof = acpToolProof(key, callId, tool, {
		root: JSON.stringify(path),
	});
	if (scopeProof) return { callId, proof: scopeProof, path };
}
