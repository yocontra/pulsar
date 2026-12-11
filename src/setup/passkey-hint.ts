import { withDaemonClient } from "./shared.ts";

export const NO_LOCAL_PASSKEY =
	"approvals need a passkey on this machine: `pulsar mesh on --prove` (until then prompts stay in the terminal)";

export async function localPasskeyCount(): Promise<number | null> {
	try {
		return await withDaemonClient(
			async (client) =>
				(await client.call<{ passkeys: unknown[] }>("passkeys.list")).passkeys
					.length,
		);
	} catch {
		return null;
	}
}
