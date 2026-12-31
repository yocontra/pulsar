import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	isPrivateIp,
	RemoteMcpTokenStore,
	signStandardWebhook,
	validateWebhookUrl,
} from "../src/remote-mcp/tokens.ts";
import { authorize } from "../src/service/authorize.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { RemoteMcpTransport } from "../src/transport/remote-mcp.ts";
import { withTempDir } from "./helpers.ts";

test("RemoteMcpTokenStore hashing, auth, revoke & SSRF webhook guards", () => {
	const store = new Store(":memory:");
	try {
		const tokens = new RemoteMcpTokenStore(store);
		const created = tokens.create({
			name: "grok-alpha",
			harness: "grok-bot",
			tags: ["role:assistant"],
			webhookUrl: "https://hooks.example.com/grok",
			webhookSecret: "sec-123",
		});
		expect(created.token.startsWith("pmcp_")).toBe(true);
		expect(created.record).toMatchObject({
			name: "grok-alpha",
			harness: "grok-bot",
			allowManage: false,
			allowInspectFiles: false,
			hasWebhook: true,
			webhookHost: "hooks.example.com",
		});
		// Never store plaintext token or expose webhookSecret/hash.
		expect(store.metaGet("remote-mcp:tokens")).not.toContain(created.token);
		expect(JSON.stringify(tokens.list())).not.toContain("sec-123");
		expect(JSON.stringify(tokens.list())).not.toContain("hash");

		expect(tokens.authenticate(created.token)?.id).toBe(created.record.id);
		expect(tokens.authenticate("pmcp_wrong")).toBeNull();
		expect(tokens.revoke(created.record.name)).toBe(created.record.id);
		expect(tokens.authenticate(created.token)).toBeNull();

		for (const bad of [
			"http://hooks.example.com/x",
			"https://user:pass@hooks.example.com/x",
			"https://localhost/hook",
			"https://127.0.0.1/hook",
			"https://169.254.169.254/latest/meta-data",
			"https://[::1]/hook",
			"https://svc.internal/hook",
		]) {
			expect(() => validateWebhookUrl(bad)).toThrow();
		}
		expect(isPrivateIp("127.0.0.1")).toBe(true);
		expect(isPrivateIp("10.0.0.5")).toBe(true);
		expect(isPrivateIp("100.64.0.1")).toBe(true);
		expect(isPrivateIp("192.168.1.1")).toBe(true);
		expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
		expect(isPrivateIp("fe80::1")).toBe(true);
		expect(isPrivateIp("93.184.216.34")).toBe(false);

		expect(() =>
			authorize({ kind: "agent", agentId: "a1" }, "remote_mcp.create"),
		).toThrow();
		expect(() =>
			authorize({ kind: "agent", agentId: "a1" }, "remote_mcp.pair"),
		).toThrow();
		expect(() =>
			authorize({ kind: "agent", agentId: "a1" }, "remote_mcp.list"),
		).toThrow();
		expect(() =>
			authorize({ kind: "agent", agentId: "a1" }, "remote_mcp.revoke"),
		).toThrow();
		expect(() =>
			authorize({ kind: "terminal" }, "remote_mcp.list"),
		).not.toThrow();

		// Standard Webhooks HMAC-SHA256 verification.
		const rawKey = Buffer.from("0123456789abcdef0123456789abcdef");
		const secret = `whsec_${rawKey.toString("base64")}`;
		const body = JSON.stringify({ event: "pulsar.message" });
		const expected = `v1,${createHmac("sha256", rawKey)
			.update(`msg_1.1700000000.${body}`)
			.digest("base64")}`;
		expect(signStandardWebhook(secret, "msg_1", "1700000000", body)).toBe(
			expected,
		);
	} finally {
		store.close();
	}
});

