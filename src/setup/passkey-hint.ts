import { withDaemonClient } from "./shared.ts";

/** What doctor and setup say when this machine's prompts can't be approved from the app yet. */
export const NO_LOCAL_PASSKEY =
	"approvals need a passkey on this machine: `pulsar mesh on --prove` (until then prompts stay in the terminal)";

/**
 * How many passkeys this machine's daemon has, or null when that can't be
 * told (no daemon running, or asked from inside an agent, which may not list
 * passkeys). Only this machine's own passkeys approve its prompts.
 */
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
