import { resolve } from "node:path";
import type { Context, Hono } from "hono";
import { ClientErrors } from "../../src/diagnostics/client-errors.ts";
import {
	CLIENT_ERROR_MAX_BYTES,
	parseClientError,
} from "../../src/diagnostics/client-errors-schema.ts";
import type * as W from "../../src/http/wire.ts";
import { turnNotice } from "../../src/service/push-copy.ts";
import { changesSummary, editChanges, resetChanges } from "./changes.ts";
import { ranCommands } from "./controls.ts";
import {
	agentById,
	agents,
	FIX,
	machineByName,
	makeAgent,
	makeApproval,
	makeInteraction,
} from "./data.ts";
import { mockDiagnostics } from "./diagnostics.ts";
import { seedMockFlightDeck, seedMockHitlAndGuardrails } from "./flightdeck.ts";
import { gitControl, resetGit } from "./git.ts";
import {
	agentByNameOr404,
	agentOr404,
	badRequest,
	bootState,
	clientErrorState,
	conversationTitles,
	deviceOf,
	err,
	faultsState,
	fileEdits,
	holds,
	identityState,
	jsonBody,
	LOGIN,
	notFound,
	optBody,
	passkeys,
	requireActing,
	rtAdded,
	rtSaved,
	rtTouch,
	STATIC,
	sessionMeta,
	sha256,
	transcriptFrames,
	transcriptHolds,
	transcriptQuiet,
	turnRefs,
	userSessions,
	web,
} from "./http.ts";
import { issueControl } from "./issues.ts";
import {
	defaultMockIntegrations,
	mockIntegrationsState,
	seedObservatory,
} from "./observatory.ts";
import { prReviewControl, resetPrReview } from "./prreview.ts";
import { enqueue, queueReset, type SeedItem } from "./queue.ts";
import { seedMockRooms } from "./rooms.ts";
import {
	broadcastEvent,
	codexPlans,
	refreshAllStreams,
	streams,
	write,
} from "./sse.ts";
import { subagentById } from "./subagents.ts";
import { appendLine } from "./transcript.ts";
import { mockUsage } from "./usage.ts";

export interface BackdoorDeps {
	pushPrefs: Map<string, Record<string, unknown>>;
	sent: Map<
		string,
		{
			message: { id: string };
			receipts: Map<
				string,
				{
					state: W.ReceiptState;
					detail: string | null;
					updatedAt: number;
					reply?: string;
				}
			>;
			plan: Map<string, unknown[]>;
		}
	>;
}
// biome-ignore lint/suspicious/noExplicitAny: dynamic backdoor test payloads
type P = Record<string, any>;

