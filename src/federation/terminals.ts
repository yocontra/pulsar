import type { TerminalSessionInfo } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { RemoteTerminalPoll, RemoteTerminals } from "../service/pool.ts";
import type { Federation } from "./index.ts";
import { peerAct } from "./shared.ts";

export class RemoteTerminalsRelay implements RemoteTerminals {
	private readonly fed: Federation;

	constructor(fed: Federation) {
		this.fed = fed;
	}

	private call<T = Record<string, unknown>>(
		machineId: string,
		action: Parameters<typeof peerAct>[2],
		ownerLogin: string,
	) {
		return peerAct<T>(this.fed, machineId, action, {
			kind: "human",
			login: ownerLogin,
			node: "local",
		});
	}

	async list(ownerLogin: string): Promise<TerminalSessionInfo[]> {
		const machines = this.fed.machines().filter((m) => !m.reason);
		const results = await Promise.all(
			machines.map(async (m) => {
				try {
					const r = await this.call<{ items?: unknown }>(
						m.machineId,
						{ op: "terminal.list" },
						ownerLogin,
					);
					return Array.isArray(r.items)
						? (r.items as TerminalSessionInfo[]).map((item) => ({
								...item,
								id: `${m.machineId}/${item.id}`,
							}))
						: [];
				} catch {
					return [];
				}
			}),
		);
		return results.flat();
	}

	async poll(
		machineId: string,
		localTermId: string,
		cursor: number,
		ownerLogin: string,
	): Promise<RemoteTerminalPoll> {
		const { poll } = await this.call<{ poll?: RemoteTerminalPoll }>(
			machineId,
			{ op: "terminal.poll", termId: localTermId, cursor },
			ownerLogin,
		);
		if (!poll || typeof poll !== "object" || !poll.terminal)
			throw new RpcError(
				"unreachable",
				"Invalid remote terminal poll response.",
			);
		return poll;
	}

	async write(
		machineId: string,
		localTermId: string,
		data: string,
		ownerLogin: string,
	): Promise<void> {
		await this.call(
			machineId,
			{ op: "terminal.write", termId: localTermId, data },
			ownerLogin,
		);
	}

	async resize(
		machineId: string,
		localTermId: string,
		cols: number,
		rows: number,
		ownerLogin: string,
	): Promise<void> {
		await this.call(
			machineId,
			{ op: "terminal.resize", termId: localTermId, cols, rows },
			ownerLogin,
		);
	}

	async close(
		machineId: string,
		localTermId: string,
		ownerLogin: string,
	): Promise<void> {
		await this.call(
			machineId,
			{ op: "terminal.close", termId: localTermId },
			ownerLogin,
		);
	}
}
