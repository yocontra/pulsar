import { driverFor } from "../harnesses/index.ts";
import type { SessionRef } from "../harnesses/types.ts";

/**
 * The native session file of an agent on this machine. A pi or OMP agent can
 * have only a process id, so its open transcript answers for it.
 */
export async function nativeSessionFile(
	agent: SessionRef,
): Promise<string | null> {
	const driver = driverFor(agent.harness);
	const saved = agent.sessionId
		? await driver?.readSession?.(agent.sessionId)
		: null;
	if (saved?.sessionFile) return saved.sessionFile;
	const source = await driver?.transcript?.locate(agent);
	return source?.kind === "file" && !source.guess ? source.path : null;
}