function realtime(c: P, deps: BackdoorDeps) {
	const now = Date.now();
	let out: Record<string, unknown> = { ok: true };
	const setNeeds = (a: ReturnType<typeof agentOr404>, ex: P) =>
		Object.assign(rtTouch(a), {
			status: "needs-you",
			needs: "approval",
			statusSince: now,
			fixed: true,
			...ex,
		});
	const ops: Record<string, () => void> = {
		controls: () => {
			rtTouch(agentOr404(c.id)).controlsRevision = c.revision;
		},
		status: () =>
			Object.assign(rtTouch(agentOr404(c.id)), {
				status: c.status,
				needs: undefined,
				approval: undefined,
				statusSince: now,
				lastActive: now,
				fixed: true,
			}),
		turn: () => {
			const a = agentOr404(c.id);
			const { title, body } = turnNotice(
				c.kind,
				a.id,
				{ name: a.name, project: a.project ?? null, machine: null },
				"",
				c.summary,
				now,
			);
			broadcastEvent("notify", {
				kind: c.kind,
				agentId: a.id,
				at: now,
				title,
				body,
			});
			const ref = `ref-${turnRefs.size + 1}`;
			turnRefs.set(ref, a.id);
			out = { ok: true, ref };
		},
		limit: () => broadcastEvent("limit", c.warning),
		"push-subscription": () =>
			void deps.pushPrefs.set(c.endpoint, deps.pushPrefs.get(c.endpoint) ?? {}),
		"add-agent": () => {
			const m = machineByName.get(c.machine ?? "studio");
			if (!m) throw notFound(`no machine ${c.machine}`);
			const a = makeAgent(m, c.project ?? "apparish", {
				name: c.name,
				...(c.harness ? { harness: c.harness } : {}),
				status: "idle",
				fixed: true,
				lastActive: now,
				statusSince: now,
			});
			rtAdded.add(a);
			out = { ok: true, id: a.id };
		},
		"needs-you": () =>
			setNeeds(agentOr404(c.id), {
				approval: makeApproval(agentOr404(c.id), c.tool ?? "Bash"),
			}),
		interaction: () => {
			const a = agentOr404(c.id);
			const approval = makeInteraction(a, c.kind);
			setNeeds(a, { approval, attentionSummaryId: c.summaryId });
			out = { ok: true, requestId: approval.requestId };
		},
		"codex-plan-proposal": () =>
			void codexPlans.set(agentOr404(c.id).id, { id: c.planId, text: c.text }),
		terminal: () =>
			Object.assign(rtTouch(agentOr404(c.id)), {
				status: "needs-you",
				needs: "terminal",
				approval: undefined,
				statusSince: now,
				fixed: true,
				expiredApproval: c.expired
					? {
							...makeApproval(agentOr404(c.id), "Bash"),
							createdAt: now - 540_000,
							expiresAt: now,
							state: "expired",
							outcome: "Expired: the agent's own prompt decides",
						}
					: undefined,
			}),
		"answered-locally": () => {
			const a = rtTouch(agentOr404(c.id));
			if (!a.approval) throw notFound("no pending prompt");
			const t = new Date().toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
			});
			a.approval = {
				...a.approval,
				state: "answered-locally",
				outcome: `Answered on ${a.machine} \u00b7 ${t}`,
			};
			a.needs = undefined;
			a.status = "busy";
			broadcastEvent("approval", { approval: a.approval });
		},
		transcript: () => {
			const a = agentOr404(c.id);
			const e = appendLine(a, c.text, c.role, c.from ? { from: c.from } : {});
			for (const s of streams.values())
				if (s.push && s.sub.session === a.id)
					write(s, "transcript", { agent: a.id, events: [e] });
			out = { ok: true, event: e.id };
		},
		"transcript-missing": () => {
			const a = agentOr404(c.id);
			if (c.missing === null) transcriptHolds.delete(a.id);
			else transcriptHolds.set(a.id, c.missing);
			if (c.quiet === true) transcriptQuiet.add(a.id);
			else if (c.quiet === false) transcriptQuiet.delete(a.id);
		},
		changes: () => {
			const a = agentOr404(c.id);
			if (!editChanges(a, c.path, c.line)) throw notFound("no repo");
			for (const s of streams.values()) {
				const w = s.sub.changes;
				if (s.push && w?.agent === a.id)
					write(s, "changes", changesSummary(a, w.mode));
				if (s.push && s.sub.git?.includes(a.id))
					write(s, "git", { agentId: a.id });
			}
		},
		usage: () => {
			if (c.scale !== undefined) mockUsage({ scale: c.scale });
			broadcastEvent("usage", { at: now });
		},
		git: () => {
			const a = agentOr404(c.id);
			if (c.set) gitControl(a, { set: c.set });
			for (const s of streams.values())
				if (s.push && (c.all || s.sub.git?.includes(a.id)))
					write(s, "git", { agentId: a.id });
		},
		machines: () => {
			if (c.problem !== undefined) mockDiagnostics({ problem: c.problem });
			broadcastEvent("machines", { at: now });
		},
		receipt: () => {
			const s = c.messageId
				? deps.sent.get(c.messageId)
				: [...deps.sent.values()].at(-1);
			if (!s) throw notFound("no sent message");
			for (const [agentId, r] of s.receipts) {
				s.plan.set(agentId, []);
				Object.assign(r, {
					state: c.state,
					detail: c.detail ?? null,
					updatedAt: now,
					...(c.reply ? { reply: c.reply } : {}),
				});
			}
			out = { ok: true, messageId: s.message.id };
		},
		"session-title": () =>
			void conversationTitles.set(agentOr404(c.id).id, c.title),
		"session-rekey": () =>
			broadcastEvent("sessionRekey", { from: c.from, to: c.to }),
		"session-notice": () => broadcastEvent("sessionNotice", c.notice),
		restore: () => {
			for (const m of [
				conversationTitles,
				codexPlans,
				transcriptHolds,
				transcriptQuiet,
				fileEdits,
			])
				m.clear();
			mockIntegrationsState.value = defaultMockIntegrations();
			resetChanges();
			resetGit();
			resetPrReview();
			seedObservatory();
			seedMockRooms();
			seedMockFlightDeck();
			seedMockHitlAndGuardrails();
			for (const a of rtAdded) {
				agents.splice(agents.indexOf(a), 1);
				agentById.delete(a.id);
			}
			rtAdded.clear();
			for (const [id, saved] of rtSaved) {
				const a = agentById.get(id);
				if (a)
					Object.assign(a, saved, {
						approval: saved.approval,
						attentionSummaryId: saved.attentionSummaryId,
						needs: saved.needs,
					});
			}
			rtSaved.clear();
		},
	};
	const fn = ops[c.action];
	if (!fn) throw badRequest("unknown action");
	fn();
	refreshAllStreams();
	return out;
}

