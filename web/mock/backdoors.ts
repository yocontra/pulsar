import { resolve } from "node:path";
import type { Hono } from "hono";
import { ClientErrors } from "../../src/diagnostics/client-errors.ts";
import {
	CLIENT_ERROR_MAX_BYTES,
	parseClientError,
} from "../../src/diagnostics/client-errors-schema.ts";
import type {
	Approval,
	LimitWarning,
	ReceiptState,
	ServerEvents,
	TurnSummary,
} from "../../src/http/wire.ts";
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
	ApiError,
	agentByNameOr404,
	agentOr404,
	badRequest,
	bootState,
	clientErrorState,
	conversationTitles,
	faultsState,
	fileEdits,
	holds,
	identityState,
	jsonBody,
	LOGIN,
	notFound,
	type RequireActing,
	rtAdded,
	rtSaved,
	rtTouch,
	STATIC,
	sha256,
	transcriptFrames,
	transcriptHolds,
	transcriptQuiet,
	turnRefs,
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

interface BackdoorDeps {
	requireActing: RequireActing;
	deviceOf: (req: Request) => {
		node: string;
		nodeId: string;
		pulsarNode: boolean;
		name?: string;
	};
	passkeys: { list: () => { id: string }[]; remove: (id: string) => boolean };
	userSessions: {
		issue: (
			login: string,
			device: string,
			where: { node: string; nodeId: string; pulsarNode: boolean },
		) => unknown;
		list: (login: string) => { id: string }[];
		revoke: (login: string, id: string) => void;
	};
	sessionMeta: Map<string, string>;
	pushPrefs: Map<string, Record<string, unknown>>;
	pushApproval: (a: Approval) => void;
	sent: Map<
		string,
		{
			message: { id: string };
			receipts: Map<
				string,
				{
					state: ReceiptState;
					detail: string | null;
					updatedAt: number;
					reply?: string;
				}
			>;
			plan: Map<string, unknown[]>;
		}
	>;
}

type RealtimeChange =
	| { action: "status"; id: string; status: "busy" | "idle" }
	| {
			action: "turn";
			id: string;
			kind: "finished" | "failed";
			summary?: TurnSummary;
	  }
	| { action: "limit"; warning: LimitWarning }
	| { action: "push-subscription"; endpoint: string }
	| {
			action: "add-agent";
			name: string;
			machine?: string;
			project?: string;
			harness?: string;
	  }
	| { action: "needs-you"; id: string; tool?: string }
	| { action: "interaction"; id: string; kind: string; summaryId?: string }
	| { action: "codex-plan-proposal"; id: string; planId: string; text: string }
	| { action: "answered-locally"; id: string }
	| { action: "terminal"; id: string; expired?: boolean }
	| {
			action: "transcript";
			id: string;
			text: string;
			role?: "assistant" | "user" | "peer";
			from?: string;
	  }
	| {
			action: "transcript-missing";
			id: string;
			missing: "not_found" | "no_session" | "unsupported" | null;
			quiet?: boolean;
	  }
	| { action: "changes"; id: string; path: string; line: string }
	| { action: "usage"; scale?: number }
	| {
			action: "git";
			id: string;
			set?: Parameters<typeof gitControl>[1]["set"];
			all?: boolean;
	  }
	| { action: "machines"; problem?: string | null }
	| {
			action: "receipt";
			state: ReceiptState;
			detail?: string;
			reply?: string;
			messageId?: string;
	  }
	| { action: "controls"; id: string; revision?: string }
	| { action: "session-title"; id: string; title: string | null }
	| { action: "session-rekey"; from: string; to: string }
	| { action: "session-notice"; notice: ServerEvents["sessionNotice"] }
	| { action: "restore" };

