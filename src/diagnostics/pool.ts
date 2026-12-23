import type {
	DiagnosticsReport,
	LocalDiagnostics,
	MachineDiagnostics,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Principal } from "../types.ts";
import { VERSION } from "../version.ts";
import { versionSkew } from "../version-skew.ts";
import type { LocalDiagnosticsRunner } from "./local.ts";

export interface RemoteDiagnosticsPeer {
	machineId: string;
	name: string;
	helloVersion: string | null;
	away: string | null;
}

export interface RemoteDiagnosticsRow extends RemoteDiagnosticsPeer {
	report: LocalDiagnostics | null;
	error: string | null;
}

export interface PoolDiagnostics {
	peers(): RemoteDiagnosticsPeer[];
	one(
		machineId: string,
		fresh: boolean,
		as?: Principal,
	): Promise<RemoteDiagnosticsRow | null>;
}

type Self = { id: string; name: string };

function known(self: Self, pool: PoolDiagnostics | null) {
	return [
		{ name: self.name, version: VERSION as string | null },
		...(pool?.peers() ?? []).map((p) => ({
			name: p.name,
			version: p.helloVersion,
		})),
	];
}

export function diagnosticsList(
	self: Self,
	pool: PoolDiagnostics | null,
): DiagnosticsReport {
	const { newest, upgrade } = versionSkew(known(self, pool));
	const peers = pool?.peers() ?? [];
	return {
		newest,
		machines: [
			{
				machineId: self.id,
				name: self.name,
				self: true,
				version: VERSION,
				report: null,
				error: null,
				upgrade: upgrade.get(self.name) ?? null,
				pending: true,
			},
			...peers.map((p) => ({
				machineId: p.machineId,
				name: p.name,
				self: false,
				version: p.helloVersion,
				report: null,
				error: p.away,
				upgrade: upgrade.get(p.name) ?? null,
				pending: p.away === null,
			})),
		],
	};
}

export async function machineDiagnostics(
	self: Self,
	local: LocalDiagnosticsRunner,
	pool: PoolDiagnostics | null,
	machineId: string,
	as: Principal,
	fresh: boolean,
): Promise<MachineDiagnostics> {
	let row: Omit<MachineDiagnostics, "upgrade" | "pending">;
	if (machineId === self.id || machineId === self.name) {
		const r = await local.read(fresh).then(
			(report) => ({ report, error: null }),
			(e: Error) => ({ report: null, error: e.message.slice(0, 300) }),
		);
		row = {
			machineId: self.id,
			name: self.name,
			self: true,
			version: VERSION,
			...r,
		};
	} else {
		const p = await pool?.one(machineId, fresh, as);
		if (!p) fail("not_found", "no such machine in the pool");
		row = {
			machineId: p.machineId,
			name: p.name,
			self: false,
			version: p.report?.version ?? p.helloVersion,
			report: p.report,
			error: p.error,
		};
	}
	const versions = known(self, pool).map((k) =>
		k.name === row.name ? { name: k.name, version: row.version } : k,
	);
	return {
		...row,
		upgrade: versionSkew(versions).upgrade.get(row.name) ?? null,
		pending: false,
	};
}
