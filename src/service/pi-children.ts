import { PiJournalIndex } from "../harnesses/pi-child-journal.ts";
import {
	readPiChildArchives,
	verifyPiChildTranscript,
} from "../harnesses/pi-child-transcript.ts";
import { hostSessionId } from "../harnesses/pi-sessions.ts";
import type { FoundSubagent } from "../harnesses/types.ts";
import { fail } from "../rpc.ts";
import type { Agent } from "../types.ts";
import type { Caller } from "./caller.ts";
import type { PulsarService } from "./index.ts";
import { SUB_MARK } from "./pool.ts";

interface Child {
	row: FoundSubagent;
	caller: Caller;
	agent: Agent;
	pending: Set<string>;
	rootSessionId?: string;
	reportedSessionId?: string;
	proving?: Promise<void>;
	close(): void;
}

/** Only the active pi parent extension may relay events for its provider's children. */
export class PiChildren {
	private readonly hosts = new Map<
		string,
		{ owner: Caller; children: Map<string, Child> }
	>();

	private readonly service: PulsarService;
	constructor(service: PulsarService) {
		this.service = service;
	}

	has(parent: Agent) {
		return this.hosts.has(parent.id);
	}

	private index?: PiJournalIndex;
	async list(parent: Agent, key?: string) {
		const root = hostSessionId(parent);
		this.index ??= new PiJournalIndex(this.service.store.db);
		const saved = await readPiChildArchives(parent, this.index, key);
		if (hostSessionId(parent) !== root) return [];
		const merged = new Map(saved.map((row) => [row.key, row]));
		for (const child of this.hosts.get(parent.id)?.children.values() ?? []) {
			if (
				(key && child.row.key !== key) ||
				(child.rootSessionId && child.rootSessionId !== root)
			)
				continue;
			const row = child.row;
			const verified = merged.get(row.key);
			merged.set(
				row.key,
				row.state === "done" &&
					!row.file &&
					verified &&
					(child.reportedSessionId
						? verified.sessionId === child.reportedSessionId
						: (verified.finishedAt ?? 0) >= row.startedAt)
					? { ...row, sessionId: verified.sessionId, file: verified.file }
					: row,
			);
		}
		return [...merged.values()];
	}

	private async bindTranscript(
		parent: Agent,
		child: Child,
		p: Record<string, unknown>,
	) {
		if (typeof p.sessionId === "string" && p.sessionId.length <= 64)
			child.reportedSessionId = p.sessionId;
		if (child.row.file || child.proving || !p.sessionId || !p.sessionFile)
			return;
		const root = hostSessionId(parent);
		child.proving = (async () => {
			const path = await verifyPiChildTranscript(
				parent,
				p.sessionId,
				p.sessionFile,
			);
			if (
				!path ||
				!root ||
				root !== hostSessionId(parent) ||
				this.hosts.get(parent.id)?.children.get(child.row.key) !== child
			)
				return;
			child.row.file = path;
			child.row.sessionId = p.sessionId as string;
			child.agent.sessionId = child.row.sessionId;
			child.rootSessionId = root;
			await this.service.subagents.refresh(parent.id);
		})().finally(() => {
			child.proving = undefined;
		});
		await child.proving;
	}

