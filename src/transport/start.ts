import { join } from "node:path";
import { Federation } from "../federation/index.ts";
import { daemonLog } from "../log.ts";
import {
	type RemoteConfig,
	readSettingsAsync,
	tlsSetting,
} from "../net/config.ts";
import { readControlPlane } from "../net/control.ts";
import {
	BRING_CERT_HINT,
	ENABLE_HTTPS_HINT,
	ensureTailscaleCert,
	fetchCert,
	localApiRunner,
	runTailscale,
	StaticIdentity,
	TailscaleIdentity,
	tailscaleSelfOrWhy,
} from "../net/identity.ts";
import {
	magicDnsSuffix,
	type Tailnet,
	TailscaleTailnet,
	tailnetRpId,
} from "../net/tailnet.ts";
import { inspectCert, trustCa, watchTlsFiles } from "../net/tls.ts";
import { stateDir } from "../paths.ts";
import type { PulsarService } from "../service/index.ts";
import { HttpTransport } from "./http.ts";

const RENEW_MS = 24 * 3600_000;

export class TailscaleNotReady extends Error {}

export interface RemoteApp {
	transport: HttpTransport;
	hosts: string[];
	close: () => Promise<void>;
}

export interface RemoteOptions {
	onAddressesChanged?: (ips: string[]) => void;
	plugins?: import("../plugins/http-registry.ts").PluginHttpRegistry;
}

export async function startRemote(
	service: PulsarService,
	cfg: Exclude<RemoteConfig, { mode: "off" }>,
	opts: RemoteOptions = {},
): Promise<RemoteApp> {
	if (cfg.mode === "dev") {
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(cfg.login, "localhost"),
			owner: cfg.login,
			hosts: ["127.0.0.1"],
			port: cfg.port,
			...(opts.plugins ? { plugins: opts.plugins } : {}),
		});
		await transport.listen();
		daemonLog(`app (dev, ${cfg.login}) at ${transport.url}`);
		return {
			transport,
			hosts: ["127.0.0.1"],
			close: () => transport.close(),
		};
	}
	const tsRun = localApiRunner();
	const { self, why } = await tailscaleSelfOrWhy((args) =>
		runTailscale(args, 15_000),
	);
	if (!self)
		throw new TailscaleNotReady(
			`Tailscale is not running or not logged in (${why})`,
		);
	const userOwner =
		self.ownerLogin && self.ownerLogin !== "tagged-devices"
			? self.ownerLogin
			: null;
	const owner = userOwner ?? service.poolMembers.owner ?? null;
	if (!owner)
		throw new Error(
			"this node has no Tailscale user (a tagged node): name the pool owner with `pulsar mesh owner <login>`",
		);
	if (self.ips.length === 0)
		throw new Error("this node has no Tailscale address");
	const settings = await readSettingsAsync();
	const own = tlsSetting(settings);
	let tls: { cert: string; key: string };
	if (own) {
		if (own.ca && !trustCa(own.ca))
			daemonLog(
				`this Node cannot add a CA at runtime: set NODE_EXTRA_CA_CERTS=${own.ca} for the service`,
			);
		const report = inspectCert(own, self.dnsName);
		if (!report.ok)
			throw new Error(`certificate ${own.cert}: ${report.problems.join("; ")}`);
		if (report.untrusted) daemonLog(`certificate: ${report.untrusted}`);
		tls = { cert: own.cert, key: own.key };
	} else {
		if (!self.certDomains.includes(self.dnsName)) {
			const control = await readControlPlane(
				runTailscale,
				magicDnsSuffix(self.dnsName),
			);
			throw new Error(
				control.kind === "custom" ? BRING_CERT_HINT : ENABLE_HTTPS_HINT,
			);
		}
		tls = await ensureTailscaleCert(self.dnsName, {
			log: (line) => daemonLog(line),
		});
	}
	const rpId = tailnetRpId(self.dnsName, settings.rpId);
	const ownerId = userOwner === owner ? self.ownerId : null;
	const transport = new HttpTransport(service, {
		identity: new TailscaleIdentity({
			domain: magicDnsSuffix(self.dnsName),
			run: tsRun,
			file: join(stateDir(), "identity-cache.json"),
		}),
		owner,
		...(ownerId ? { ownerId } : {}),
		hosts: self.ips,
		port: cfg.port,
		tls,
		publicName: self.dnsName,
		rpId,
		...(opts.plugins ? { plugins: opts.plugins } : {}),
	});
	transport.onWarn = (line) => daemonLog(`app: ${line}`);
	await transport.listen();
	daemonLog(`app at ${transport.url} for ${owner}`);
	const tailnet = watchAddresses(
		new TailscaleTailnet(transport.port, tsRun),
		self.ips,
		(ips) => opts.onAddressesChanged?.(ips),
	);
	const domain = magicDnsSuffix(self.dnsName);
	const fed = new Federation(service, {
		sharedOperator: (node) =>
			domain &&
			node.tags.length === 0 &&
			node.login &&
			node.userId &&
			magicDnsSuffix(node.dnsName) === domain
				? JSON.stringify(["tailscale", domain.toLowerCase(), node.userId])
				: null,
		tailnet,
		owner,
		...(ownerId ? { ownerId } : {}),
		port: transport.port,
		rpId,
		log: (line) => daemonLog(`pool: ${line}`),
	});
	transport.fed = fed;
	void fed
		.start()
		.catch((e) => daemonLog(`pool not started: ${(e as Error).message}`));
	let stopRenew: () => void;
	if (own) {
		stopRenew = watchTlsFiles(own, () => {
			const report = inspectCert(own, self.dnsName);
			if (!report.ok) {
				daemonLog(`new certificate not loaded: ${report.problems.join("; ")}`);
				return;
			}
			transport
				.reloadTls()
				.then(() =>
					daemonLog(`certificate reloaded (${report.days} days left)`),
				)
				.catch((e) =>
					daemonLog(`certificate reload failed: ${(e as Error).message}`),
				);
		});
	} else {
		const renew = setInterval(() => {
			fetchCert(self.dnsName)
				.then(() => transport.reloadTls())
				.catch((e) =>
					daemonLog(`certificate renewal failed: ${(e as Error).message}`),
				);
		}, RENEW_MS);
		renew.unref();
		stopRenew = () => clearInterval(renew);
	}
	return {
		transport,
		hosts: self.ips,
		close: async () => {
			stopRenew();
			fed.stop();
			await transport.close();
		},
	};
}

export function watchAddresses<T extends Tailnet>(
	tailnet: T,
	served: string[],
	onChange: (ips: string[]) => void,
): T {
	let wasDown = false;
	const status = tailnet.status.bind(tailnet);
	tailnet.status = async () => {
		const st = await status();
		const ips = st?.self.ips;
		if (!st || !ips?.length) {
			wasDown = true;
			return st;
		}
		if (wasDown || !sameAddresses(ips, served)) {
			wasDown = false;
			onChange(ips);
		}
		return st;
	};
	return tailnet;
}

export function sameAddresses(a: string[], b: string[]): boolean {
	const set = new Set(a);
	return set.size === new Set(b).size && b.every((x) => set.has(x));
}