test("RemoteMcpTransport HTTP auth, tool scoping, stateless POST, cross-token 403 & revoke", () =>
	withTempDir("pulsar-remote-mcp-", async (dir) => {
		const store = new Store(join(dir, "db"));
		const service = new PulsarService({ store, machine: "home", scan: false });
		const transport = new RemoteMcpTransport(service, { port: 0 });
		await transport.listen();
		service.onRemoteMcpRevoke = (tokenId) =>
			transport.revokeTokenSessions(tokenId);
		try {
			const limited = service.remoteMcpTokens.create({
				name: "duet-one",
				harness: "claude-duet",
			});
			const privileged = service.remoteMcpTokens.create({
				name: "dot-admin",
				harness: "chatgpt-dot",
				allowManage: true,
				allowInspectFiles: true,
			});

			const health = await fetch(`http://127.0.0.1:${transport.port}/health`);
			expect(health.status).toBe(200);

			const unauth = await fetch(transport.url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});
			expect(unauth.status).toBe(401);
			expect(unauth.headers.get("www-authenticate")).toContain(
				"resource_metadata=",
			);
			expect(unauth.headers.get("access-control-allow-origin")).toBe("*");

			const initRes = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${limited.token}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				}),
			});
			expect(initRes.status).toBe(200);
			const sessionId = initRes.headers.get("mcp-session-id")!;
			expect(sessionId).toEqual(expect.stringMatching(/\S/));

			// Limited token omits manage_agent and blocks inspect_agent view="files".
			const listRes = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${limited.token}`,
					"Mcp-Session-Id": sessionId,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
			});
			const listJson = (await listRes.json()) as {
				result: { tools: { name: string }[] };
			};
			const names = listJson.result.tools.map((t) => t.name);
			expect(names).toContain("list_agents");
			expect(names).toContain("send");
			expect(names).not.toContain("manage_agent");

			const blockedInspect = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${limited.token}`,
					"Mcp-Session-Id": sessionId,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: {
						name: "inspect_agent",
						arguments: { target: "agent:duet-one", view: "files" },
					},
				}),
			});
			const blockedJson = (await blockedInspect.json()) as {
				result: { isError?: boolean; content: { text: string }[] };
			};
			expect(blockedJson.result.isError).toBe(true);
			expect(blockedJson.result.content[0]?.text).toContain("disabled");

			// Cross-token access to another token's session is rejected.
			const cross = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${privileged.token}`,
					"Mcp-Session-Id": sessionId,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
			});
			expect(cross.status).toBe(403);

			// Stateless POST without Mcp-Session-Id works for privileged token and exposes manage_agent.
			const privList = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${privileged.token}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
			});
			const privJson = (await privList.json()) as {
				result: { tools: { name: string }[] };
			};
			expect(privJson.result.tools.map((t) => t.name)).toContain(
				"manage_agent",
			);

			// Revoking a token immediately drops its live session.
			service.remoteMcpTokens.revoke(limited.record.id);
			service.onRemoteMcpRevoke(limited.record.id);
			const afterRevoke = await fetch(transport.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${limited.token}`,
					"Mcp-Session-Id": sessionId,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }),
			});
			expect(afterRevoke.status).toBe(401);

			// DELETE cleanly drops an active session.
			const privSession = privList.headers.get("mcp-session-id")!;
			const del = await fetch(transport.url, {
				method: "DELETE",
				headers: {
					Authorization: `Bearer ${privileged.token}`,
					"Mcp-Session-Id": privSession,
				},
			});
			expect(del.status).toBe(204);
		} finally {
			await transport.close();
			service.stop();
			store.close();
		}
	}));

