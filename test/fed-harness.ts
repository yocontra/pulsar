import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Federation,
	type FederationIntervals,
} from "../src/federation/index.ts";
import type { ActTarget } from "../src/service/acting.ts";
import type { ActingOp } from "../src/service/authorize.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService, type ServiceOptions } from "../src/service/index.ts";
import { PoolMembers } from "../src/service/pool-members.ts";
import { Store } from "../src/store.ts";
import { type HttpOptions, HttpTransport } from "../src/transport/http.ts";
import type { DeliveredMessage, Registration } from "../src/types.ts";
import { FakeTailnet } from "./fake-tailnet.ts";
import { registration } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

export const FED_OWNER = "me@example.com";
export const FED_TAILNET_RP = "tail-fake.ts.net";
export const FED_USER = {
	kind: "human" as const,
	login: FED_OWNER,
	node: "phone",
};
export const FED_VERIFIED = { ...FED_USER, verified: true as const };

export const FAST_FED_INTERVALS: Partial<FederationIntervals> = {
	discoverMs: 150,
	heartbeatMs: 200,
	missed: 5,
	coalesceMs: 30,
	linkIdleMs: 60_000,
	outboxTickMs: 40,
	receiptTickMs: 40,
	requestTimeoutMs: 2000,
};

export interface FedNode {
	name: string;
	dir: string;
	store: Store;
	service: PulsarService;
	http: HttpTransport;
	fed: Federation;
	members: PoolMembers;
	files: Map<string, string>;
}

export interface FedNodeStartOptions {
	service?: (
		dir: string,
		files: Map<string, string>,
	) => Partial<ServiceOptions>;
	http?: Partial<HttpOptions>;
	intervals?: Partial<FederationIntervals>;
	port?: number;
	tsPort?: number;
	dir?: string;
	dbPath?: string;
	owner?: string;
	protocol?: [number, number];
	features?: string[];
	feedLog?: number;
	sharedOperator?: (node: {
		name: string;
		userId: string | null;
	}) => string | null;
	log?: (line: string) => void;
	skipServiceStart?: boolean;
	skipFedStart?: boolean;
	skipMembers?: boolean;
}

export type FedAgentEmit = (
	event: string,
	data: unknown,
	ctx: { caller: Caller; id: () => string },
) => void;

export interface FedAgentHandlers {
	onEmit?: FedAgentEmit;
	autoInterrupt?: boolean;
}

