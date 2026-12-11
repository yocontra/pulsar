import { readFile } from "node:fs/promises";
import { devNull } from "node:os";
import { pidAlive } from "../processes.ts";
import type { Registration } from "../types.ts";

export const ACP_IDENTITY_ENV = "PULSAR_ACP_IDENTITY";
export const ACP_LAUNCH_AUTH_ENV = "PULSAR_ACP_LAUNCH_AUTH";
export const ACP_UNSCOPED_SHELL = devNull;

export async function acpRegistration(
	role: Registration["role"],
): Promise<Registration | null> {
	const path = process.env[ACP_IDENTITY_ENV];
	if (!path) return null;
	if (path === ACP_UNSCOPED_SHELL)
		throw new Error(
			"The provider did not identify the conversation for this shell command.",
		);
	const registration = JSON.parse(await readFile(path, "utf8")) as Registration;
	if (
		registration.meta?.acp !== "1" ||
		!registration.pid ||
		!registration.sessionId ||
		!pidAlive(registration.pid)
	)
		throw new Error("The managed ACP session is unavailable");
	if (
		(registration.harness === "kilo" || registration.harness === "qwen") &&
		(registration.meta?.acpToolScope !== "1" || role !== "mcp")
	)
		throw new Error(
			`${registration.harness === "kilo" ? "Kilo" : "Qwen Code"} did not identify the invoking conversation.`,
		);
	if (registration.harness === "kimi")
		throw new Error("Kimi Code did not identify the invoking conversation.");
	const { name: _name, model: _model, ...identity } = registration;
	return {
		...identity,
		role,
		meta: {
			acp: "1",
			...(registration.meta?.acpToolScope === "1" && { acpToolScope: "1" }),
		},
	};
}