	handle(owner: Caller, p: Record<string, unknown>) {
		const { registry, sessions, subagents } = this.service;
		const parent = registry.self(owner);
		if (
			parent.harness !== "pi" ||
			parent.meta.acp === "1" ||
			parent.meta.subagentOf ||
			owner !== sessions.extensionFor(parent.id) ||
			owner.closed.aborted
		)
			fail(
				"forbidden",
				"Only the active native pi extension owns its children.",
			);
		const key = p.key;
		if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(key))
			fail("bad_request", "Invalid pi child ID.");
		let host = this.hosts.get(parent.id);
		if (host?.owner !== owner) {
			if (p.action !== "started") fail("not_found", "Unknown pi child.");
			for (const child of host?.children.values() ?? []) child.close();
			host = { owner, children: new Map() };
			this.hosts.set(parent.id, host);
			const current = host;
			owner.closed.addEventListener(
				"abort",
				() => {
					for (const child of current.children.values()) child.close();
					if (this.hosts.get(parent.id) === current) {
						this.hosts.delete(parent.id);
						void subagents.refresh(parent.id);
					}
				},
				{ once: true },
			);
		}
		const children = host.children;
		const child = children.get(key);
		const model =
			typeof p.model === "string" ? p.model.trim().slice(0, 200) || null : null;
		if (
			child &&
			model &&
			(p.action === "started" || p.action === "finished") &&
			model !== child.row.model
		) {
			child.row.model = model;
			child.agent.model = model;
			if (p.action === "started") void subagents.refresh(parent.id);
		}
		const inlineImages = p.inlineImages === true;
		if (
			child?.row.state === "running" &&
			p.action === "started" &&
			(child.agent.meta.acpImage === "1") !== inlineImages
		) {
			if (inlineImages) child.agent.meta.acpImage = "1";
			else delete child.agent.meta.acpImage;
			void subagents.refresh(parent.id);
		}
		if (p.action === "started") {
			const caps =
				p.controls === true
					? ["steer", "stop", "commands", "skills"]
					: ["steer", "stop"];
			if (child?.row.state === "running") {
				if (
					typeof p.controls === "boolean" &&
					p.controls !== sessions.supports(child.caller, "commands")
				) {
					sessions.bind(child.caller, caps);
					void subagents.refresh(parent.id);
				}
				void this.bindTranscript(parent, child, p).catch(() => {});
				return { ok: true };
			}
			if (children.size >= 200 && !child) {
				const done = [...children].find(([, c]) => c.row.state === "done");
				if (!done) fail("unavailable", "Too many active pi children.");
				children.delete(done[0]);
			}
			const name =
				typeof p.name === "string" && p.name.trim()
					? p.name.trim().slice(0, 120)
					: key;
			const description =
				typeof p.description === "string" ? p.description.slice(0, 500) : null;
			const id = parent.id + SUB_MARK + key;
			const at = Date.now();
			const row: FoundSubagent = {
				key,
				name,
				agentType: name,
				description,
				kind: "task",
				state: "running",
				waitStatus: "busy",
				model,
				startedAt: at,
				updatedAt: at,
				finishedAt: null,
				callId: null,
				parentKey: null,
				sessionId: null,
				file: null,
			};
			const controller = new AbortController();
			const pending = new Set<string>();
			const caller: Caller = {
				principal: { kind: "agent", agentId: id },
				closed: controller.signal,
				close: () => controller.abort(),
				emit: (event, data) => {
					if (
						this.hosts.get(parent.id)?.owner === owner &&
						!controller.signal.aborted
					) {
						if (event === "push") {
							const messageId = (data as { message: { id: string } }).message
								.id;
							if (pending.size >= 256)
								fail("unavailable", "Too many unconfirmed pi child messages.");
							pending.add(messageId);
						}
						owner.emit("pi.child", { key, event, data });
					}
				},
			};
			this.service.attach(caller);
			sessions.setRole(caller, "extension");
			const agent: Agent = {
				...parent,
				id,
				name,
				sessionId: null,
				pid: null,
				status: "busy",
				reach: "push",
				activity: description,
				createdAt: at,
				lastSeen: at,
				meta: {
					subagentOf: parent.id,
					subagentKey: key,
					...(inlineImages && { acpImage: "1" }),
				},
				tags: [],
				model,
			};
			registry.registerSubagent(agent);
			sessions.bind(caller, caps);
			const next: Child = {
				caller,
				row,
				agent,
				pending,
				close: () => controller.abort(),
				rootSessionId: hostSessionId(parent) ?? undefined,
			};
			children.set(key, next);
			void this.bindTranscript(parent, next, p).catch(() => {});
			void subagents.refresh(parent.id);
			return { ok: true };
		}
		if (
			!child ||
			(child.rootSessionId && child.rootSessionId !== hostSessionId(parent))
		)
			fail("not_found", "Unknown pi child.");
		if (p.action === "tool") {
			if (child.caller.closed.aborted || child.row.state !== "running")
				fail("not_found", "Pi child session ended.");
			if (typeof p.method !== "string" || !childMethods.has(p.method))
				fail("forbidden", "Unsupported pi child tool.");
			return this.service.handle(
				child.caller,
				p.method,
				(p.params ?? {}) as Record<string, unknown>,
			);
		}
		if (p.action === "finished") {
			child.row.state = "done";
			child.row.waitStatus = "gone";
			child.row.updatedAt = child.row.finishedAt = Date.now();
			child.close();
			// The SDK can create the first on-disk row after the start announcement.
			void (async () => {
				await child.proving;
				await this.bindTranscript(parent, child, p);
			})().catch(() => {});
			void subagents.refresh(parent.id);
			return { ok: true };
		}
		if (p.action === "control_result" && !child.caller.closed.aborted)
			return this.service.controls.answer(child.agent.id, p);
		if (p.action === "interrupt_result")
			return this.service.interrupts.answer(parent.id + SUB_MARK + key, p);
		if (
			(p.action !== "ack" && p.action !== "nack") ||
			typeof p.messageId !== "string" ||
			!child.pending.delete(p.messageId)
		)
			fail("bad_request", "Invalid pi child reply.");
		// A child can finish before its final provider acknowledgement reaches us.
		if (p.action === "ack")
			this.service.mailbox.ack(child.agent, p.messageId, "extension");
		else
			this.service.mailbox.nack(
				child.agent,
				p.messageId,
				String(p.reason ?? "pi refused the message."),
			);
		return { ok: true };
	}
}

const childMethods = new Set([
	"whoami",
	"send",
	"reply",
	"inbox",
	"wait",
	"history",
	"lookup",
	"list",
	"msg.ack",
	"msg.done",
	"msg.nack",
	"set_identity",
]);