export function createFedHarness(prefix: string, owner = FED_OWNER) {
	const tailnet = new FakeTailnet();
	const nodes: FedNode[] = [];
	const phoneKeys = new Map<string, SoftAuthenticator>();
	const originOf = (name: string) => `https://${name}.${FED_TAILNET_RP}:7337`;
	const rpOf = (name: string) => ({
		rpId: FED_TAILNET_RP,
		origins: [originOf(name)],
	});
	const USER = { kind: "human" as const, login: owner, node: "phone" };
	const VERIFIED = { ...USER, verified: true as const };

	async function startNode(
		name: string,
		opts?: FedNodeStartOptions,
	): Promise<FedNode> {
		const dir =
			opts?.dir ?? mkdtempSync(join(tmpdir(), `pulsar-${prefix}-${name}-`));
		const store = new Store(opts?.dbPath ?? join(dir, "pulsar.db"));
		const files = new Map<string, string>();
		const service = new PulsarService({
			store,
			scan: false,
			machine: name,
			push: { keyFile: join(dir, "vapid.json") },
			approvals: { probe: () => null },
			...opts?.service?.(dir, files),
		});
		const http = new HttpTransport(service, {
			identity: tailnet.identity,
			owner: opts?.owner ?? owner,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
			hub: { coalesceMs: 30 },
			...opts?.http,
		});
		await http.listen();
		const members = new PoolMembers(null);
		const tsPort = opts?.tsPort ?? opts?.port;
		const fed = new Federation(service, {
			tailnet: tailnet.view(name),
			...(opts?.skipMembers ? {} : { members }),
			intervals: { ...FAST_FED_INTERVALS, ...opts?.intervals },
			...(opts?.owner ? { owner: opts.owner } : {}),
			...(opts?.protocol ? { protocol: opts.protocol } : {}),
			...(opts?.features ? { features: opts.features } : {}),
			...(opts?.feedLog ? { feedLog: opts.feedLog } : {}),
			...(tsPort ? { port: tsPort } : {}),
			...(opts?.sharedOperator ? { sharedOperator: opts.sharedOperator } : {}),
			...(opts?.log
				? { log: opts.log }
				: process.env.FEDLOG
					? { log: (l: string) => console.log(`[${name}]`, l) }
					: {}),
		});
		http.fed = fed;
		if (!tailnet.nodes.has(name)) tailnet.add(name);
		tailnet.serve(name, http.app, http.port, tsPort ?? 7337);
		if (!opts?.skipServiceStart) service.start();
		if (!opts?.skipFedStart) await fed.start();
		const node: FedNode = {
			name,
			dir,
			store,
			service,
			http,
			fed,
			members,
			files,
		};
		nodes.push(node);
		return node;
	}

	async function stopNode(n: FedNode, keep = false) {
		n.fed.stop();
		n.service.stop();
		await n.http.close();
		n.store.close();
		if (!keep) rmSync(n.dir, { recursive: true, force: true });
		const idx = nodes.indexOf(n);
		if (idx >= 0) nodes.splice(idx, 1);
	}

	async function stopAll() {
		for (const n of [...nodes]) await stopNode(n);
		phoneKeys.clear();
	}

	function allow(n: FedNode, peerName: string) {
		const t = tailnet.nodes.get(peerName)!;
		n.members.set({
			nodeId: t.nodeId,
			name: peerName,
			login: t.login,
			verdict: "allow",
			at: Date.now(),
		});
	}

	async function discoverAll() {
		for (const n of nodes) await n.fed.discover();
	}

	function agent(
		n: FedNode,
		regOrName: string | Partial<Registration>,
		handlers?: FedAgentEmit | FedAgentHandlers,
	) {
		const controller = new AbortController();
		const pushes: Array<{ message: DeliveredMessage; text: string }> = [];
		const onEmit = typeof handlers === "function" ? handlers : handlers?.onEmit;
		const autoInterrupt =
			typeof handlers === "function" ? true : (handlers?.autoInterrupt ?? true);
		let id = "";
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: controller.signal,
			emit: (event, data) => {
				if (event === "push")
					pushes.push(data as { message: DeliveredMessage; text: string });
				if (event === "interrupt" && autoInterrupt)
					setImmediate(() =>
						n.service.handle(caller, "interrupt_result", {
							requestId: (data as { requestId: string }).requestId,
							result: "interrupted",
						}),
					);
				onEmit?.(event, data, { caller, id: () => id });
			},
		};
		const reg = typeof regOrName === "string" ? { name: regOrName } : regOrName;
		const role = reg.role ?? "extension";
		n.service.attach(caller);
		n.service.setRole(caller, role);
		const a = n.service.registerAgent(
			caller,
			registration({
				project: "demo",
				cwd: `/work/${reg.project ?? "demo"}`,
				...reg,
				role,
			}),
		);
		id = a.id;
		return {
			agent: a,
			pushes,
			caller,
			call: (method: string, p: Record<string, unknown>) =>
				n.service.handle(caller, method, p),
			close: () => controller.abort(),
		};
	}

	function rawApi(
		to: string,
		path: string,
		init: RequestInit = {},
		from = "phone",
	) {
		return tailnet.request(from, to, `/api/v1${path}`, {
			...init,
			headers: {
				"X-Pulsar": "1",
				...(init.body ? { "Content-Type": "application/json" } : {}),
				...init.headers,
			},
		});
	}

	async function api<T = Record<string, unknown>>(
		to: string,
		path: string,
		init: RequestInit = {},
		from = "phone",
	) {
		const res = await rawApi(to, path, init, from);
		return { status: res.status, body: (await res.json()) as T };
	}

	async function enrollOn(
		n: FedNode,
		opts?: { label?: string; force?: boolean },
	): Promise<SoftAuthenticator> {
		if (!opts?.force) {
			const known = phoneKeys.get(n.name);
			if (known) return known;
		}
		const auth = new SoftAuthenticator({
			origin: originOf(n.name),
			rpId: FED_TAILNET_RP,
		});
		const pk = n.service.passkeys;
		const options = await pk.registrationOptions(owner, rpOf(n.name), {
			label: opts?.label ?? "iPhone",
		});
		await pk.verifyRegistration(owner, rpOf(n.name), auth.register(options));
		phoneKeys.set(n.name, auth);
		return auth;
	}

	async function relayedStop(via: FedNode, home: FedNode, address: string) {
		const auth = await enrollOn(home);
		const options = (await via.service.stopOptions(USER, address)) as {
			challenge: string;
		};
		const assertion = auth.assert(options, { origin: originOf(via.name) });
		return via.service.stopAgent(USER, address, assertion);
	}

	async function relayedAction(
		via: FedNode,
		home: FedNode,
		op: ActingOp,
		target: ActTarget,
		params: unknown,
	) {
		const auth = await enrollOn(home);
		const options = (await via.service.acting.options(
			USER,
			op,
			target,
			params,
		)) as { challenge: string };
		const assertion = auth.assert(options, { origin: originOf(via.name) });
		return via.service.acting.run(USER, op, target, params, assertion);
	}

	return {
		OWNER: owner,
		TAILNET_RP: FED_TAILNET_RP,
		USER,
		VERIFIED,
		tailnet,
		nodes,
		phoneKeys,
		originOf,
		rpOf,
		startNode,
		stopNode,
		stopAll,
		allow,
		discoverAll,
		agent,
		rawApi,
		api,
		enrollOn,
		relayedStop,
		relayedAction,
	};
}
