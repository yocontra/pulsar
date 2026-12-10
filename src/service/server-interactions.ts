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

/** Relays prompts a harness keeps on its own server (OpenCode) into interactions while answerable. */
export class ServerInteractions {
	/** Per open prompt: aborted when it leaves the harness's list (answered there). */
	private open = new Map<
		string,
		{ gone: AbortController; signature: string }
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
		/** How long a card waits (tests shorten it). */
		timeoutMs?: number;
	}) {
		this.o = o;
	}

	/** One poll of one harness; never throws. */
	async poll(harness: string, source: Source): Promise<void> {
		if (!this.o.approvals.canAnswer()) return;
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
			pending = await source.pending(agents);
		} catch {
			return; // unreadable now: keep what is open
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
			const signature = canonicalJson(p);
			const prior = this.open.get(key);
			if (prior?.signature === signature) continue;
			prior?.gone.abort();
			const gone = new AbortController();
			this.open.set(key, { gone, signature });
			// Forgets the prompt, so a later poll relays it again if it still waits.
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
				// Refused (asked twice) or the agent is gone: try again next poll.
				drop();
				continue;
			}
			void asked
				.then((result) => {
					// The card timed out or the provider closed the prompt. A
					// later poll can open a fresh card if it is still pending.
					if (!result) drop();
				})
				.catch(drop);
		}
		for (const [key, { gone }] of this.open)
			if (key.startsWith(`${harness}:`) && !seen.has(key)) {
				this.open.delete(key);
				// Answered in the harness (or by the app, already settled): ends
				// a still-pending interaction as answered locally.
				gone.abort(NATIVE_PROMPT_CLOSED);
			}
	}

	/** The session's agent; listed now when no scanner or connection did. */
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
	}
}