function realtime(raw: unknown, deps: BackdoorDeps) {
	const c = raw as RealtimeChange;
	const now = Date.now();
	let out: Record<string, unknown> = { ok: true };
	switch (c.action) {
		case "controls":
			rtTouch(agentOr404(c.id)).controlsRevision = c.revision;
			break;
		case "status": {
			const a = rtTouch(agentOr404(c.id));
			a.status = c.status;
			a.needs = undefined;
			a.approval = undefined;
			a.statusSince = now;
			a.lastActive = now;
			a.fixed = true;
			break;
		}
		case "turn": {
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
			break;
		}
		case "limit":
			broadcastEvent("limit", c.warning);
			break;
		case "push-subscription":
			deps.pushPrefs.set(c.endpoint, deps.pushPrefs.get(c.endpoint) ?? {});
			break;
		case "add-agent": {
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
			break;
		}
		case "needs-you": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "approval";
			a.approval = makeApproval(a, c.tool ?? "Bash");
			a.statusSince = now;
			a.fixed = true;
			break;
		}
		case "interaction": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "approval";
			a.approval = makeInteraction(a, c.kind);
			a.attentionSummaryId = c.summaryId;
			a.statusSince = now;
			a.fixed = true;
			out = { ok: true, requestId: a.approval.requestId };
			break;
		}
		case "codex-plan-proposal":
			codexPlans.set(agentOr404(c.id).id, { id: c.planId, text: c.text });
			break;
		case "terminal": {
			const a = rtTouch(agentOr404(c.id));
			a.status = "needs-you";
			a.needs = "terminal";
			a.approval = undefined;
			a.expiredApproval = c.expired
				? {
						...makeApproval(a, "Bash"),
						createdAt: now - 540_000,
						expiresAt: now,
						state: "expired",
						outcome: "Expired: the agent's own prompt decides",
					}
				: undefined;
			a.statusSince = now;
			a.fixed = true;
			break;
		}
		case "answered-locally": {
			const a = rtTouch(agentOr404(c.id));
			if (!a.approval) throw notFound("no pending prompt");
			const t = new Date().toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
			});
			a.approval = {
				...a.approval,
				state: "answered-locally",
				outcome: `Answered on ${a.machine} · ${t}`,
			};
			a.needs = undefined;
			a.status = "busy";
			deps.pushApproval(a.approval);
			break;
		}
		case "transcript": {
			const a = agentOr404(c.id);
			const e = appendLine(a, c.text, c.role, c.from ? { from: c.from } : {});
			for (const s of streams.values())
				if (s.push && s.sub.session === a.id)
					write(s, "transcript", { agent: a.id, events: [e] });
			out = { ok: true, event: e.id };
			break;
		}
		case "transcript-missing": {
			const a = agentOr404(c.id);
			if (c.missing === null) transcriptHolds.delete(a.id);
			else transcriptHolds.set(a.id, c.missing);
			if (c.quiet === true) transcriptQuiet.add(a.id);
			else if (c.quiet === false) transcriptQuiet.delete(a.id);
			break;
		}
		case "changes": {
			const a = agentOr404(c.id);
			if (!editChanges(a, c.path, c.line)) throw notFound("no repo");
			for (const s of streams.values()) {
				const w = s.sub.changes;
				if (s.push && w?.agent === a.id)
					write(s, "changes", changesSummary(a, w.mode));
				if (s.push && s.sub.git?.includes(a.id))
					write(s, "git", { agentId: a.id });
			}
			break;
		}
		case "usage":
			if (c.scale !== undefined) mockUsage({ scale: c.scale });
			broadcastEvent("usage", { at: now });
			break;
		case "git": {
			const a = agentOr404(c.id);
			if (c.set) gitControl(a, { set: c.set });
			for (const s of streams.values())
				if (s.push && (c.all || s.sub.git?.includes(a.id)))
					write(s, "git", { agentId: a.id });
			break;
		}
		case "machines":
			if (c.problem !== undefined) mockDiagnostics({ problem: c.problem });
			broadcastEvent("machines", { at: now });
			break;
		case "receipt": {
			const s = c.messageId
				? deps.sent.get(c.messageId)
				: [...deps.sent.values()].at(-1);
			if (!s) throw notFound("no sent message");
			for (const [agentId, r] of s.receipts) {
				s.plan.set(agentId, []);
				r.state = c.state;
				r.detail = c.detail ?? null;
				r.updatedAt = now;
				if (c.reply) r.reply = c.reply;
			}
			out = { ok: true, messageId: s.message.id };
			break;
		}
		case "session-title":
			conversationTitles.set(agentOr404(c.id).id, c.title);
			break;
		case "session-rekey":
			broadcastEvent("sessionRekey", { from: c.from, to: c.to });
			break;
		case "session-notice":
			broadcastEvent("sessionNotice", c.notice);
			break;
		case "restore": {
			conversationTitles.clear();
			codexPlans.clear();
			transcriptHolds.clear();
			transcriptQuiet.clear();
			fileEdits.clear();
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
			break;
		}
		default:
			throw badRequest("unknown action");
	}
	refreshAllStreams();
	return out;
}

