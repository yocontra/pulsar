import { daemonLog } from "../log.ts";
import type {
	McpToolContribution,
	PluginPriority,
	PluginSendInput,
	PluginSpawnInput,
	PoolViewContribution,
} from "../plugin-sdk.ts";
import type { Principal } from "../service/caller.ts";
import type { PulsarService } from "../service/index.ts";
import type { BeforeSendDecision } from "../service/mailbox.ts";
import type { PoolView } from "../service/pool.ts";
import { toPublic } from "../service/util.ts";
import type { PluginKernelHost } from "./kernel.ts";

function pluginPrincipal(_pluginId: string): Principal {
	// Audit notes record plugin attribution explicitly on stop/spawn calls.
	return { kind: "terminal" };
}

function summarize(a: ReturnType<typeof toPublic>) {
	return {
		id: a.id,
		name: a.name,
		harness: a.harness,
		status: a.status,
		cwd: a.cwd,
		project: a.project,
		branch: a.branch,
		tags: a.tags,
		activity: a.activity,
		lastSeen: a.lastSeen,
	};
}

export function createKernelHost(service: PulsarService): PluginKernelHost {
	const audit = (
		pluginId: string,
		op: string,
		target: string,
		detail: string,
		ok = true,
	) =>
		service.store.audit({
			principal: `plugin:${pluginId}`,
			op,
			target,
			detail,
			ok,
		});
	return {
		get machine() {
			return service.machine;
		},
		get machineId() {
			return service.machineId;
		},
		events: {
			onAny: (fn) =>
				service.events.onAny((event, data) => fn(event as string, data)),
			on: (event, fn) => service.events.onName(event, fn),
			emitPlugin: (pluginId, event, data) =>
				service.events.emitPlugin(pluginId, event, data),
		},
		jobs: {
			every: (name, intervalMs, fn, opts) =>
				service.jobs.every(name, intervalMs, fn, opts),
		},
		send: async (pluginId: string, input: PluginSendInput) => {
			const sender = service.registry.operator();
			const res = await service.mailbox.send(sender, {
				to: input.to,
				body: input.body,
				priority: input.priority ?? "normal",
				replyTo: null,
				expectReply: input.expectReply ?? false,
			});
			audit(pluginId, "send", input.to, `message ${res.message.id}`);
			return res;
		},
		reply: async (
			pluginId: string,
			messageId: string,
			body: string,
			priority?: PluginPriority,
		) => {
			const sender = service.registry.operator();
			const res = await service.mailbox.reply(
				sender,
				messageId,
				body,
				priority ?? "normal",
			);
			audit(pluginId, "reply", messageId, `message ${res.message.id}`);
			return res;
		},
		postRoom: async (pluginId, slug, body, opts) => {
			const sender = service.registry.operator();
			const res = await service.rooms.post(sender, slug, {
				body,
				priority: opts?.priority ?? "normal",
				...(opts?.title ? { title: opts.title } : {}),
				...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
			});
			audit(pluginId, "rooms.post", slug, `room message ${res.roomMessage.id}`);
			return res;
		},
		listAgents: (selector = "*", includeGone = false) =>
			service.registry.list(selector, includeGone).map((a) => summarize(a)),
		getAgent: (idOrName) => {
			const found =
				service.registry.find(idOrName) ??
				service.registry.live().find((a) => a.name === idOrName);
			return found ? summarize(toPublic(found)) : undefined;
		},
		stopAgent: async (pluginId, idOrName) => {
			const res = await service.stopAgent(pluginPrincipal(pluginId), idOrName);
			audit(
				pluginId,
				"agent.stop",
				idOrName,
				res.result,
				res.result !== "unsupported",
			);
			return res;
		},
		spawnAgent: async (pluginId, input: PluginSpawnInput) => {
			const caller = {
				principal: pluginPrincipal(pluginId),
				closed: new AbortController().signal,
				emit: () => {},
			};
			const res = await service.agentControl.execute(caller, {
				action: "spawn",
				...input,
			});
			audit(pluginId, "agent.spawn", input.cwd, input.harness ?? "default");
			return res;
		},
		registerRpc: (method, access, handler) =>
			service.registerPluginRpc(method, access, handler),
		registerBeforeSend: (pluginId, hook) =>
			service.mailbox.addBeforeSendHook(async (ctx) => {
				try {
					const res = (await hook(ctx)) as BeforeSendDecision | undefined;
					if (!res || typeof res !== "object") return { action: "allow" };
					if (res.action === "modify") {
						return {
							action: "modify",
							...(res.body !== undefined ? { body: res.body } : {}),
							...(res.priority !== undefined ? { priority: res.priority } : {}),
							...(res.labels !== undefined ? { labels: res.labels } : {}),
						};
					}
					if (res.action === "reject") {
						return {
							action: "reject",
							reason: res.reason,
							...(res.respond !== undefined ? { respond: res.respond } : {}),
						};
					}
					return { action: "allow" };
				} catch (err) {
					daemonLog(
						`plugin "${pluginId}" beforeSend hook failed: ${err instanceof Error ? err.message : String(err)}`,
					);
					return { action: "allow" };
				}
			}),
		registerMcpTool: (
			pluginId: string,
			name: string,
			tool: McpToolContribution,
		) => service.registerPluginMcpTool(pluginId, name, tool),
		registerPool: (pluginId: string, pool: PoolViewContribution) => {
			if (!pool) return () => {};
			return service.attachPluginPool(pluginId, pool as PoolView);
		},
	};
}
