import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { secretsDir } from "../src/paths.ts";
import { clearAskedIfDone } from "../src/service/rpc/manage.ts";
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
		g.add({
			pattern: "git push",
			match: "prefix",
			action: "allow",
			reason: "Normal",
		});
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
			g.evaluate("git push origin feat")?.action,
			g.evaluate("git push --force origin feat")?.action,
			g.evaluate("git push --force origin main")?.action,
			g.evaluate("ls -la"),
		]).toEqual(["allow", "confirm", "deny", null]);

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

	test("the needs-you reason returns to the request that is still open", async () => {
		const rig = createServiceRig({
			service: { approvals: { answerable: () => true, timeoutMs: 5000 } },
		});
		cleanups.push(rig.close);
		const { service } = rig;
		const { caller, agent } = rig.attachExtension({
			sessionId: "needs",
			harness: "claude",
		});
		const question = () =>
			service.mailbox.send(agent, {
				to: "operator",
				body: "Which storage?",
				priority: "normal",
				replyTo: null,
				expectReply: true,
				payload: {
					kind: "choices",
					title: "Storage",
					options: [{ id: "wal", label: "WAL" }],
				} as never,
			});
		const approval = (promptId: string) => {
			const gone = new AbortController();
			const done = service.approvals.request(
				{ ...caller, closed: gone.signal },
				{
					sessionId: agent.sessionId!,
					promptId,
					tool: "Bash",
					input: { command: `echo ${promptId}` },
					suggestions: [],
					cwd: agent.cwd,
					transcriptPath: null,
				},
			);
			return { close: () => gone.abort(), done };
		};
		const reason = () => service.registry.needsYou(agent.id)?.reason ?? null;

		await question();
		const first = approval("one");
		await until(() => reason() === "approval");
		first.close();
		await first.done;
		expect(service.registry.needsYou(agent.id)).toMatchObject({
			reason: "asked",
			detail: "Storage",
		});

		const second = approval("two");
		await until(() => reason() === "approval");
		await question();
		expect(reason()).toBe("asked");
		for (const r of service.hitl.list({ status: "pending" }))
			service.hitl.resolve(r.id, "dismissed", null);
		clearAskedIfDone(service, agent.id);
		expect(reason()).toBe("approval");
		second.close();
		await second.done;
		expect(reason()).toBeNull();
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
