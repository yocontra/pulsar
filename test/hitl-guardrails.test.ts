import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	SessionOptionsResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import { secretsDir } from "../src/paths.ts";
import type { Caller } from "../src/service/caller.ts";
import { GuardrailsService } from "../src/service/guardrails.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { registration, restoreEnv } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const OWNER = "me@example.com";

describe("M7 Universal HITL payloads & Command Guardrails", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("GuardrailsService matches prefix, contains, regex and enforces deny > confirm > allow precedence", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const guardrails = new GuardrailsService({ store });

		expect(() =>
			guardrails.add({ pattern: "[unclosed(", match: "regex", action: "deny" }),
		).toThrow(/Invalid guardrail regex/);

		guardrails.add({
			pattern: "git push",
			match: "prefix",
			action: "allow",
			reason: "Normal push permitted",
		});
		guardrails.add({
			pattern: "--force",
			match: "contains",
			action: "confirm",
			reason: "Needs explicit confirmation",
		});
		guardrails.add({
			pattern: "git\\s+push\\s+--force\\s+origin\\s+main",
			match: "regex",
			action: "deny",
			reason: "Main branch force-push forbidden",
		});

		expect(guardrails.evaluate("git push origin feat")?.action).toBe("allow");
		expect(guardrails.evaluate("git push --force origin feat")?.action).toBe(
			"confirm",
		);
		// deny overrides both confirm and allow rules
		expect(guardrails.evaluate("git push --force origin main")?.action).toBe(
			"deny",
		);
		expect(guardrails.evaluate("ls -la")).toBeNull();
	});

	test("Approvals auto-denies guardrail deny rules and forces single-use confirmation for confirm rules", async () => {
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			approvals: { answerable: () => true, timeoutMs: 5000 },
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});
		service.guardrails.add({
			pattern: "rm -rf /",
			match: "prefix",
			action: "deny",
			reason: "Dangerous deletion",
		});
		service.guardrails.add({
			pattern: "git push --force",
			match: "contains",
			action: "confirm",
			reason: "Rewrites history",
		});

		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: ac.signal,
			emit: () => {},
		};
		service.attach(caller);
		const agent = service.registerAgent(
			caller,
			registration({
				sessionId: "gr-test",
				name: "gr-agent",
				harness: "claude",
			}),
		);

		const denied = await service.approvals.request(caller, {
			sessionId: agent.sessionId!,
			promptId: "p1",
			tool: "Bash",
			input: { command: "rm -rf / tmp" },
			suggestions: [],
			cwd: agent.cwd,
			transcriptPath: null,
		});
		expect(denied).toMatchObject({
			behavior: "deny",
			message: expect.stringContaining("Blocked by Pulsar guardrail"),
		});
		const auditDeny = store.db
			.prepare("SELECT op, detail FROM audit WHERE op = 'guardrail.deny'")
			.all() as Array<{ op: string; detail: string }>;
		expect(auditDeny.length).toBe(1);

		// Confirm rule creates approval with guardrail metadata and NO sessionRules even though suggestions exist
		const pendingPromise = service.approvals.request(caller, {
			sessionId: agent.sessionId!,
			promptId: "p2",
			tool: "Bash",
			input: { command: "git push --force origin feat" },
			suggestions: [
				{
					type: "addRules",
					rules: [{ toolName: "Bash", ruleContent: "git push *" }],
				},
			],
			cwd: agent.cwd,
			transcriptPath: null,
		});
		await Bun.sleep(20);
		const cur = service.approvals.current(agent.id);
		expect(cur).not.toBeNull();
		expect(cur!.guardrail?.pattern).toBe("git push --force");
		expect(cur!.sessionRules).toBeNull();

		service.stop();
		expect(await pendingPromise).toBeNull();
	});

	test("Proactive HITL choices/visual/secret flow, zero-plaintext secret storage, wait unblock, and TTL cleanup", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-m7-home-"));
		dirs.push(home);
		const prevHome = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = home;
		cleanups.push(() => restoreEnv("PULSAR_HOME", prevHome));

		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: ac.signal,
			emit: () => {},
		};
		service.attach(caller);
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "hitl-1", name: "hitl-worker" }),
		);
		const ac2 = new AbortController();
		const caller2: Caller = {
			principal: { kind: "terminal" },
			closed: ac2.signal,
			emit: () => {},
		};
		service.attach(caller2);
		const peer = service.registerAgent(
			caller2,
			registration({ sessionId: "hitl-2", name: "other-agent" }),
		);

		// Reject secret requests sent to non-operator targets
		await expect(
			service.mailbox.send(agent, {
				to: `agent:${peer.id}`,
				body: "Give me key",
				priority: "normal",
				replyTo: null,
				expectReply: true,
				payload: { kind: "secret", name: "API_KEY" },
			}),
		).rejects.toThrow(/only be sent to operator/i);

		// Proactive HITL choices request works with no prior human message
		const choicesSend = await service.mailbox.send(agent, {
			to: "operator",
			body: "Which storage mode?",
			priority: "normal",
			replyTo: null,
			expectReply: true,
			payload: {
				kind: "choices",
				title: "Storage mode",
				options: [
					{ id: "wal", label: "SQLite WAL", recommended: true },
					{ id: "mem", label: "In-memory" },
				],
			},
		});
		expect(choicesSend.message.to).toBe("operator");

		const human = {
			kind: "human" as const,
			login: OWNER,
			name: "Operator",
			node: "mac",
		};
		const attn1 = service.app.attention(human);
		expect(attn1.items.some((i) => i.hitl?.kind === "choices")).toBe(true);

		// Answer choices HITL request via acting op and verify reply unblocks waiter
		const choicesHitl = service.hitl.list({ status: "pending" })[0]!;
		const waitChoices = service.mailbox.wait(caller, agent, {
			for: `reply:${choicesSend.message.id}`,
			timeoutSeconds: 5,
		}) as Promise<{ event: string; message?: { body: string } }>;
		await service.acting.run(
			{ ...human, verified: true },
			"hitl.respond",
			{},
			{ id: choicesHitl.id, choiceIds: ["wal"], text: "Use WAL" },
		);
		const resolvedChoices = await waitChoices;
		expect(resolvedChoices.event).toBe("reply");
		expect(resolvedChoices.message?.body).toContain("SQLite WAL");

		// Proactive secret request + passkey-gated release to 0600 file
		const secretSend = await service.mailbox.send(agent, {
			to: "operator",
			body: "Need sandbox secret",
			priority: "urgent",
			replyTo: null,
			expectReply: true,
			payload: {
				kind: "secret",
				name: "STRIPE_TEST_KEY",
				envVar: "STRIPE_TEST_KEY",
				reason: "Checkout E2E",
				ttlSec: 120,
			},
		});
		const secretHitl = service.hitl.list({ status: "pending" })[0]!;
		const waitSecret = service.mailbox.wait(caller, agent, {
			for: `reply:${secretSend.message.id}`,
			timeoutSeconds: 5,
		}) as Promise<{ event: string; message?: { body: string } }>;

		const SECRET_VAL = "sk_test_NEVER_STORE_IN_SQLITE_12345";
		const released = await service.releaseHitlSecretFromApp(
			human,
			secretHitl.id,
			SECRET_VAL,
		);
		expect(released.path.startsWith(secretsDir())).toBe(true);
		expect(existsSync(released.path)).toBe(true);
		expect(readFileSync(released.path, "utf8")).toBe(SECRET_VAL);
		if (process.platform !== "win32") {
			expect(statSync(released.path).mode & 0o777).toBe(0o600);
		}

		// Reply woken for agent contains file path and NEVER the plaintext secret
		const waitRes = await waitSecret;
		expect(waitRes.event).toBe("reply");
		expect(waitRes.message?.body).toContain(released.path);
		expect(waitRes.message?.body).not.toContain(SECRET_VAL);

		// SQLite database must contain ZERO copies of the secret plaintext
		const allMessages = JSON.stringify(
			store.db.prepare("SELECT body, payload_json FROM messages").all(),
		);
		const allHitl = JSON.stringify(
			store.db
				.prepare("SELECT body, payload_json, answer_json FROM hitl_requests")
				.all(),
		);
		const allAudit = JSON.stringify(
			store.db.prepare("SELECT detail FROM audit").all(),
		);
		expect(allMessages).not.toContain(SECRET_VAL);
		expect(allHitl).not.toContain(SECRET_VAL);
		expect(allAudit).not.toContain(SECRET_VAL);

		// Stopping service cleans up ephemeral secret files
		service.stop();
		await Bun.sleep(25);
		expect(existsSync(released.path)).toBe(false);
	});

	test("HTTP /hitl/:id/visual serves strict sandbox CSP and WebAuthn gates secret release and guardrails", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-m7-http-"));
		dirs.push(home);
		const prevHome = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = home;
		cleanups.push(() => restoreEnv("PULSAR_HOME", prevHome));

		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "studio"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await transport.listen();
		cleanups.push(async () => {
			await transport.close();
			service.stop();
			store.close();
		});

		const base = `http://127.0.0.1:${transport.port}`;
		const req = (path: string, init: RequestInit = {}) =>
			fetch(`${base}/api/v1${path}`, {
				...init,
				headers: {
					"X-Pulsar": "1",
					Origin: base,
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: ac.signal,
			emit: () => {},
		};
		service.attach(caller);
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "http-m7", name: "http-agent" }),
		);

		await service.mailbox.send(agent, {
			to: "operator",
			body: "Architecture graph",
			priority: "normal",
			replyTo: null,
			expectReply: true,
			payload: {
				kind: "visual",
				title: "Architecture",
				format: "markdown",
				content: "# Graph\n- Node **A**",
			},
		});
		const visualReq = service.hitl.list({ status: "pending" })[0]!;

		// Same-origin visual frame request succeeds without X-Pulsar and carries sandbox CSP
		const visualRes = await fetch(
			`${base}/api/v1/hitl/${encodeURIComponent(visualReq.id)}/visual`,
			{ headers: { "Sec-Fetch-Site": "same-origin", Origin: base } },
		);
		expect(visualRes.status).toBe(200);
		expect(visualRes.headers.get("content-security-policy")).toContain(
			"sandbox allow-scripts; default-src 'none'",
		);
		expect(await visualRes.text()).toContain("<strong>A</strong>");

		// Unauthenticated mutations return 401
		expect(
			(
				await req("/settings/guardrails", {
					method: "PUT",
					body: JSON.stringify({ rules: [] }),
				})
			).status,
		).toBe(401);

		await service.mailbox.send(agent, {
			to: "operator",
			body: "Secret please",
			priority: "urgent",
			replyTo: null,
			expectReply: true,
			payload: { kind: "secret", name: "HTTP_KEY" },
		});
		const secretReq = service.hitl.list({ status: "pending" })[0]!;
		expect(
			(
				await req(`/hitl/${encodeURIComponent(secretReq.id)}/secret`, {
					method: "POST",
					body: JSON.stringify({ value: "s3cr3t" }),
				})
			).status,
		).toBe(401);

		// Authenticate via WebAuthn SoftAuthenticator -> 200 and zero plaintext in audit
		const auth = new SoftAuthenticator({ origin: base, rpId: "localhost" });
		const regOpts = (await (
			await req("/passkeys/register/options", {
				method: "POST",
				body: JSON.stringify({ label: "M7Key" }),
			})
		).json()) as { options: unknown };
		await req("/passkeys/register/verify", {
			method: "POST",
			body: JSON.stringify({
				response: auth.register(regOpts.options as never),
			}),
		});
		const sessOpts = (await (
			await req("/session/options", {
				method: "POST",
				body: JSON.stringify({ device: "M7" }),
			})
		).json()) as SessionOptionsResponse;
		const sessVerify = (await (
			await req("/session/verify", {
				method: "POST",
				body: JSON.stringify({
					requestId: sessOpts.requestId,
					assertion: auth.assert(sessOpts.options as never),
				}),
			})
		).json()) as SessionVerifyResponse;
		const bearer = { Authorization: `Bearer ${sessVerify.token}` };

		const SECRET_HTTP = "http_secret_NEVER_LOGGED_987";
		const relRes = await req(
			`/hitl/${encodeURIComponent(secretReq.id)}/secret`,
			{
				method: "POST",
				headers: bearer,
				body: JSON.stringify({ value: SECRET_HTTP }),
			},
		);
		expect(relRes.status).toBe(200);
		const auditRows = JSON.stringify(
			store.db.prepare("SELECT op, detail FROM audit").all(),
		);
		expect(auditRows).toContain("secrets.release");
		expect(auditRows).not.toContain(SECRET_HTTP);

		const putGr = await req("/settings/guardrails", {
			method: "PUT",
			headers: bearer,
			body: JSON.stringify({
				rules: [
					{
						id: "gr_1",
						pattern: "rm -rf",
						match: "prefix",
						action: "deny",
						reason: "Blocked",
						enabled: true,
					},
				],
			}),
		});
		expect(putGr.status).toBe(200);
		expect(service.guardrails.list()).toHaveLength(1);
	});
});
