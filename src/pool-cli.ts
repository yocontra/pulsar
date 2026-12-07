import type { DaemonClient } from "./client.ts";
import { callConfirmed } from "./presence/cli.ts";
import type { PoolMemberRow } from "./store.ts";
import { errStyle, style } from "./style.ts";

const USAGE =
	"usage: pulsar mesh list | pulsar mesh allow|deny|forget <node> | pulsar mesh owner <login>";

/**
 * `pulsar mesh list|allow|deny|forget|owner …`: shows or changes who may be in the pool. Anyone may run a
 * change, agents too; the daemon asks the person to confirm it (Touch ID on
 * this Mac, or a passkey in the app) and applies it only then.
 */
export async function poolCommand(
	client: DaemonClient,
	args: string[],
): Promise<number> {
	const [verb = "list", target] = args;
	if (verb === "list") {
		const r = await client.call<{
			owner: string | null;
			entries: PoolMemberRow[];
			peers: { machineId: string; name: string; node: string | null }[];
		}>("pool.list", {});
		const allow = r.entries.filter((e) => e.verdict === "allow");
		const deny = r.entries.filter((e) => e.verdict === "deny");
		const line = (e: PoolMemberRow) =>
			`${style.bold(e.name)} ${style.dim(`(node ${e.nodeId})`)}`;
		// Empty lists are left out: nodes of your own Tailscale user join on their own.
		const rows: string[][] = [
			[
				style.key("machines"),
				r.peers
					.map(
						(p) =>
							`${style.bold(p.name)} ${style.dim(`(${p.machineId.slice(0, 8)})`)}`,
					)
					.join(", ") || style.dim("none linked yet"),
			],
		];
		if (allow.length)
			rows.push([style.key("allowed"), allow.map(line).join(", ")]);
		if (deny.length)
			rows.push([style.key("denied"), deny.map(line).join(", ")]);
		if (r.owner) rows.push([style.key("owner"), style.bold(r.owner)]);
		console.log(style.columns(rows).join("\n"));
		return 0;
	}
	if (!["allow", "deny", "forget", "owner"].includes(verb) || !target) {
		process.stderr.write(`${errStyle.dim(USAGE)}\n`);
		return 2;
	}
	const r = await callConfirmed<{ change: string; method: string }>(
		client,
		"pool.change",
		{ verb, target },
	);
	console.log(
		`${style.ok("Done:")} ${r.change} ${style.dim(`(confirmed with ${r.method}).`)}`,
	);
	return 0;
}
