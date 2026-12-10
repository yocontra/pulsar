import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Federation,
	type FederationIntervals,
} from "../src/federation/index.ts";
import { PoolMembers } from "../src/federation/members.ts";
import { PulsarService, type ServiceOptions } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { type HttpOptions, HttpTransport } from "../src/transport/http.ts";
import { FakeTailnet } from "./fake-tailnet.ts";

export const FED_OWNER = "me@example.com";
export const FED_TAILNET_RP = "tail-fake.ts.net";

export interface FedNode {
	name: string;
	dir: string;
	store: Store;
	service: PulsarService;
	http: HttpTransport;
	fed: Federation;
}

export interface FedNodeStartOptions {
	service?: (dir: string) => Partial<ServiceOptions>;
	http?: Partial<HttpOptions>;
	intervals?: Partial<FederationIntervals>;
	port?: number;
}

export function createFedHarness(prefix: string, owner = FED_OWNER) {
	const tailnet = new FakeTailnet();
	const nodes: FedNode[] = [];
	const originOf = (name: string) => `https://${name}.${FED_TAILNET_RP}:7337`;
	const rpOf = (name: string) => ({
		rpId: FED_TAILNET_RP,
		origins: [originOf(name)],
	});

	async function startNode(
		name: string,
		opts?: FedNodeStartOptions,
	): Promise<FedNode> {
		const dir = mkdtempSync(join(tmpdir(), `pulsar-${prefix}-${name}-`));
		const store = new Store(join(dir, "pulsar.db"));
		const service = new PulsarService({
			store,
			scan: false,
			machine: name,
			push: { keyFile: join(dir, "vapid.json") },
			approvals: { probe: () => null },
			...opts?.service?.(dir),
		});
		const http = new HttpTransport(service, {
			identity: tailnet.identity,
			owner,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
			hub: { coalesceMs: 30 },
			...opts?.http,
		});
		await http.listen();
		const fed = new Federation(service, {
			tailnet: tailnet.view(name),
			members: new PoolMembers(null),
			intervals: {
				discoverMs: 150,
				heartbeatMs: 200,
				missed: 5,
				coalesceMs: 30,
				linkIdleMs: 60_000,
				outboxTickMs: 40,
				receiptTickMs: 40,
				requestTimeoutMs: 2000,
				...opts?.intervals,
			},
		});
		http.fed = fed;
		tailnet.add(name);
		tailnet.serve(name, http.app, http.port, opts?.port ?? 7337);
		service.start();
		await fed.start();
		const node = { name, dir, store, service, http, fed };
		nodes.push(node);
		return node;
	}

	async function stopAll() {
		for (const n of nodes) {
			n.fed.stop();
			n.service.stop();
			await n.http.close();
			n.store.close();
			rmSync(n.dir, { recursive: true, force: true });
		}
		nodes.length = 0;
	}

	return {
		OWNER: owner,
		TAILNET_RP: FED_TAILNET_RP,
		tailnet,
		nodes,
		originOf,
		rpOf,
		startNode,
		stopAll,
	};
}