const jsonPost = (
	app: Hono,
	routes: [string, (b: P, c: Context) => unknown][],
) => {
	for (const [path, fn] of routes)
		app.post(path, async (c) =>
			c.json((await fn((await jsonBody(c.req.raw)) as P, c)) ?? { ok: true }),
		);
};

export function mountEarlyBackdoorRoutes(app: Hono) {
	jsonPost(app, [
		[
			"/__mock/identity",
			(b) => {
				identityState.left = b.count;
				identityState.eventsOnly = b.eventsOnly === true;
				if (b.drop) for (const s of streams.values()) s.close?.();
			},
		],
		[
			"/__mock/faults",
			(b) => {
				const f = b as Partial<typeof faultsState>;
				faultsState.rules = f.rules ?? [];
				faultsState.echoMs = f.echoMs ?? 0;
				faultsState.echoHold = f.echoHold;
				if (!faultsState.rules.length && !faultsState.echoHold) {
					for (const h of holds.values()) h.release();
					holds.clear();
				}
			},
		],
		[
			"/__mock/release",
			({ hold }) => {
				holds.get(hold)?.release();
				holds.delete(hold);
			},
		],
	]);
	app.get("/__mock/transcript-frames", (c) => {
		const id = c.req.query("id") ?? "";
		return c.json({
			frames: transcriptFrames.get(id) ?? 0,
			watching: [...streams.values()].filter(
				(st) => st.push && st.sub.session === id,
			).length,
		});
	});
	app.get("/__mock/held", (c) =>
		c.json({ waiting: holds.get(c.req.query("hold") ?? "")?.waiting ?? 0 }),
	);
}

