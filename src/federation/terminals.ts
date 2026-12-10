import type { TerminalSessionInfo } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import type { RemoteTerminalPoll, RemoteTerminals } from "../service/pool.ts";
import type { Federation } from "./index.ts";

function ownerPrincipal(ownerLogin: string): Principal {
	return { kind: "human", login: ownerLogin, node: "local" };
}

/**
 * Federated PTY terminal relay: forwards terminal list, poll, input write,
 * resize, and close calls to the home machine running the session over `/fed/v1/frames`.
 */
export class RemoteTerminalsRelay implements RemoteTerminals {
	private readonly fed: Federation;

	constructor(fed: Federation) {
		this.fed = fed;
	}

	async list(ownerLogin: string): Promise<TerminalSessionInfo[]> {
		const machines = this.fed.machines().filter((m) => !m.reason);
		const results = await Promise.all(
			machines.map(async (m) => {
				try {
					const r = await this.fed.act(
						`${m.machineId}/`,
						{ op: "terminal.list" },
						ownerPrincipal(ownerLogin),
					);
					const items = Array.isArray(r.items)
						? (r.items as TerminalSessionInfo[])
						: [];
					return items.map((item) => ({
						...item,
						id: `${m.machineId}/${item.id}`,
					}));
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
		const r = await this.fed.act(
			`${machineId}/`,
			{ op: "terminal.poll", termId: localTermId, cursor },
			ownerPrincipal(ownerLogin),
		);
		const poll = r.poll as RemoteTerminalPoll | undefined;
		if (!poll || typeof poll !== "object" || !poll.terminal) {
			throw new RpcError(
				"unreachable",
				"Invalid remote terminal poll response.",
			);
		}
		return poll;
	}

	async write(
		machineId: string,
		localTermId: string,
		data: string,
		ownerLogin: string,
	): Promise<void> {
		await this.fed.act(
			`${machineId}/`,
			{ op: "terminal.write", termId: localTermId, data },
			ownerPrincipal(ownerLogin),
		);
	}

	async resize(
		machineId: string,
		localTermId: string,
		cols: number,
		rows: number,
		ownerLogin: string,
	): Promise<void> {
		await this.fed.act(
			`${machineId}/`,
			{ op: "terminal.resize", termId: localTermId, cols, rows },
			ownerPrincipal(ownerLogin),
		);
	}

	async close(
		machineId: string,
		localTermId: string,
		ownerLogin: string,
	): Promise<void> {
		await this.fed.act(
			`${machineId}/`,
			{ op: "terminal.close", termId: localTermId },
			ownerPrincipal(ownerLogin),
		);
	}
}
