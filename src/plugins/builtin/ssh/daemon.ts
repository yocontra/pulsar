import { fileURLToPath } from "node:url";
import {
	CLI_COMMAND,
	DOCTOR_CHECK,
	type DoctorCheckResult,
	definePlugin,
	HTTP_ROUTE,
	POOL,
	type PulsarPlugin,
	RPC,
	WEB_EXTENSION,
} from "../../../plugin-sdk.ts";
import { sshCommands } from "./cli.ts";
import {
	assertNoSecretFields,
	ensureControlDir,
	formatSshTarget,
	parseStoredHosts,
	resolveControlDir,
	type SshHostConfig,
	type SshHostProbeResult,
	type SshRunner,
	spawnSshRunner,
	validateHostId,
	validateSshHostInput,
} from "./control-master.ts";
import { SshPoolProvider, sameHost } from "./pool.ts";

const HOSTS_STORAGE_KEY = "hosts.json";

export interface SshPluginDeps {
	readonly runner?: SshRunner;
	readonly controlDir?: string;
	readonly now?: () => number;
}

export interface HostListItem extends SshHostConfig {
	readonly machineId: string;
	readonly status: "unknown" | "online" | "offline";
	readonly latencyMs?: number;
	readonly lastCheckedAt?: number;
	readonly hostKeyFingerprint?: string;
	readonly hostKeyType?: string;
	readonly remoteUname?: string;
	readonly lastError?: string;
}

function badRequest(message: string): Response {
	return Response.json(
		{ error: { code: "bad_request", message } },
		{ status: 400 },
	);
}

function notFound(message: string): Response {
	return Response.json(
		{ error: { code: "not_found", message } },
		{ status: 404 },
	);
}

/**
 * Create an SSH plugin instance. Defaults to `spawnSshRunner`, and accepts an
 * injected mock `SshRunner` for deterministic tests with zero network access.
 */