export function mountBackdoorRoutes(app: Hono, deps: BackdoorDeps) {
	jsonPost(app, [
		[
			"/__mock/prreview",
			(b) =>
				prReviewControl(
					agentByNameOr404(b.agent),
					b as Parameters<typeof prReviewControl>[1],
				),
		],
		[
			"/__mock/git",
			(b) =>
				gitControl(
					agentByNameOr404(b.agent),
					b as Parameters<typeof gitControl>[1],
				),
		],
		["/__mock/issue", (b) => issueControl(b)],
		["/__mock/diagnostics", (b) => mockDiagnostics(b)],
		["/__mock/usage", (b) => mockUsage(b)],
		["/__mock/realtime", (b) => realtime(b, deps)],
		[
			"/__mock/queue",
			(b: { reset?: boolean; agent?: string; items?: SeedItem[] }) => {
				if (b.reset) queueReset();
				let agentId: string | undefined;
				if (b.agent) {
					const a = subagentById(b.agent) ?? agentByNameOr404(b.agent);
					agentId = a.id;
					for (const item of b.items ?? []) enqueue(a.id, item);
				}
				refreshAllStreams();
				return { ok: true, agentId };
			},
		],
		[
			"/__mock/acting",
			async (b, c) => {
				await requireActing(
					c.req.raw,
					b.op,
					{
						...(b.agent ? { agent: b.agent } : {}),
						...(b.machine ? { machine: b.machine } : {}),
					},
					b.params ?? null,
					b.assertion,
				);
				return { ok: true, op: b.op };
			},
		],
		[
			"/__mock/file-edit",
			(b) => {
				if (!b?.agent || !b?.path || typeof b.content !== "string")
					throw badRequest("agent, path, content required");
				fileEdits.set(`${b.agent}\0${b.path}`, b.content);
				return { ok: true, hash: sha256(b.content) };
			},
		],
		[
			"/__mock/static",
			(b) => {
				web.root = b.root ? resolve(b.root) : STATIC;
				web.previous = ((b.previous as string[]) ?? []).map((p) => resolve(p));
				web.htmlDelayMs = b.htmlDelayMs ?? 0;
				web.build = b.webBuild ?? null;
			},
		],
	]);

	app.get("/__mock/commands", (c) => c.json(ranCommands));
	app.get("/__mock/client-errors", (c) => c.json(clientErrorState.log));
	app.post("/client-errors", async (c) => {
		const text = await c.req.text();
		const report =
			text.length <= CLIENT_ERROR_MAX_BYTES ? parseClientError(text) : null;
		if (!report) throw badRequest("not a load report");
		if (!clientErrorState.tracker.add(report))
			throw err(429, "rate_limited", "too many load reports");
		clientErrorState.log.push({
			report,
			beacon: c.req.header("x-pulsar") !== "1",
		});
		return new Response(null, { status: 204 });
	});
	app.post("/__mock/manage-agent-approval", async (c) => {
		const b = (await optBody(c.req.raw)) as {
			agent?: string;
			input?: Record<string, unknown>;
		};
		const a = rtTouch(
			b.agent
				? (agents.find((x) => x.id === b.agent || x.name === b.agent) ??
						FIX.auth)
				: FIX.auth,
		);
		const now = Date.now();
		const approval: W.Approval = {
			requestId: `apr_m1_${now.toString(36)}`,
			agentId: a.id,
			machine: a.machine,
			tool: "pulsar.manage_agent",
			input: b.input ?? {
				action: "fork",
				target: `agent:${FIX.codex.name}`,
				harness: "codex",
				worktree: true,
				copyEnv: true,
				prompt: "Verify edge cases on a fresh branch",
			},
			inputHash: `sha256:m1${now.toString(16)}`,
			cwd: a.project ? `~/Projects/${a.project}` : "~/Projects/apparish",
			branch: a.branch,
			createdAt: now,
			expiresAt: now + 10 * 60_000,
			state: "pending",
			sessionRules: [],
		};
		Object.assign(a, {
			status: "needs-you",
			needs: "approval",
			statusSince: now,
			approval,
		});
		refreshAllStreams();
		return c.json({ ok: true, agentId: a.id, requestId: approval.requestId });
	});
	for (const [path, fn] of [
		[
			"/__mock/client-errors",
			() => {
				clientErrorState.tracker = new ClientErrors();
				clientErrorState.log.length = 0;
			},
		],
		[
			"/__mock/session",
			(c: Context) => userSessions.issue(LOGIN, "e2e", deviceOf(c.req.raw)),
		],
		[
			"/__mock/reset-passkeys",
			() => {
				for (const k of passkeys.list()) passkeys.remove(k.id);
				for (const s of userSessions.list(LOGIN))
					userSessions.revoke(LOGIN, s.id);
				sessionMeta.clear();
			},
		],
		[
			"/__mock/restart",
			() => {
				bootState.id = `b${Date.now().toString(36)}${(++bootState.seq).toString(36)}`;
				for (const s of [...streams.values()]) s.close?.();
				streams.clear();
			},
		],
		["/__mock/rooms/reset", () => seedMockRooms()],
	] as [string, (c: Context) => unknown][])
		app.post(path, (c) => c.json(fn(c) ?? { ok: true }));
}
