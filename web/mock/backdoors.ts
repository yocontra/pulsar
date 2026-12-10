import { resolve } from "node:path";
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
	type MockAgent,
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
	agentOr404,
	badRequest,
	bootState,
	clientErrorState,
	conversationTitles,
	faultsState,
	fileEdits,
	holds,
	identityState,
	json,
	jsonBody,
	LOGIN,
	notFound,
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
import { codexPlans, frame, refresh, streams, write } from "./sse.ts";
import { subagentById } from "./subagents.ts";
import { appendLine } from "./transcript.ts";
import { mockUsage } from "./usage.ts";

export interface BackdoorDeps {
	requireActing: (
		req: Request,
		op: string,
		target: { agent?: string; machine?: string },
		params: unknown,
		assertion: unknown,
	) => Promise<void>;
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
	/** A finished or failed turn the operator should hear about (`notify`). */
	| {
			action: "turn";
			id: string;
			kind: "finished" | "failed";
			summary?: TurnSummary;
	  }
	/** A plan usage limit warning (`limit`), as the daemon sends it. */
	| { action: "limit"; warning: LimitWarning }
	/** This node holds a push subscription for `endpoint` (no passkey ceremony in tests). */
	| { action: "push-subscription"; endpoint: string }
	| {
			action: "add-agent";
			name: string;
			machine?: string;
			project?: string;
			/** Random (weighted) when absent. */
			harness?: string;
	  }
	/** A permission prompt for `tool` (Bash when absent). */
	| { action: "needs-you"; id: string; tool?: string }
	/** An interaction of one kind (question, plan, confirm, select, input). */
	| { action: "interaction"; id: string; kind: string; summaryId?: string }
	| { action: "codex-plan-proposal"; id: string; planId: string; text: string }
	/** The agent's own screen answered its pending prompt first. */
	| { action: "answered-locally"; id: string }
	/**
	 * A prompt only the terminal can answer; `expired`: the app's time to
	 * answer its relayed Bash prompt ran out first.
	 */
	| { action: "terminal"; id: string; expired?: boolean }
	| {
			action: "transcript";
			id: string;
			text: string;
			/** Default "assistant"; "user" or "peer" (with `from`) for bubbles. */
			role?: "assistant" | "user" | "peer";
			from?: string;
	  }
	/**
	 * The agent's transcript page says no transcript was found (`missing`)
	 * until set to null, as the daemon does before a session file is written
	 * or located. `quiet: true` stops its live events (until `quiet: false`
	 * or `restore`), so only the not-found poll can show it.
	 */
	| {
			action: "transcript-missing";
			id: string;
			missing: "not_found" | "no_session" | "unsupported" | null;
			quiet?: boolean;
	  }
	/** The agent edits a file in its worktree (the diff viewer goes live). */
	| { action: "changes"; id: string; path: string; line: string }
	/**
	 * New session lines on this machine: token counts times `scale`, and a
	 * `usage` notice to every stream (as the daemon's scanner sends it).
	 */
	| { action: "usage"; scale?: number }
	/**
	 * The agent's git state moved (`set`, as `POST /__mock/git` takes it): a
	 * `git` notice to the streams watching its git status (`all`: to every
	 * stream, as a branch or PR change goes).
	 */
	| {
			action: "git";
			id: string;
			set?: Parameters<typeof gitControl>[1]["set"];
			all?: boolean;
	  }
	/**
	 * A machine joined, left or changed version: a `machines` notice to every
	 * stream; `problem` is what this machine's next doctor run finds.
	 */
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

/** What realtime changes touched, so `restore` puts the fixtures back. */
const rtSaved = new Map<string, MockAgent>();
const rtAdded = new Set<MockAgent>();
function rtTouch(a: MockAgent) {
	if (!rtSaved.has(a.id) && !rtAdded.has(a))
		rtSaved.set(a.id, {
			...a,
			approval: a.approval ? { ...a.approval } : undefined,
		});
	return a;
}

/** Applies one change and pushes what it changed to every open stream now. */
function realtime(raw: unknown, deps: BackdoorDeps) {
	const c = raw as RealtimeChange;
	const now = Date.now();
	let out: Record<string, unknown> = { ok: true };
	switch (c.action) {
		case "controls": {
			rtTouch(agentOr404(c.id)).controlsRevision = c.revision;
			break;
		}
		case "status": {
			const a = rtTouch(agentOr404(c.id));
			a.status = c.status;
			a.needs = undefined;
			a.approval = undefined;
			a.statusSince = now;
			a.lastActive = now;
			// Keep it where the test put it (no random churn).
			a.fixed = true;
			break;
		}
		case "turn": {
			const a = agentOr404(c.id);
			// The daemon's text (src/service/push-copy.ts), as the toast shows it.
			const { title, body } = turnNotice(
				c.kind,
				a.id,
				{ name: a.name, project: a.project ?? null, machine: null },
				"",
				c.summary,
				now,
			);
			const n = { kind: c.kind, agentId: a.id, at: now, title, body };
			for (const s of streams.values()) s.push?.(frame(s, "notify", n));
			// The token a push would carry (sw.js resolves it on tap).
			const ref = `ref-${turnRefs.size + 1}`;
			turnRefs.set(ref, a.id);
			out = { ok: true, ref };
			break;
		}
		case "limit": {
			for (const s of streams.values()) s.push?.(frame(s, "limit", c.warning));
			break;
		}
		case "push-subscription": {
			deps.pushPrefs.set(c.endpoint, deps.pushPrefs.get(c.endpoint) ?? {});
			break;
		}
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
				// The worktree moved: its git status watchers hear it too.
				if (s.push && s.sub.git?.includes(a.id))
					write(s, "git", { agentId: a.id });
			}
			out = { ok: true };
			break;
		}
		case "usage": {
			if (c.scale !== undefined) mockUsage({ scale: c.scale });
			for (const s of streams.values())
				if (s.push) write(s, "usage", { at: now });
			break;
		}
		case "git": {
			const a = agentOr404(c.id);
			if (c.set) gitControl(a, { set: c.set });
			for (const s of streams.values())
				if (s.push && (c.all || s.sub.git?.includes(a.id)))
					write(s, "git", { agentId: a.id });
			break;
		}
		case "machines": {
			if (c.problem !== undefined) mockDiagnostics({ problem: c.problem });
			for (const s of streams.values())
				if (s.push) write(s, "machines", { at: now });
			break;
		}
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
			for (const stream of streams.values())
				write(stream, "sessionRekey", { from: c.from, to: c.to });
			break;
		case "session-notice":
			// Simulate notices already in flight during a session switch.
			for (const stream of streams.values())
				write(stream, "sessionNotice", c.notice);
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
	for (const s of streams.values()) if (s.push) refresh(s);
	return out;
}

