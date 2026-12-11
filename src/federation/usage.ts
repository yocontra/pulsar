import type { UsagePeriod } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import {
	cleanAgentUsage,
	cleanLocalUsage,
	type LocalAgentUsage,
	type PoolUsage,
} from "../usage/index.ts";
import type { Federation } from "./index.ts";
import { parseAddress, peerAct } from "./shared.ts";

const USAGE_TIMEOUT_MS = 5000;

export class RemoteUsage implements PoolUsage {
	private readonly fed: Federation;

	constructor(fed: Federation) {
		this.fed = fed;
	}

	usage(period: UsagePeriod, tzMinutes: number, as?: Principal) {
		return Promise.all(
			this.fed.machines().map(async (m) => {
				const base = { machineId: m.machineId, name: m.name };
				if (m.link !== "tailnet")
					return {
						...base,
						usage: null,
						error: m.reason ?? `${m.name} is offline`,
					};
				try {
					const r = await peerAct(
						this.fed,
						m.machineId,
						{ op: "usage.rows", period, tz: tzMinutes },
						as,
						USAGE_TIMEOUT_MS,
					);
					const usage = cleanLocalUsage(r.usage);
					if (!usage) throw new Error("sent no usage");
					return { ...base, usage, error: null };
				} catch (e) {
					const msg = (e as Error).message;
					return {
						...base,
						usage: null,
						error:
							e instanceof RpcError && e.code === "unsupported"
								? `upgrade pulsar on ${m.name}`
								: msg,
					};
				}
			}),
		);
	}

	async agentUsage(address: string, as?: Principal): Promise<LocalAgentUsage> {
		const { localId } = parseAddress(address);
		const r = await this.fed.act(
			address,
			{ op: "usage.agent", agent: localId },
			as,
			USAGE_TIMEOUT_MS,
		);
		return cleanAgentUsage(r.usage);
	}
}