export function createSshPlugin(deps: SshPluginDeps = {}): PulsarPlugin {
	const runner = deps.runner ?? spawnSshRunner;
	const now = deps.now ?? Date.now;
	const webAssetsDir = fileURLToPath(new URL("./web/", import.meta.url));

	return definePlugin({
		id: "ssh",
		name: "SSH Hosts",
		description:
			"Connects remote SSH hosts into the Pulsar pool using ~/.ssh/config and ssh-agent.",
		commands: sshCommands,

		async daemon(ctx) {
			const storedRaw = await ctx.storage.readJson<unknown>(
				HOSTS_STORAGE_KEY,
				null,
			);
			let hosts: SshHostConfig[] = parseStoredHosts(storedRaw);
			let pool: SshPoolProvider | null = null;
			let disposePool: (() => void) | null = null;
			const lastProbes = new Map<string, SshHostProbeResult>();

			const getControlDir = async (): Promise<string | undefined> => {
				if (hosts.length === 0) return undefined;
				if (deps.controlDir) return ensureControlDir(deps.controlDir);
				return ensureControlDir(resolveControlDir());
			};

			const syncPool = () => {
				if (hosts.length === 0) {
					// Stay dormant: no POOL contribution when zero hosts are configured.
					if (disposePool) {
						disposePool();
						disposePool = null;
					}
					pool = null;
					return;
				}
				if (!pool) {
					pool = new SshPoolProvider(hosts, {
						runner,
						controlDir: getControlDir,
						now,
					});
					for (const [id, probe] of lastProbes) {
						pool.applyProbeResult(id, probe);
					}
					disposePool = ctx.contribute(POOL, pool);
				} else {
					pool.setHosts(hosts);
				}
			};

			const saveHosts = async (next: SshHostConfig[]) => {
				await ctx.storage.writeJson(HOSTS_STORAGE_KEY, {
					version: 1,
					hosts: next,
				});
				hosts = next;
				syncPool();
			};

			const listHosts = (): HostListItem[] =>
				hosts.map((h) => {
					const st = pool?.getHostState(h.id);
					const probe = lastProbes.get(h.id);
					const status =
						st?.status ??
						(probe ? (probe.reachable ? "online" : "offline") : "unknown");
					return {
						...h,
						machineId: `ssh:${h.id}`,
						status,
						...(probe?.latencyMs !== undefined
							? { latencyMs: probe.latencyMs }
							: {}),
						...(st?.lastCheckedAt !== undefined
							? { lastCheckedAt: st.lastCheckedAt }
							: {}),
						...(probe?.hostKeyFingerprint
							? { hostKeyFingerprint: probe.hostKeyFingerprint }
							: {}),
						...(probe?.hostKeyType ? { hostKeyType: probe.hostKeyType } : {}),
						...(probe?.remoteUname ? { remoteUname: probe.remoteUname } : {}),
						...(probe?.error ? { lastError: probe.error } : {}),
					};
				});

			// Each change starts from the hosts that the one before it saved.
			let lastChange: Promise<unknown> = Promise.resolve();
			const inOrder = <T>(change: () => Promise<T>): Promise<T> => {
				const run = lastChange.then(change);
				lastChange = run.catch(() => {});
				return run;
			};

			const addHost = async (input: unknown): Promise<SshHostConfig> => {
				assertNoSecretFields(input, "host");
				const validated = validateSshHostInput(input, now());
				return inOrder(async () => {
					const existingIdx = hosts.findIndex((h) => h.id === validated.id);
					const existing = hosts[existingIdx];
					const next = [...hosts];
					if (existing) next[existingIdx] = validated;
					else next.push(validated);
					await saveHosts(next);
					if (existing && !sameHost(existing, validated))
						lastProbes.delete(validated.id);
					return validated;
				});
			};

			const removeHost = async (rawId: unknown): Promise<boolean> => {
				const id = validateHostId(rawId);
				return inOrder(async () => {
					const next = hosts.filter((h) => h.id !== id);
					if (next.length === hosts.length) return false;
					lastProbes.delete(id);
					await saveHosts(next);
					return true;
				});
			};

			const testHost = async (
				rawId: unknown,
			): Promise<SshHostProbeResult | null> => {
				const id = validateHostId(rawId);
				const host = hosts.find((h) => h.id === id);
				if (!host) return null;
				// The pool also reads the tmux sessions of a host that answers.
				const probe = await pool?.refreshHost(id);
				if (!probe) return null;
				const current = hosts.find((h) => h.id === id);
				if (current && sameHost(current, host)) lastProbes.set(id, probe);
				return probe;
			};

			// Only activate POOL when at least one host is configured.
			syncPool();

			const offs: Array<() => void> = [];

			for (const cmd of sshCommands) {
				offs.push(ctx.contribute(CLI_COMMAND, cmd));
			}

			offs.push(
				ctx.contribute(RPC, {
					method: "hosts.list",
					access: "operator",
					handler: () => ({ hosts: listHosts() }),
				}),
				ctx.contribute(RPC, {
					method: "hosts.add",
					access: "operator",
					handler: async (params) => ({ host: await addHost(params) }),
				}),
				ctx.contribute(RPC, {
					method: "hosts.remove",
					access: "operator",
					handler: async (params) => ({
						removed: await removeHost(params.id ?? params.name),
					}),
				}),
				ctx.contribute(RPC, {
					method: "hosts.test",
					access: "operator",
					handler: async (params) => {
						const res = await testHost(params.id ?? params.name);
						if (!res) {
							throw new Error(
								`SSH host "${String(params.id ?? params.name)}" not found`,
							);
						}
						return res;
					},
				}),
			);

			offs.push(
				ctx.contribute(DOCTOR_CHECK, {
					id: "ssh",
					group: "ssh",
					run: async (): Promise<DoctorCheckResult[]> => {
						const results: DoctorCheckResult[] = [];
						const sshPath = runner.which
							? await runner.which("ssh")
							: "/usr/bin/ssh";
						if (!sshPath) {
							results.push({
								group: "ssh",
								status: "warn",
								label: "ssh binary not found on PATH",
							});
							return results;
						}
						results.push({
							group: "ssh",
							status: "ok",
							label: "ssh binary available",
							detail: sshPath,
						});
						if (hosts.length === 0) {
							results.push({
								group: "ssh",
								status: "note",
								label: "no SSH hosts configured (dormant)",
							});
							return results;
						}
						for (const h of hosts) {
							const probe = await testHost(h.id);
							if (probe?.reachable) {
								results.push({
									group: "ssh",
									status: "ok",
									label: `${h.id} (${formatSshTarget(h)}) reachable`,
									detail: probe.hostKeyFingerprint
										? `${probe.latencyMs}ms, ${probe.hostKeyFingerprint}`
										: `${probe.latencyMs}ms`,
								});
							} else {
								results.push({
									group: "ssh",
									status: "warn",
									label: `${h.id} (${formatSshTarget(h)}) unreachable`,
									detail: probe?.error ?? "probe failed",
								});
							}
						}
						return results;
					},
				}),
			);

			offs.push(
				ctx.contribute(WEB_EXTENSION, {
					assetsDir: webAssetsDir,
					scripts: [{ entry: "extension.js" }],
				}),
			);

			offs.push(
				ctx.contribute(HTTP_ROUTE, {
					allowTeam: false,
					fetch: async (req, rctx) => {
						const method = req.method.toUpperCase();
						const path = rctx.path;

						if (path === "/hosts" && method === "GET") {
							return Response.json({ hosts: listHosts() });
						}

						if (path === "/hosts" && method === "POST") {
							let body: unknown;
							try {
								body = await req.json();
							} catch {
								return badRequest("invalid JSON body");
							}
							try {
								const host = await addHost(body);
								return Response.json({ host }, { status: 201 });
							} catch (err) {
								return badRequest(
									err instanceof Error ? err.message : String(err),
								);
							}
						}

						if (path === "/hosts" && method === "DELETE") {
							let rawId: unknown = new URL(req.url).searchParams.get("id");
							if (!rawId) {
								try {
									const body = (await req.json()) as {
										id?: unknown;
										name?: unknown;
									};
									rawId = body?.id ?? body?.name;
								} catch {
									return badRequest("missing host id");
								}
							}
							try {
								const removed = await removeHost(rawId);
								if (!removed)
									return notFound(`SSH host "${String(rawId)}" not found`);
								return Response.json({ removed: true, id: rawId });
							} catch (err) {
								return badRequest(
									err instanceof Error ? err.message : String(err),
								);
							}
						}

						const testMatch = /^\/hosts\/([^/]+)\/test$/.exec(path);
						if (testMatch && method === "POST") {
							let rawId: string;
							try {
								rawId = decodeURIComponent(testMatch[1]!);
							} catch {
								return badRequest("invalid host id encoding");
							}
							try {
								const result = await testHost(rawId);
								if (!result) return notFound(`SSH host "${rawId}" not found`);
								return Response.json(result, {
									status: result.ok ? 200 : 502,
								});
							} catch (err) {
								return badRequest(
									err instanceof Error ? err.message : String(err),
								);
							}
						}

						const itemMatch = /^\/hosts\/([^/]+)$/.exec(path);
						if (itemMatch) {
							let rawId: string;
							try {
								rawId = decodeURIComponent(itemMatch[1]!);
							} catch {
								return badRequest("invalid host id encoding");
							}
							if (method === "GET") {
								const item = listHosts().find((h) => h.id === rawId);
								if (!item) return notFound(`SSH host "${rawId}" not found`);
								return Response.json({ host: item });
							}
							if (method === "DELETE") {
								try {
									const removed = await removeHost(rawId);
									if (!removed)
										return notFound(`SSH host "${rawId}" not found`);
									return Response.json({ removed: true, id: rawId });
								} catch (err) {
									return badRequest(
										err instanceof Error ? err.message : String(err),
									);
								}
							}
						}

						return notFound(`no route ${method} ${path}`);
					},
				}),
			);

			return () => {
				if (disposePool) {
					disposePool();
					disposePool = null;
				}
				pool = null;
				for (const off of offs.reverse()) off();
			};
		},
	});
}

export const sshPlugin = createSshPlugin();
