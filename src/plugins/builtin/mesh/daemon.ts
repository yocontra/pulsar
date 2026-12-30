import { join } from "node:path";
import { Federation } from "../../../federation/index.ts";
import { envPort, readSettingsAsync, tlsSetting } from "../../../net/config.ts";
import { readControlPlane } from "../../../net/control.ts";
import {
	BRING_CERT_HINT,
	ENABLE_HTTPS_HINT,
	ensureTailscaleCert,
	fetchCert,
	localApiRunner,
	runTailscale,
	TailscaleIdentity,
	tailscaleSelfOrWhy,
} from "../../../net/identity.ts";
import {
	magicDnsSuffix,
	TailscaleTailnet,
	tailnetRpId,
} from "../../../net/tailnet.ts";
import { inspectCert, trustCa, watchTlsFiles } from "../../../net/tls.ts";
import { stateDir } from "../../../paths.ts";
import {
	definePlugin,
	HTTP_ROUTE,
	HTTP_TRANSPORT,
	MESH_EXTENSION,
	MESH_SERVICE,
	type MeshExtensionContribution,
	type PluginId,
	POOL,
	type PoolMachineInfo,
	RPC,
} from "../../../plugin-sdk.ts";
import type { Caller } from "../../../service/caller.ts";
import type { PoolVerb } from "../../../service/pool-admin.ts";
import { TailscaleNotReady, watchAddresses } from "../../../transport/start.ts";
import { INTERNAL_SERVICE } from "../../internal.ts";

const RENEW_MS = 24 * 3600_000;

