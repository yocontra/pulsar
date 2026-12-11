import type { AgentModes, CommandCatalog } from "../http/wire.ts";
import type { Principal } from "../service/caller.ts";
import type { RemoteControls } from "../service/controls.ts";
import type { Federation } from "./index.ts";
import { actOrNull, parseAddress } from "./shared.ts";

export class RemoteControlsRelay implements RemoteControls {
	private readonly fed: Federation;

	constructor(fed: Federation) {
		this.fed = fed;
	}

	async modes(address: string, as?: Principal): Promise<AgentModes> {
		const r = await this.read(address, "modes", as);
		const m = (r?.modes ?? null) as AgentModes | null;
		if (!m || !Array.isArray(m.modes))
			return {
				agentId: address,
				modes: [],
				current: null,
				live: false,
				canSwitch: false,
				reason: "Its machine runs an older Pulsar without modes.",
			};
		return { ...m, agentId: address };
	}

	async commands(address: string, as?: Principal): Promise<CommandCatalog> {
		const r = await this.read(address, "commands", as);
		const c = (r?.commands ?? null) as CommandCatalog | null;
		if (!c || !Array.isArray(c.commands))
			return {
				agentId: address,
				harness: "",
				commands: [],
				runnable: false,
				reason: "Its machine runs an older Pulsar without slash commands.",
			};
		return { ...c, agentId: address };
	}

	private read(address: string, what: "modes" | "commands", as?: Principal) {
		const { localId } = parseAddress(address);
		return actOrNull(
			this.fed,
			address,
			{ op: "controls.read", agent: localId, what },
			as,
		);
	}
}