export async function handleBackdoorRoutes(ctx: {
	req: Request;
	path: string;
	q: URLSearchParams;
	GET: boolean;
	POST: boolean;
	deps: BackdoorDeps;
}): Promise<Response | null> {
	const { req, path, q, GET, POST, deps } = ctx;
	if (POST && path === "/__mock/identity") {
		const b = (await jsonBody(req)) as {
			count: number;
			eventsOnly?: boolean;
			drop?: boolean;
		};
		identityState.left = b.count;
		identityState.eventsOnly = b.eventsOnly === true;
		if (b.drop) for (const s of streams.values()) s.close?.();
		return json({ ok: true });
	}
	if (POST && path === "/__mock/faults") {
		const b = (await jsonBody(req)) as Partial<typeof faultsState>;
		faultsState.rules = b.rules ?? [];
		faultsState.echoMs = b.echoMs ?? 0;
		faultsState.echoHold = b.echoHold;
		// Clearing the rules lets every held request and echo go.
		if (!faultsState.rules.length && !faultsState.echoHold) {
			for (const h of holds.values()) h.release();
			holds.clear();
		}
		return json({ ok: true });
	}
	if (POST && path === "/__mock/release") {
		const b = (await jsonBody(req)) as { hold: string };
		holds.get(b.hold)?.release();
		holds.delete(b.hold);
		return json({ ok: true });
	}
	// Mock only: live transcript frames an agent's viewers were sent, and
	// how many open streams follow it.
	if (GET && path === "/__mock/transcript-frames")
		return json({
			frames: transcriptFrames.get(q.get("id") ?? "") ?? 0,
			// Open streams following it (the app's query is then covered).
			watching: [...streams.values()].filter(
				(st) => st.push && st.sub.session === q.get("id"),
			).length,
		});
	if (GET && path === "/__mock/held")
		return json({ waiting: holds.get(q.get("hold") ?? "")?.waiting ?? 0 });
	if (POST && path === "/__mock/prreview") {
		const b = (await jsonBody(req)) as { agent: string } & Parameters<
			typeof prReviewControl
		>[1];
		const named = agents.filter((x) => x.name === b.agent);
		const a = named.find((x) => x.fixed) ?? named[0];
		if (!a) throw notFound(`no agent ${b.agent}`);
		return json(prReviewControl(a, b));
	}
	if (GET && path === "/__mock/commands") return json(ranCommands);
	// The issue card (web/mock/issues.ts); an address stands for a remote agent.
	if (POST && path === "/__mock/issue")
		return json(issueControl((await jsonBody(req)) as { mode?: unknown }));
	// Mock only: change an agent's git state, or fail its next action.
	if (POST && path === "/__mock/git") {
		const b = (await jsonBody(req)) as { agent: string } & Parameters<
			typeof gitControl
		>[1];
		// By name; a fixed fixture first (random agents can share a name).
		const named = agents.filter((x) => x.name === b.agent);
		const a = named.find((x) => x.fixed) ?? named[0];
		if (!a) throw notFound(`no agent ${b.agent}`);
		return json(gitControl(a, b));
	}
	if (POST && path === "/__mock/queue") {
		const b = (await jsonBody(req)) as {
			reset?: boolean;
			agent?: string;
			items?: SeedItem[];
		};
		if (b.reset) queueReset();
		let agentId: string | undefined;
		if (b.agent) {
			const named = agents.filter((x) => x.name === b.agent);
			const a = subagentById(b.agent) ?? named.find((x) => x.fixed) ?? named[0];
			if (!a) throw notFound(`no agent ${b.agent}`);
			agentId = a.id;
			for (const item of b.items ?? []) enqueue(a.id, item);
		}
		for (const st of streams.values()) if (st.push) refresh(st);
		return json({ ok: true, agentId });
	}
	// Mock only: a stand-in acting op (the web client's api.acting flow).
	if (POST && path === "/__mock/acting") {
		const b = (await jsonBody(req)) as {
			op: string;
			agent?: string;
			machine?: string;
			params?: unknown;
			assertion?: unknown;
		};
		await deps.requireActing(
			req,
			b.op,
			{
				...(b.agent ? { agent: b.agent } : {}),
				...(b.machine ? { machine: b.machine } : {}),
			},
			b.params ?? null,
			b.assertion,
		);
		return json({ ok: true, op: b.op });
	}
	// App load reports (as src/transport/http.ts): kept for doctor's note
	// and for the tests (`GET /__mock/client-errors`, `{reset}` clears).
	if (POST && path === "/client-errors") {
		const text = await req.text();
		const report =
			text.length <= CLIENT_ERROR_MAX_BYTES ? parseClientError(text) : null;
		if (!report) throw badRequest("not a load report");
		if (!clientErrorState.tracker.add(report))
			throw new ApiError(429, "rate_limited", "too many load reports");
		clientErrorState.log.push({
			report,
			beacon: req.headers.get("x-pulsar") !== "1",
		});
		return new Response(null, { status: 204 });
	}
	if (GET && path === "/__mock/client-errors")
		return json(clientErrorState.log);
	if (POST && path === "/__mock/client-errors") {
		clientErrorState.tracker = new ClientErrors();
		clientErrorState.log.length = 0;
		return json({ ok: true });
	}
	if (POST && path === "/__mock/diagnostics")
		return json(
			mockDiagnostics(
				(await jsonBody(req)) as Parameters<typeof mockDiagnostics>[0],
			),
		);
	if (POST && path === "/__mock/usage")
		return json(
			mockUsage((await jsonBody(req)) as Parameters<typeof mockUsage>[0]),
		);
	if (POST && path === "/__mock/manage-agent-approval") {
		const b = (await jsonBody(req).catch(() => ({}))) as {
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
		a.status = "needs-you";
		a.needs = "approval";
		a.statusSince = now;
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
		a.approval = approval;
		for (const st of streams.values()) if (st.push) refresh(st);
		return json({ ok: true, agentId: a.id, requestId: approval.requestId });
	}
	if (POST && path === "/__mock/realtime")
		return json(realtime(await jsonBody(req), deps));
	if (POST && path === "/__mock/file-edit") {
		const b = (await jsonBody(req)) as {
			agent?: string;
			path?: string;
			content?: string;
		};
		if (!b?.agent || !b?.path || typeof b.content !== "string")
			throw badRequest("agent, path, content required");
		fileEdits.set(`${b.agent}\0${b.path}`, b.content);
		return json({ ok: true, hash: sha256(b.content) });
	}
	// Mock only: forget every passkey and passkey session (test isolation).
	// Mock only: a passkey session without WebAuthn, for WebKit tests (no
	// virtual authenticator there); the test hands the token to the app.
	if (POST && path === "/__mock/session")
		return json(deps.userSessions.issue(LOGIN, "e2e", deps.deviceOf(req)));
	if (POST && path === "/__mock/reset-passkeys") {
		for (const k of deps.passkeys.list()) deps.passkeys.remove(k.id);
		for (const s of deps.userSessions.list(LOGIN))
			deps.userSessions.revoke(LOGIN, s.id);
		deps.sessionMeta.clear();
		return json({ ok: true });
	}
	// Mock only: serve the app from another folder (a staged deploy) and/or
	// hold every HTML response (a slow network), for the service worker tests.
	// `webBuild` overrides the build /hello reports: "none" for an older
	// daemon (no build id), omitted for the served index.html's own.
	// `previous`: older builds' folders, whose app files the daemon still
	// serves (src/transport/static.ts).
	if (POST && path === "/__mock/static") {
		const body = (await jsonBody(req)) as {
			root?: string;
			htmlDelayMs?: number;
			webBuild?: string;
			previous?: string[];
		};
		web.root = body.root ? resolve(body.root) : STATIC;
		web.previous = (body.previous ?? []).map((p) => resolve(p));
		web.htmlDelayMs = body.htmlDelayMs ?? 0;
		web.build = body.webBuild ?? null;
		return json({ ok: true });
	}
	// Mock only: a daemon restart as the app sees it: every event stream
	// ends, and the next one comes from a new boot.
	if (POST && path === "/__mock/restart") {
		bootState.id = `b${Date.now().toString(36)}${(++bootState.seq).toString(36)}`;
		for (const s of [...streams.values()]) s.close?.();
		streams.clear();
		return json({ ok: true });
	}
	if (POST && path === "/__mock/rooms/reset") {
		seedMockRooms();
		return json({ ok: true });
	}
	if (POST && path === "/__mock/flightdeck/reset") {
		seedMockFlightDeck();
		return json({ ok: true });
	}
	return null;
}
