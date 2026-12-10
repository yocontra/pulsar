import type { ChangesMode, ChangesSummary, FileDiff } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import type { RemoteChanges } from "../service/pool.ts";
import { isLocalSubagentId } from "../service/pool.ts";
import type { Federation } from "./index.ts";
import { parseAddress, RemoteSseWatch } from "./shared.ts";

function unsupported(address: string, mode: ChangesMode): ChangesSummary {
	return {
		agent: address,
		mode,
		available: false,
		reason: "unsupported",
		repo: null,
		root: null,
		branch: null,
		head: null,
		upstream: null,
		base: null,
		files: [],
		total: 0,
		truncated: false,
		added: 0,
		removed: 0,
		stamp: "unsupported",
	};
}

export class RemoteChangesReader implements RemoteChanges {
	private readonly fed: Federation;
	private readonly watches = new RemoteSseWatch<ChangesSummary>();

	constructor(fed: Federation) {
		this.fed = fed;
	}

	async summary(
		address: string,
		mode: ChangesMode,
		as?: Principal,
		cursor?: string,
	): Promise<ChangesSummary> {
		const { localId } = parseAddress(address);
		const r = await this.fed
			.act(address, { op: "changes.summary", agent: localId, mode, cursor }, as)
			.catch((e) => {
				if (e instanceof RpcError && e.code === "unsupported") return null;
				throw e;
			});
		if (!r) return unsupported(address, mode);
		const s = r.summary as ChangesSummary | undefined;
		if (!s || !Array.isArray(s.files))
			throw new RpcError("unreachable", "the home node sent no summary");
		if (cursor && s.cursor !== cursor)
			throw new RpcError(
				"bad_cursor",
				"The home did not return that history window",
			);
		return isLocalSubagentId(localId) && s.recordedChild !== localId
			? unsupported(address, mode)
			: { ...s, agent: address };
	}

	async file(
		address: string,
		mode: ChangesMode,
		path: string,
		as?: Principal,
		cursor?: string,
	): Promise<FileDiff> {
		const { localId } = parseAddress(address);
		const r = await this.fed.act(
			address,
			{ op: "changes.file", agent: localId, mode, path, cursor },
			as,
		);
		const d = r.diff as FileDiff | undefined;
		if (cursor && d?.cursor !== cursor)
			throw new RpcError(
				"bad_cursor",
				"The home did not return that history window",
			);
		if (!d || typeof d.path !== "string")
			throw new RpcError("unreachable", "the home node sent no diff");
		if (
			isLocalSubagentId(localId) &&
			(d.recordedChild !== localId || d.path !== path)
		)
			throw new RpcError(
				"unsupported",
				"The home did not return the selected child edit",
			);
		return d;
	}

	watch(
		address: string,
		mode: ChangesMode,
		fn: (s: ChangesSummary) => void,
	): () => void {
		const { localId } = parseAddress(address);
		return this.watches.watch(
			`${address}\u0000${mode}`,
			() => ({
				fed: this.fed,
				path: "/fed/v1/changes",
				query: { agentAddress: address, mode },
				retryMs: 2000,
				replayLast: true,
				onEvent: (event, data, emit) => {
					if (event !== "changes") return;
					try {
						const s = JSON.parse(data) as ChangesSummary;
						if (!Array.isArray(s.files)) return;
						emit(
							isLocalSubagentId(localId) && s.recordedChild !== localId
								? unsupported(address, mode)
								: { ...s, agent: address },
						);
					} catch {}
				},
				onHttpError: async (res, emit) => {
					const code = await res
						.json()
						.then((b) => (b as { error?: { code?: string } }).error?.code)
						.catch(() => null);
					if (code === "unsupported") {
						emit(unsupported(address, mode));
						return true;
					}
				},
			}),
			fn,
		);
	}

	close() {
		this.watches.close();
	}
}
