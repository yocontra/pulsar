import { canonicalJson } from "../canonical.ts";
import type { HarnessDriver, ServerPrompt } from "../harnesses/types.ts";
import type { Agent } from "../types.ts";
import {
	type Approvals,
	type InteractionResult,
	NATIVE_PROMPT_CLOSED,
} from "./approvals.ts";
import type { Registry } from "./registry.ts";

type Source = NonNullable<HarnessDriver["serverInteractions"]>;
type ChildBinding = { child: Agent; parent: Agent };

export const SERVER_PROMPT_TIMEOUT_MS = 86_400_000;

export class ServerInteractions {
	private unconfirmed = new Map<string, string>();
	private failures = new Set<string>();
	private open = new Map<
		string,
		{ gone: AbortController; signature: string; group: string }
	>();
	private readonly o: {
		registry: Registry;
		approvals: Approvals;
		children?: (harness: string) => ChildBinding[];
		timeoutMs?: number;
	};

	constructor(o: {
		registry: Registry;
		approvals: Approvals;
		children?: (harness: string) => ChildBinding[];
		timeoutMs?: number;
	}) {
		this.o = o;
	}

	async poll(harness: string, source: Source): Promise<void> {
		// The Codex watcher also supplies live settings before YOLO is enabled.
		const accepting =
			this.o.approvals.canAnswer() || this.o.approvals.hasYolo(harness);
		if (harness !== "codex" && !accepting) return;
		const incomplete = new Set<string>();
		const group = (session: string, kind: string) =>
			JSON.stringify([harness, session, kind]);
		const children = new Map<string, ChildBinding | null>();
		for (const { child, parent } of this.o.children?.(harness) ?? []) {
			if (!child.sessionId) continue;
			const previous = children.get(child.sessionId);
			if (previous === undefined)
				children.set(child.sessionId, { child, parent });
			else if (previous?.child.id !== child.id)
				children.set(child.sessionId, null);
		}
		let pending: ServerPrompt[];
		let agents: Agent[];
		try {
			agents = this.o.registry
				.all()
				.filter((a) => a.harness === harness && a.meta.acp !== "1");
			for (const owner of children.values())
				if (
					owner &&
					!agents.some(
						(a) => a.sessionId === owner.child.sessionId && a.status !== "gone",
					)
				)
					agents.push(owner.child);
			if (!accepting && !agents.length && !this.open.size) return;
			pending = await source.pending(agents, (session, kind) => {
				const id = group(session, kind);
				incomplete.add(id);
				if (!this.failures.has(id))
					this.o.approvals.notice(
						"reply-failed",
						`Could not load a ${kind} for ${harness} session ${session}. Pulsar will check again.`,
					);
				this.failures.add(id);
			});
		} catch {
			return;
		}
		for (const id of this.failures) {
			if (JSON.parse(id)[0] === harness && !incomplete.has(id))
				this.failures.delete(id);
		}
		const seen = new Set<string>();
		for (const p of pending) {
			const binding = children.get(p.sessionId);
			if (binding === null) continue;
			const address =
				binding?.child.id ??
				this.o.registry.agentId(harness, p.sessionId, null);
			const key = `${harness}:${JSON.stringify([address, p.sessionId, p.key])}`;
			seen.add(key);
			if (!accepting) continue;
			const signature = canonicalJson(p);
			const prior = this.open.get(key);
			if (prior?.signature === signature) continue;
			prior?.gone.abort();
			const gone = new AbortController();
			this.open.set(key, {
				gone,
				signature,
				group: group(p.sessionId, p.kind),
			});
			const drop = () => {
				if (this.open.get(key)?.gone === gone) this.open.delete(key);
			};
			let asked: Promise<InteractionResult | null>;
			let agent: Agent;
			try {
				agent = binding?.child ?? this.agentFor(harness, p);
				asked = this.o.approvals.ask(
					{
						principal: {
							kind: "agent",
							agentId: binding?.parent.id ?? agent.id,
						},
						closed: gone.signal,
						emit() {},
					},
					{
						ref: this.o.approvals.relayRef(agent.id, p.key),
						kind: p.kind,
						tool: p.tool,
						input: p.input,
						prompt: p.prompt,
						sessionRules: p.sessionRules,
						timeoutMs: this.o.timeoutMs ?? SERVER_PROMPT_TIMEOUT_MS,
						...(p.readOnly ? { readOnly: true } : {}),
						manualOnly: this.unconfirmed.get(key) === signature,
						allowOnce: p.allowOnce,
					},
					binding?.child,
					p.readOnly
						? undefined
						: async (result) => {
								const current = await source
									.pending(agents)
									.then((items) =>
										items.filter(
											(candidate) =>
												candidate.sessionId === p.sessionId &&
												candidate.key === p.key,
										),
									)
									.catch(() => []);
								if (
									!gone.signal.aborted &&
									current.length === 1 &&
									canonicalJson(current[0]) === signature &&
									(await source.reply(current[0]!, result).catch(() => false))
								)
									return true;
								if (this.o.approvals.stopping) return false;
								if (this.open.get(key)?.gone === gone)
									this.unconfirmed.set(key, signature);
								this.o.approvals.notice(
									"reply-failed",
									`Your answer to ${agent.name} (${p.tool}) was not confirmed by ${harness} on ${this.o.registry.machine}. Check the current prompt there or in the app.`,
								);
								this.o.approvals.audit(
									{ kind: "agent", agentId: agent.id },
									"interaction.reply-failed",
									binding ? `${agent.id}:${p.key}` : `${harness}:${p.key}`,
									{ decision: result.decision },
									false,
								);
								drop();
								return false;
							},
				);
			} catch {
				drop();
				continue;
			}
			void asked
				.then((result) => {
					if (!result) drop();
				})
				.catch(drop);
		}
		for (const key of this.unconfirmed.keys()) {
			if (key.startsWith(`${harness}:`) && !seen.has(key) && !incomplete.size)
				this.unconfirmed.delete(key);
		}
		for (const [key, { gone, group }] of this.open)
			if (
				key.startsWith(`${harness}:`) &&
				!seen.has(key) &&
				!incomplete.has(group)
			) {
				this.open.delete(key);
				gone.abort(NATIVE_PROMPT_CLOSED);
			}
	}

	private agentFor(harness: string, p: ServerPrompt): Agent {
		const id = this.o.registry.agentId(harness, p.sessionId, null);
		return (
			this.o.registry.get(id) ??
			this.o.registry.upsert({
				harness,
				sessionId: p.sessionId,
				pid: null,
				cwd: null,
				project: null,
				branch: null,
				tags: [`harness:${harness}`],
				meta: {},
				registered: false,
				status: "busy",
			})
		);
	}

	stop() {
		for (const { gone } of this.open.values()) gone.abort();
		this.open.clear();
		this.unconfirmed.clear();
		this.failures.clear();
	}
}