export function mountEarlyBackdoorRoutes(app: Hono) {
	app.post("/__mock/identity", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			count: number;
			eventsOnly?: boolean;
			drop?: boolean;
		};
		identityState.left = b.count;
		identityState.eventsOnly = b.eventsOnly === true;
		if (b.drop) for (const s of streams.values()) s.close?.();
		return c.json({ ok: true });
	});

	app.post("/__mock/faults", async (c) => {
		const b = (await jsonBody(c.req.raw)) as Partial<typeof faultsState>;
		faultsState.rules = b.rules ?? [];
		faultsState.echoMs = b.echoMs ?? 0;
		faultsState.echoHold = b.echoHold;
		if (!faultsState.rules.length && !faultsState.echoHold) {
			for (const h of holds.values()) h.release();
			holds.clear();
		}
		return c.json({ ok: true });
	});

	app.post("/__mock/release", async (c) => {
		const b = (await jsonBody(c.req.raw)) as { hold: string };
		holds.get(b.hold)?.release();
		holds.delete(b.hold);
		return c.json({ ok: true });
	});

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
	app.post("/__mock/prreview", async (c) => {
		const b = (await jsonBody(c.req.raw)) as { agent: string } & Parameters<
			typeof prReviewControl
		>[1];
		return c.json(prReviewControl(agentByNameOr404(b.agent), b));
	});

	app.get("/__mock/commands", (c) => c.json(ranCommands));

	app.post("/__mock/issue", async (c) =>
		c.json(issueControl((await jsonBody(c.req.raw)) as { mode?: unknown })),
	);

	app.post("/__mock/git", async (c) => {
		const b = (await jsonBody(c.req.raw)) as { agent: string } & Parameters<
			typeof gitControl
		>[1];
		return c.json(gitControl(agentByNameOr404(b.agent), b));
	});

	app.post("/__mock/queue", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			reset?: boolean;
			agent?: string;
			items?: SeedItem[];
		};
		if (b.reset) queueReset();
		let agentId: string | undefined;
		if (b.agent) {
			const a = subagentById(b.agent) ?? agentByNameOr404(b.agent);
			agentId = a.id;
			for (const item of b.items ?? []) enqueue(a.id, item);
		}
		refreshAllStreams();
		return c.json({ ok: true, agentId });
	});

	app.post("/__mock/acting", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			op: string;
			agent?: string;
			machine?: string;
			params?: unknown;
			assertion?: unknown;
		};
		await deps.requireActing(
			c.req.raw,
			b.op,
			{
				...(b.agent ? { agent: b.agent } : {}),
				...(b.machine ? { machine: b.machine } : {}),
			},
			b.params ?? null,
			b.assertion,
		);
		return c.json({ ok: true, op: b.op });
	});

	app.post("/client-errors", async (c) => {
		const text = await c.req.text();
		const report =
			text.length <= CLIENT_ERROR_MAX_BYTES ? parseClientError(text) : null;
		if (!report) throw badRequest("not a load report");
		if (!clientErrorState.tracker.add(report))
			throw new ApiError(429, "rate_limited", "too many load reports");
		clientErrorState.log.push({
			report,
			beacon: c.req.header("x-pulsar") !== "1",
		});
		return new Response(null, { status: 204 });
	});

	app.get("/__mock/client-errors", (c) => c.json(clientErrorState.log));

	app.post("/__mock/client-errors", (c) => {
		clientErrorState.tracker = new ClientErrors();
		clientErrorState.log.length = 0;
		return c.json({ ok: true });
	});

	app.post("/__mock/diagnostics", async (c) =>
		c.json(
			mockDiagnostics(
				(await jsonBody(c.req.raw)) as Parameters<typeof mockDiagnostics>[0],
			),
		),
	);

	app.post("/__mock/usage", async (c) =>
		c.json(
			mockUsage((await jsonBody(c.req.raw)) as Parameters<typeof mockUsage>[0]),
		),
	);

	app.post("/__mock/manage-agent-approval", async (c) => {
		const b = (await jsonBody(c.req.raw).catch(() => ({}))) as {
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
		const approval: Approval = {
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
		a.status = "needs-you";
		a.needs = "approval";
		a.statusSince = now;
		a.approval = approval;
		refreshAllStreams();
		return c.json({ ok: true, agentId: a.id, requestId: approval.requestId });
	});

	app.post("/__mock/realtime", async (c) =>
		c.json(realtime(await jsonBody(c.req.raw), deps)),
	);

	app.post("/__mock/file-edit", async (c) => {
		const b = (await jsonBody(c.req.raw)) as {
			agent?: string;
			path?: string;
			content?: string;
		};
		if (!b?.agent || !b?.path || typeof b.content !== "string")
			throw badRequest("agent, path, content required");
		fileEdits.set(`${b.agent}\0${b.path}`, b.content);
		return c.json({ ok: true, hash: sha256(b.content) });
	});

	app.post("/__mock/session", (c) =>
		c.json(deps.userSessions.issue(LOGIN, "e2e", deps.deviceOf(c.req.raw))),
	);

	app.post("/__mock/reset-passkeys", (c) => {
		for (const k of deps.passkeys.list()) deps.passkeys.remove(k.id);
		for (const s of deps.userSessions.list(LOGIN))
			deps.userSessions.revoke(LOGIN, s.id);
		deps.sessionMeta.clear();
		return c.json({ ok: true });
	});

	app.post("/__mock/static", async (c) => {
		const body = (await jsonBody(c.req.raw)) as {
			root?: string;
			htmlDelayMs?: number;
			webBuild?: string;
			previous?: string[];
		};
		web.root = body.root ? resolve(body.root) : STATIC;
		web.previous = (body.previous ?? []).map((p) => resolve(p));
		web.htmlDelayMs = body.htmlDelayMs ?? 0;
		web.build = body.webBuild ?? null;
		return c.json({ ok: true });
	});

	app.post("/__mock/restart", (c) => {
		bootState.id = `b${Date.now().toString(36)}${(++bootState.seq).toString(36)}`;
		for (const s of [...streams.values()]) s.close?.();
		streams.clear();
		return c.json({ ok: true });
	});

	app.post("/__mock/rooms/reset", (c) => {
		seedMockRooms();
		return c.json({ ok: true });
	});
}