export const meshPlugin = definePlugin<{ active?: boolean; port?: number }>({
	id: "mesh",
	name: "Pulsar Agent Mesh",
	description:
		"Links machines over Tailscale HTTPS with peer federation and remote approvals.",

	daemon(ctx) {
		let activeFed: Federation | null = null;
		let activeOffPool: (() => void) | null = null;
		let extensions: ReadonlyArray<{
			pluginId: PluginId;
			value: MeshExtensionContribution;
		}> = [];
		const peerListeners = new Set<(machines: PoolMachineInfo[]) => void>();
		const extCleanups: Array<() => void> = [];

		const syncExtensionsToFed = () => {
			for (const fn of extCleanups.splice(0)) {
				try {
					fn();
				} catch {}
			}
			const fed = activeFed;
			if (!fed) return;
			for (const { pluginId, value } of extensions) {
				for (const feat of value.features ?? []) {
					extCleanups.push(
						fed.registerPluginFeature(`plugin:${pluginId}:${feat}`),
					);
				}
				for (const [op, handler] of Object.entries(value.actions ?? {})) {
					extCleanups.push(fed.registerPluginAction(pluginId, op, handler));
				}
			}
		};

		ctx.observe(MESH_EXTENSION, (entries) => {
			extensions = entries;
			syncExtensionsToFed();
		});

		const notifyPeers = () => {
			const machines = (activeFed?.machines() ?? []) as PoolMachineInfo[];
			for (const fn of [...peerListeners]) {
				try {
					fn(machines);
				} catch {}
			}
		};

		ctx.service(MESH_SERVICE, {
			machines: () => (activeFed?.machines() ?? []) as PoolMachineInfo[],
			onPeerChange: (fn) => {
				peerListeners.add(fn);
				return () => {
					peerListeners.delete(fn);
				};
			},
			callPeer: async (machineId, pluginId, action, params) => {
				if (!activeFed) throw new Error("mesh federation is not active");
				return activeFed.callPluginAction(machineId, pluginId, action, params);
			},
			broadcastPeer: async (pluginId, action, params) => {
				if (!activeFed) return [];
				return activeFed.broadcastPluginAction(pluginId, action, params);
			},
		});

		ctx.use(INTERNAL_SERVICE, (service) => {
			const offs: Array<() => void> = [];

			// Register legacy pool RPCs only while mesh plugin is active.
			offs.push(
				ctx.contribute(RPC, {
					method: "pool.list",
					rawMethod: true,
					access: "agent",
					handler: (_p, rctx) =>
						service.poolAdmin.list(rctx.principal as never),
				}),
				ctx.contribute(RPC, {
					method: "pool.change",
					rawMethod: true,
					access: "agent",
					handler: (p, rctx) => {
						const caller = (rctx as unknown as { caller?: Caller }).caller;
						if (!caller) throw new Error("pool.change requires a caller");
						return service.poolAdmin.change(
							caller,
							String(p.verb ?? "") as PoolVerb,
							String(p.target ?? ""),
							Number(p.pid) || undefined,
						);
					},
				}),
			);

			offs.push(service.events.on("pool", () => notifyPeers()));

			const isActive = ctx.config.active === true;
			if (!isActive) {
				// Dormant: mesh CLI commands & MESH_SERVICE remain ready, zero listeners.
				return () => {
					for (const off of offs.reverse()) off();
				};
			}

			offs.push(ctx.keepAlive("mesh"));

			const port =
				typeof ctx.config.port === "number" && ctx.config.port >= 0
					? ctx.config.port
					: envPort(process.env);

			offs.push(
				ctx.contribute(HTTP_TRANSPORT, {
					id: "mesh-tailscale",
					priority: 100,
					mode: "remote",
					keepAlive: true,
					start: async (deps) => {
						const tsRun = localApiRunner();
						const { self, why } = await tailscaleSelfOrWhy((args) =>
							runTailscale(args, 15_000),
						);
						if (!self) {
							throw new TailscaleNotReady(
								`Tailscale is not running or not logged in (${why})`,
							);
						}
						const userOwner =
							self.ownerLogin && self.ownerLogin !== "tagged-devices"
								? self.ownerLogin
								: null;
						const owner = userOwner ?? service.poolMembers.owner ?? null;
						if (!owner) {
							throw new Error(
								"this node has no Tailscale user (a tagged node): name the pool owner with `pulsar mesh owner <login>`",
							);
						}
						if (self.ips.length === 0) {
							throw new Error("this node has no Tailscale address");
						}
						const settings = await readSettingsAsync();
						const own = tlsSetting(settings);
						let tls: { cert: string; key: string };
						if (own) {
							if (own.ca && !trustCa(own.ca)) {
								deps.log(
									`this Node cannot add a CA at runtime: set NODE_EXTRA_CA_CERTS=${own.ca} for the service`,
								);
							}
							const report = inspectCert(own, self.dnsName);
							if (!report.ok) {
								throw new Error(
									`certificate ${own.cert}: ${report.problems.join("; ")}`,
								);
							}
							if (report.untrusted)
								deps.log(`certificate: ${report.untrusted}`);
							tls = { cert: own.cert, key: own.key };
						} else {
							if (!self.certDomains.includes(self.dnsName)) {
								const control = await readControlPlane(
									runTailscale,
									magicDnsSuffix(self.dnsName),
								);
								throw new Error(
									control.kind === "custom"
										? BRING_CERT_HINT
										: ENABLE_HTTPS_HINT,
								);
							}
							tls = await ensureTailscaleCert(self.dnsName, {
								log: (line) => deps.log(line),
							});
						}
						const rpId = tailnetRpId(self.dnsName, settings.rpId);
						const ownerId = userOwner === owner ? self.ownerId : null;
						const http = await deps.createHttp({
							identity: new TailscaleIdentity({
								domain: magicDnsSuffix(self.dnsName),
								run: tsRun,
								file: join(stateDir(), "identity-cache.json"),
							}),
							owner,
							...(ownerId ? { ownerId } : {}),
							hosts: self.ips,
							port,
							tls,
							publicName: self.dnsName,
							rpId,
						});
						deps.log(`app at ${http.url} for ${owner}`);

						const tailnet = watchAddresses(
							new TailscaleTailnet(http.port, tsRun),
							self.ips,
							(ips) => deps.onAddressesChanged(ips),
						);
						const domain = magicDnsSuffix(self.dnsName);
						const fed = new Federation(service, {
							sharedOperator: (node) =>
								domain &&
								node.tags.length === 0 &&
								node.login &&
								node.userId &&
								magicDnsSuffix(node.dnsName) === domain
									? JSON.stringify([
											"tailscale",
											domain.toLowerCase(),
											node.userId,
										])
									: null,
							tailnet,
							owner,
							...(ownerId ? { ownerId } : {}),
							port: http.port,
							rpId,
							log: (line) => deps.log(`pool: ${line}`),
						});
						activeFed = fed;
						const offPool = ctx.contribute(POOL, fed);
						activeOffPool = offPool;
						syncExtensionsToFed();

						const offFedRoute = ctx.contribute(HTTP_ROUTE, {
							prefix: "/fed",
							fetch: (req, rctx) =>
								fed.handle(
									req,
									rctx.principal.kind === "human"
										? {
												login: rctx.principal.login,
												node: rctx.principal.node,
												nodeId: rctx.principal.nodeId ?? "",
												displayName: rctx.principal.name ?? "",
											}
										: null,
								),
						});

						void fed
							.start()
							.catch((e) =>
								deps.log(`pool not started: ${(e as Error).message}`),
							);

						let stopRenew: () => void;
						if (own) {
							stopRenew = watchTlsFiles(own, () => {
								const report = inspectCert(own, self.dnsName);
								if (!report.ok) {
									deps.log(
										`new certificate not loaded: ${report.problems.join("; ")}`,
									);
									return;
								}
								http
									.reloadTls?.()
									.then(() =>
										deps.log(`certificate reloaded (${report.days} days left)`),
									)
									.catch((e) =>
										deps.log(
											`certificate reload failed: ${(e as Error).message}`,
										),
									);
							});
						} else {
							const renew = setInterval(() => {
								fetchCert(self.dnsName)
									.then(() => http.reloadTls?.())
									.catch((e) =>
										deps.log(
											`certificate renewal failed: ${(e as Error).message}`,
										),
									);
							}, RENEW_MS);
							renew.unref();
							stopRenew = () => clearInterval(renew);
						}

						return {
							url: http.url,
							hosts: self.ips,
							port: http.port,
							close: async () => {
								stopRenew();
								offFedRoute();
								for (const fn of extCleanups.splice(0)) {
									try {
										fn();
									} catch {}
								}
								if (activeFed === fed) {
									activeFed = null;
									activeOffPool = null;
									offPool();
								}
								fed.stop();
								await http.close();
							},
						};
					},
				}),
			);

			return () => {
				for (const fn of extCleanups.splice(0)) {
					try {
						fn();
					} catch {}
				}
				if (activeFed) {
					activeFed.stop();
					activeFed = null;
					const offPool = activeOffPool;
					activeOffPool = null;
					offPool?.();
				}
				for (const off of offs.reverse()) off();
			};
		});
	},
});
