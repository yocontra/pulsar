import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { secretsDir } from "../src/paths.ts";
import { HitlService } from "../src/service/hitl.ts";
import { respondHitlFromApp } from "../src/service/rpc/manage.ts";
import { Store } from "../src/store.ts";
import { until, withEnv, withTempDir } from "./helpers.ts";
import {
	createHttpRig,
	createServiceRig,
	DEFAULT_OWNER as OWNER,
} from "./http-harness.ts";

describe("Universal HITL payloads & Command Guardrails", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
	});

	test("GuardrailsService precedence & Approvals auto-deny / confirm", async () => {
		const rig = createServiceRig({
			service: { approvals: { answerable: () => true, timeoutMs: 5000 } },
		});
		cleanups.push(rig.close);
		const g = rig.service.guardrails;
		expect(() =>
			g.add({ pattern: "[unclosed(", match: "regex", action: "deny" }),
		).toThrow(/Invalid guardrail regex/);
		expect(() =>
			g.add({ pattern: "git push", action: "allow" as never }),
		).toThrow(/use deny or confirm/);
		g.add({
			pattern: "git push --force",
			match: "contains",
			action: "confirm",
			reason: "Rewrites",
		});
		g.add({
			pattern: "git\\s+push\\s+--force\\s+origin\\s+main",
			match: "regex",
			action: "deny",
			reason: "Main",
		});
		g.add({
			pattern: "rm -rf /",
			match: "prefix",
			action: "deny",
			reason: "Dangerous",
		});
		expect([
			g.evaluate("git push origin feat"),
			g.evaluate("git push --force origin feat")?.action,
			g.evaluate("git push --force origin main")?.action,
			g.evaluate("ls -la"),
		]).toEqual([null, "confirm", "deny", null]);
		// An "allow" rule of an older version must not start to ask.
		rig.store.db.exec(
			"INSERT INTO command_rules SELECT 'old', 'git status', 'prefix', 'allow', reason, enabled, created_at, updated_at FROM command_rules LIMIT 1",
		);
		expect(g.evaluate("git status")).toBeNull();
		expect(g.list().map((r) => r.id)).not.toContain("old");

		const { caller, agent } = rig.attachExtension(
			{ sessionId: "gr-test", name: "gr-agent", harness: "claude" },
			() => {},
		);
		const ask = (
			promptId: string,
			command: string,
			suggestions: unknown[] = [],
		) =>
			rig.service.approvals.request(caller, {
				sessionId: agent.sessionId!,
				promptId,
				tool: "Bash",
				input: { command },
				suggestions,
				cwd: agent.cwd,
				transcriptPath: null,
			});
		expect(await ask("p1", "rm -rf / tmp")).toMatchObject({
			behavior: "deny",
			message: expect.stringContaining("Blocked by Pulsar guardrail"),
		});
		expect(
			rig.store.db
				.prepare("SELECT op FROM audit WHERE op = 'guardrail.deny'")
				.all(),
		).toHaveLength(1);

		const pendingP = ask("p2", "git push --force origin feat", [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "git push *" }],
			},
		]);
		await Bun.sleep(20);
		const cur = rig.service.approvals.current(agent.id);
		expect(cur?.guardrail?.pattern).toBe("git push --force");
		expect(cur?.sessionRules).toBeNull();
		rig.service.stop();
		expect(await pendingP).toBeNull();
	});

	test("a deny rule for a command blocks the repo script that runs it", () =>
		withTempDir("pulsar-scripts-", async (dir) => {
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					packageManager: "npm@10.0.0",
					scripts: { deploy: "echo deployed", wipe: "rm -rf dist", ok: "true" },
				}),
			);
			writeFileSync(join(dir, "Makefile"), "clean:\n\t@true\n");
			const rig = createServiceRig();
			cleanups.push(rig.close);
			for (const pattern of ["npm run deploy", "rm -rf", "make clean"])
				rig.service.guardrails.add({
					pattern,
					match: "prefix",
					action: "deny",
				});
			for (const id of ["pkg:deploy", "pkg:wipe", "make:clean"])
				await expect(rig.service.execRepoScript(dir, id)).rejects.toThrow(
					/Blocked by Pulsar guardrail/,
				);
			await expect(
				rig.service.execRepoScript(dir, "pkg:missing"),
			).rejects.toThrow(/was not found/);
			expect((await rig.service.execRepoScript(dir, "pkg:ok")).exitCode).toBe(
				0,
			);
		}));

	test("a question to the operator leaves a withdrawn message withdrawn", async () => {
		const rig = createServiceRig();
		cleanups.push(rig.close);
		const { service, store } = rig;
		const { agent } = rig.attachExtension(
			{ sessionId: "asker", name: "asker" },
			() => {},
		);
		const user = service.registry.user("op@example.com", "studio", true);
		const { message } = await service.mailbox.send(user, {
			to: `agent:${agent.id}`,
			body: "Start",
			priority: "normal",
			replyTo: null,
			expectReply: true,
		});
		store.setReceipt({
			...store.receipt(message.id, agent.id)!,
			state: "withdrawn",
		});
		await service.mailbox.send(agent, {
			to: "operator",
			body: "Which storage?",
			priority: "normal",
			replyTo: null,
			expectReply: true,
			payload: { kind: "choices", options: [{ id: "wal", label: "WAL" }] },
		});
		expect(store.receipt(message.id, agent.id)?.state).toBe("withdrawn");
	});

	test("a refused secret release leaves no secret file", () =>
		withTempDir("pulsar-secrets-", (home) =>
			withEnv({ PULSAR_HOME: home }, async () => {
				const rig = createServiceRig();
				cleanups.push(rig.close);
				const { service } = rig;
				const { agent } = rig.attachExtension(
					{ sessionId: "secret-asker", name: "secret-asker" },
					() => {},
				);
				const ask = () =>
					service.hitl.createRequest({
						messageId: "m_none",
						agentId: agent.id,
						agentName: agent.name,
						body: "Key?",
						payload: { kind: "secret", name: "API_KEY" },
					}).id;
				const human = {
					kind: "human" as const,
					login: OWNER,
					name: "Operator",
					node: "mac",
				};
				const release = (id: string) =>
					service.releaseHitlSecretFromApp(human, id, "hunter2");
				const files = () =>
					existsSync(secretsDir()) ? readdirSync(secretsDir()) : [];
				const closed = ask();
				service.hitl.resolve(closed, "dismissed", null);
				await expect(release(closed)).rejects.toThrow(/already dismissed/);
				expect(files()).toEqual([]);

				const raced = ask();
				const both = await Promise.allSettled([release(raced), release(raced)]);
				expect(both.map((r) => r.status).sort()).toEqual([
					"fulfilled",
					"rejected",
				]);
				await until(() => files().length === 1);

				const open = ask();
				service.registry.markGone(service.registry.get(agent.id)!);
				await expect(release(open)).rejects.toThrow(/stays open/);
				expect(files()).toHaveLength(1);
			}),
		));

	test("a restart keeps the expiry of a released secret file", () =>
		withTempDir("pulsar-secrets-", (home) =>
			withEnv({ PULSAR_HOME: home }, async () => {
				const store = new Store(":memory:");
				cleanups.push(() => store.close());
				let now = Date.now();
				const service = () => new HitlService({ store, now: () => now });
				const crashed = service();
				cleanups.push(() => crashed.stop());
				const short = await crashed.releaseSecretToFile("one", 60);
				const long = await crashed.releaseSecretToFile("two", 300);
				now += 299_900;
				const restarted = service();
				cleanups.push(() => restarted.stop());
				await restarted.sweepExpired();
				expect(existsSync(short.path)).toBe(false);
				expect(existsSync(long.path)).toBe(true);
				await until(() => !existsSync(long.path));
			}),
		));

	test("an answer for an agent that is gone is refused and the request stays open", async () => {
		const rig = createServiceRig();
		cleanups.push(rig.close);
		const { service } = rig;
		const { agent } = rig.attachExtension(
			{ sessionId: "gone-asker", name: "gone-asker" },
			() => {},
		);
		const ask = async () => {
			await service.mailbox.send(agent, {
				to: "operator",
				body: "Which storage?",
				priority: "normal",
				replyTo: null,
				expectReply: true,
				payload: { kind: "choices", options: [{ id: "wal", label: "WAL" }] },
			});
			return service.hitl.list({ status: "pending" })[0]!.id;
		};
		const user = { login: "op@example.com" };
		const id = await ask();
		service.registry.markGone(service.registry.get(agent.id)!);
		await expect(
			respondHitlFromApp(service, user, { id, choiceIds: ["wal"] }),
		).rejects.toThrow(/stays open/);
		expect(service.hitl.get(id)?.status).toBe("pending");
		const res = await respondHitlFromApp(service, user, { id, dismiss: true });
		expect(res.request.status).toBe("dismissed");
	});

	test("Proactive HITL choices/secret/visual, zero-plaintext & WebAuthn gates", () =>
		withTempDir("pulsar-m7-home-", (home) =>
			withEnv({ PULSAR_HOME: home }, async () => {
				const rig = await createHttpRig({ prefix: "m7-http", tempDir: true });
				let closed = false;
				cleanups.push(() => (closed ? undefined : rig.close()));
				const { service, store } = rig;
				const { caller, agent } = rig.attachExtension(
					{ sessionId: "hitl-1", name: "hitl-worker" },
					() => {},
				);
				const peer = rig.seedAgent({
					sessionId: "hitl-2",
					name: "other-agent",
				});
				const sendOp = (
					body: string,
					payload: Record<string, unknown>,
					priority: "normal" | "urgent" = "normal",
				) =>
					service.mailbox.send(agent, {
						to: "operator",
						body,
						priority,
						replyTo: null,
						expectReply: true,
						payload: payload as never,
					});

				await expect(
					service.mailbox.send(agent, {
						to: `agent:${peer.id}`,
						body: "key",
						priority: "normal",
						replyTo: null,
						expectReply: true,
						payload: { kind: "secret", name: "API_KEY" },
					}),
				).rejects.toThrow(/only be sent to operator/i);

				const choicesSend = await sendOp("Which storage?", {
					kind: "choices",
					title: "Storage",
					options: [
						{ id: "wal", label: "SQLite WAL", recommended: true },
						{ id: "mem", label: "Mem" },
					],
				});
				const human = {
					kind: "human" as const,
					login: OWNER,
					name: "Operator",
					node: "mac",
				};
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
				expect(await waitChoices).toMatchObject({
					event: "reply",
					message: { body: expect.stringContaining("SQLite WAL") },
				});

				const secretSend = await sendOp(
					"Need key",
					{
						kind: "secret",
						name: "STRIPE_TEST_KEY",
						envVar: "STRIPE_TEST_KEY",
						reason: "E2E",
						ttlSec: 120,
					},
					"urgent",
				);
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
				expect(readFileSync(released.path, "utf8")).toBe(SECRET_VAL);
				if (process.platform !== "win32")
					expect(statSync(released.path).mode & 0o777).toBe(0o600);
				const waitRes = await waitSecret;
				expect(waitRes.event).toBe("reply");
				expect(waitRes.message?.body).toContain(released.path);
				expect(waitRes.message?.body).not.toContain(SECRET_VAL);
				for (const sql of [
					"SELECT body, payload_json FROM messages",
					"SELECT body, payload_json, answer_json FROM hitl_requests",
					"SELECT detail FROM audit",
				])
					expect(JSON.stringify(store.db.prepare(sql).all())).not.toContain(
						SECRET_VAL,
					);

				await sendOp("Architecture graph", {
					kind: "visual",
					title: "Arch",
					format: "markdown",
					content: "# Graph\n- Node **A**",
				});
				const visualReq = service.hitl.list({ status: "pending" })[0]!;
				const visualRes = await fetch(
					`${rig.base}/api/v1/hitl/${encodeURIComponent(visualReq.id)}/visual`,
					{ headers: { "Sec-Fetch-Site": "same-origin", Origin: rig.base } },
				);
				expect(visualRes.status).toBe(200);
				expect(visualRes.headers.get("content-security-policy")).toContain(
					"sandbox allow-scripts; default-src 'none'",
				);
				expect(await visualRes.text()).toContain("<strong>A</strong>");

				await sendOp("Secret", { kind: "secret", name: "HTTP_KEY" }, "urgent");
				const secretHttp = service.hitl.list({ status: "pending" })[0]!;
				expect(
					(
						await rig.post(
							`/hitl/${encodeURIComponent(secretHttp.id)}/secret`,
							{
								value: "s3cr3t",
							},
						)
					).status,
				).toBe(401);

				await rig.startSession();
				const SECRET_HTTP = "http_secret_NEVER_LOGGED_987";
				expect(
					(
						await rig.postAs(
							`/hitl/${encodeURIComponent(secretHttp.id)}/secret`,
							{ value: SECRET_HTTP },
						)
					).status,
				).toBe(200);
				const auditRows = JSON.stringify(
					store.db.prepare("SELECT op, detail FROM audit").all(),
				);
				expect(auditRows).toContain("secrets.release");
				expect(auditRows).not.toContain(SECRET_HTTP);

				const putGr = await rig.api("/settings/guardrails", {
					method: "PUT",
					headers: { Authorization: `Bearer ${rig.sessionToken}` },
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

				closed = true;
				await rig.close();
				await Bun.sleep(25);
				expect(existsSync(released.path)).toBe(false);
			}),
		));
});