test("RemoteMcpTransport OAuth 2.1 discovery, DCR, pairing, PKCE, refresh & revoke", () =>
	withTempDir("pulsar-remote-mcp-oauth-", async (dir) => {
		const store = new Store(join(dir, "db"));
		const service = new PulsarService({ store, machine: "home", scan: false });
		const transport = new RemoteMcpTransport(service, {
			port: 0,
			publicUrl: "https://pulsar.example.ts.net",
		});
		await transport.listen();
		service.onRemoteMcpRevoke = (tokenId) =>
			transport.revokeTokenSessions(tokenId);
		const base = `http://127.0.0.1:${transport.port}`;
		try {
			// OPTIONS preflight
			const preflight = await fetch(`${base}/mcp`, { method: "OPTIONS" });
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

			// RFC 9728 / RFC 8414 metadata
			const prm = (await (
				await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
			).json()) as { resource: string; authorization_servers: string[] };
			expect(prm.resource).toBe("https://pulsar.example.ts.net/mcp");
			expect(prm.authorization_servers).toEqual([
				"https://pulsar.example.ts.net",
			]);
			const prmRoot = await fetch(
				`${base}/.well-known/oauth-protected-resource`,
			);
			expect(prmRoot.status).toBe(200);
			const asm = (await (
				await fetch(`${base}/.well-known/oauth-authorization-server`)
			).json()) as {
				registration_endpoint: string;
				code_challenge_methods_supported: string[];
			};
			expect(asm.registration_endpoint).toBe(
				"https://pulsar.example.ts.net/oauth/register",
			);
			expect(asm.code_challenge_methods_supported).toEqual(["S256"]);

			// Dynamic Client Registration rejects non-HTTPS redirect URIs
			const badReg = await fetch(`${base}/oauth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					client_name: "Evil",
					redirect_uris: ["http://evil.example/cb"],
				}),
			});
			expect(badReg.status).toBe(400);

			const regRes = await fetch(`${base}/oauth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					client_name: "Claude Duet",
					redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
				}),
			});
			expect(regRes.status).toBe(201);
			const client = (await regRes.json()) as { client_id: string };

			const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
			const challenge = createHash("sha256")
				.update(verifier)
				.digest("base64url");
			const authQuery = new URLSearchParams({
				response_type: "code",
				client_id: client.client_id,
				redirect_uri: "https://claude.ai/api/mcp/auth_callback",
				state: "xyz123",
				code_challenge: challenge,
				code_challenge_method: "S256",
			});

			expect(
				service.remoteMcpOAuth.validateClientRedirect(
					"https://claude.ai/client.json",
					"https://evil.example/callback",
				),
			).toBeNull();
			expect(
				service.remoteMcpOAuth.validateClientRedirect(
					"https://claude.ai/client.json",
					"https://claude.ai/api/mcp/auth_callback",
				),
			).toEqual({
				clientId: "https://claude.ai/client.json",
				clientName: "claude.ai",
			});

			// GET authorize page renders CSP-hardened HTML allowing the validated redirect origin
			const authPage = await fetch(`${base}/oauth/authorize?${authQuery}`);
			expect(authPage.status).toBe(200);
			const getCsp = authPage.headers.get("content-security-policy") ?? "";
			expect(getCsp).toContain("default-src 'none'");
			expect(getCsp).toContain("form-action 'self' https://claude.ai");
			expect(getCsp).not.toContain("form-action 'self';");
			expect(await authPage.text()).toContain("Claude Duet");

			// Create pairing code and submit authorization
			const pairing = service.remoteMcpOAuth.createPairing({
				name: "my-muse",
				harness: "muse-agent",
			});
			const badApprove = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					...Object.fromEntries(authQuery),
					pairing_code: "WRONG-CODE-0000",
				}),
				redirect: "manual",
			});
			expect(badApprove.status).toBe(400);
			expect(badApprove.headers.get("content-security-policy") ?? "").toContain(
				"form-action 'self' https://claude.ai",
			);

			const approve = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					...Object.fromEntries(authQuery),
					pairing_code: pairing.code,
				}),
				redirect: "manual",
			});
			expect(approve.status).toBe(302);
			const location = new URL(approve.headers.get("location")!);
			expect(location.searchParams.get("state")).toBe("xyz123");
			const code = location.searchParams.get("code")!;
			expect(code.startsWith("pmca_")).toBe(true);

			// Reusing pairing code fails (single-use)
			const reusePairing = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					...Object.fromEntries(authQuery),
					pairing_code: pairing.code,
				}),
				redirect: "manual",
			});
			expect(reusePairing.status).toBe(400);

			// Wrong PKCE verifier fails and burns auth code
			const badToken = await fetch(`${base}/oauth/token`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					client_id: client.client_id,
					redirect_uri: "https://claude.ai/api/mcp/auth_callback",
					code_verifier: "wrong-verifier",
				}),
			});
			expect(badToken.status).toBe(400);

			// Valid pairing + PKCE succeeds
			const pairing2 = service.remoteMcpOAuth.createPairing({
				name: "my-muse",
				harness: "muse-agent",
			});
			const approve2 = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					...Object.fromEntries(authQuery),
					pairing_code: pairing2.code,
				}),
				redirect: "manual",
			});
			const code2 = new URL(approve2.headers.get("location")!).searchParams.get(
				"code",
			)!;
			const tokenRes = await fetch(`${base}/oauth/token`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Authorization: `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:unused`).toString("base64")}`,
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: code2,
					redirect_uri: "https://claude.ai/api/mcp/auth_callback",
					code_verifier: verifier,
				}),
			});
			expect(tokenRes.status).toBe(200);
			const tokens = (await tokenRes.json()) as {
				access_token: string;
				refresh_token: string;
				expires_in: number;
			};
			expect(tokens.access_token.startsWith("pmcp_")).toBe(true);
			expect(tokens.refresh_token.startsWith("pmcr_")).toBe(true);
			expect(tokens.expires_in).toBe(86400);

			// Access token works against /mcp
			const mcpRes = await fetch(`${base}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${tokens.access_token}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
				}),
			});
			expect(mcpRes.status).toBe(200);

			// Refresh rotates both tokens
			const refreshRes = await fetch(`${base}/oauth/token`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: tokens.refresh_token,
					client_id: client.client_id,
				}),
			});
			expect(refreshRes.status).toBe(200);
			const rotated = (await refreshRes.json()) as {
				access_token: string;
				refresh_token: string;
			};
			expect(rotated.access_token).not.toBe(tokens.access_token);
			expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

			// Revoking kills both access and refresh tokens
			const revokedId = service.remoteMcpTokens.revoke("my-muse");
			expect(revokedId).toEqual(expect.stringMatching(/\S/));
			service.onRemoteMcpRevoke(revokedId!);
			const deadMcp = await fetch(`${base}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${rotated.access_token}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
			});
			expect(deadMcp.status).toBe(401);
			const deadRefresh = await fetch(`${base}/oauth/token`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: rotated.refresh_token,
					client_id: client.client_id,
				}),
			});
			expect(deadRefresh.status).toBe(400);
		} finally {
			await transport.close();
			service.stop();
			store.close();
		}
	}));

test("official MCP SDK StreamableHTTPClientTransport works with OAuth token", () =>
	withTempDir("pulsar-remote-mcp-sdk-", async (dir) => {
		const store = new Store(join(dir, "db"));
		const service = new PulsarService({ store, machine: "home", scan: false });
		const transport = new RemoteMcpTransport(service, {
			port: 0,
			publicUrl: "https://pulsar.example.ts.net",
		});
		await transport.listen();
		const base = `http://127.0.0.1:${transport.port}`;
		try {
			const reg = (await (
				await fetch(`${base}/oauth/register`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						client_name: "SDK Client",
						redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
					}),
				})
			).json()) as { client_id: string };
			const verifier = "sdk-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
			const challenge = createHash("sha256")
				.update(verifier)
				.digest("base64url");
			const pairing = service.remoteMcpOAuth.createPairing({
				name: "sdk-duet",
				harness: "claude-duet",
			});
			const authRes = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					response_type: "code",
					client_id: reg.client_id,
					redirect_uri: "https://claude.ai/api/mcp/auth_callback",
					code_challenge: challenge,
					code_challenge_method: "S256",
					pairing_code: pairing.code,
				}),
				redirect: "manual",
			});
			const code = new URL(authRes.headers.get("location")!).searchParams.get(
				"code",
			)!;
			const tokenData = (await (
				await fetch(`${base}/oauth/token`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code,
						client_id: reg.client_id,
						redirect_uri: "https://claude.ai/api/mcp/auth_callback",
						code_verifier: verifier,
					}),
				})
			).json()) as { access_token: string };

			const authedTransport = new StreamableHTTPClientTransport(
				new URL(`${base}/mcp`),
				{
					requestInit: {
						headers: {
							Authorization: `Bearer ${tokenData.access_token}`,
						},
					},
				},
			);
			const client = new Client({ name: "pulsar-sdk-e2e", version: "1.0.0" });
			await client.connect(authedTransport);
			try {
				const listed = await client.listTools();
				const toolNames = listed.tools.map((t) => t.name);
				expect(toolNames).toContain("list_agents");
				expect(toolNames).toContain("send");
				expect(toolNames).not.toContain("manage_agent");

				const result = await client.callTool({
					name: "list_agents",
					arguments: {},
				});
				expect(result.isError).toBeFalsy();
				const content = result.content as { type: string; text?: string }[];
				expect(content[0]?.text).toContain("sdk-duet");
			} finally {
				await client.close();
			}
		} finally {
			await transport.close();
			service.stop();
			store.close();
		}
	}));
