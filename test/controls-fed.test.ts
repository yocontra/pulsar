import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hash, indexFile } from "../src/harnesses/acp-child-index.ts";
import type { CommandCatalog, ControlResult } from "../src/http/wire.ts";
import type { Registration } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { restoreEnv, until } from "./helpers.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(20_000);

const {
	USER,
	tailnet,
	originOf,
	startNode: startFedNode,
	stopAll,
	discoverAll,
	agent: fedAgent,
	enrollOn,
} = createFedHarness("controls-fed");
const startNode = (name: string) =>
	startFedNode(name, {
		service: (dir) => ({
			controls: {
				catalog: { home: () => join(dir, "home"), version: async () => null },
			},
		}),
	});

const asked: Array<Record<string, unknown>> = [];
function agentOn(n: Node, name: string, options?: Partial<Registration>) {
	return fedAgent(n, { name, ...options }, (event, data, { id }) => {
		if (event !== "control") return;
		const req = data as Record<string, unknown>;
		asked.push(req);
		queueMicrotask(() =>
			n.service.controls.answer(id(), {
				requestId: req.requestId,
				result: "ok",
				...(req.kind === "commands"
					? {
							runnable: true,
							commands:
								typeof req.childSessionId === "string"
									? [
											{
												name: req.childSessionId,
												source: "agent",
												skill: true,
											},
										]
									: [
											{
												name: "deploy",
												description: "Ship it",
												source: "extension",
											},
										],
						}
					: {}),
			}),
		);
	}).agent;
}

let home: Node;
let relay: Node;
let homeAgent: string;
let phone: SoftAuthenticator;
const address = () => `${home.service.machineId}/${homeAgent}`;
const signCmd = async (agent: string, params: { line: string }) =>
	phone.assert(
		(await relay.service.acting.options(
			USER,
			"agents.command",
			{ agent },
			params,
		)) as { challenge: string },
		{ origin: originOf("relay") },
	);

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	relay = await startNode("relay");
	homeAgent = agentOn(home, "hotel").id;
	agentOn(relay, "romeo");
	await discoverAll();
	await until(() => relay.service.registry.find(address()) !== undefined, 5000);
	phone = await enrollOn(home);
});
afterAll(stopAll);

describe("remote modes and slash commands", () => {
	test("modes & / catalog come from home node, and command runs require exact home proof", async () => {
		expect(await relay.service.controls.modes(address(), USER)).toMatchObject({
			agentId: address(),
			modes: [],
			canSwitch: false,
		});
		const cat = (await relay.service.controls.commands(
			address(),
			USER,
		)) as CommandCatalog;
		expect(cat).toMatchObject({
			agentId: address(),
			harness: "pi",
			runnable: true,
		});
		expect(cat.commands).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "compact", source: "builtin" }),
				expect.objectContaining({ name: "deploy", source: "user" }),
			]),
		);

		asked.length = 0;
		const params = { line: "/deploy now" };
		await expect(
			relay.service.acting.run(
				USER,
				"agents.command",
				{ agent: address() },
				params,
			),
		).rejects.toThrow();
		expect(asked.filter((r) => r.kind === "command")).toEqual([]);
		const assertion = await signCmd(address(), params);
		await expect(
			relay.service.acting.run(
				USER,
				"agents.command",
				{ agent: address() },
				{ line: "/exit" },
				assertion,
			),
		).rejects.toThrow();
		const r = (await relay.service.acting.run(
			USER,
			"agents.command",
			{ agent: address() },
			params,
			await signCmd(address(), params),
		)) as ControlResult;
		expect(r).toMatchObject({ result: "ok", via: "extension" });
		expect(asked.filter((x) => x.kind === "command")).toEqual([
			expect.objectContaining({ kind: "command", line: "/deploy now" }),
		]);
		expect(
			home.store.db
				.prepare("SELECT detail FROM audit WHERE op = 'agents.command.relayed'")
				.get(),
		).toBeDefined();
	});

	test("child catalogs and acting proofs are scoped to the exact child", async () => {
		const previous = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = home.dir;
		try {
			const parent = agentOn(home, "child-root", {
				harness: "opencode",
				sessionId: "ses_controlsRoot",
				meta: { acp: "1" },
			});
			const sessions = ["ses_target", "ses_sibling", "ses_withoutCatalog"];
			const file = indexFile("opencode", parent.sessionId!);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(
				file,
				JSON.stringify(
					sessions.map((sessionId) => ({
						key: hash(sessionId),
						sessionId,
						name: sessionId,
						state: "idle",
						kind: "session",
						startedAt: Date.now(),
						updatedAt: Date.now(),
						acpPrompt: true,
						acpCommands: sessionId !== sessions[2],
					})),
				),
			);
			const root = `${home.service.machineId}/${parent.id}`;
			const child = (session: string) => `${root}/sub:${hash(session)}`;
			const target = child(sessions[0]!);
			await until(() => !!relay.service.registry.find(root));
			expect(await relay.service.controls.commands(target, USER)).toMatchObject(
				{
					agentId: target,
					runnable: true,
					commands: [{ name: sessions[0] }],
				},
			);
			expect(
				await relay.service.controls.commands(child(sessions[1]!), USER),
			).toMatchObject({ commands: [{ name: sessions[1] }] });
			await expect(
				relay.service.controls.commands(`${root}/sub:missing`, USER),
			).rejects.toMatchObject({ code: "not_found" });
			const noCatalog = child(sessions[2]!);
			expect(
				await home.service.subagents.resolveLocalTarget(
					noCatalog.slice(home.service.machineId.length + 1),
				),
			).toBeDefined();
			await expect(
				relay.service.controls.commands(noCatalog, USER),
			).rejects.toMatchObject({ code: "not_found" });
			await expect(
				relay.service.acting.options(
					USER,
					"agents.command",
					{ agent: noCatalog },
					{ line: "/deploy" },
				),
			).rejects.toMatchObject({ code: "not_found" });

			const params = { line: `/${sessions[0]}` };
			const run = (agent: string, assertion: unknown) =>
				relay.service.acting.run(
					USER,
					"agents.command",
					{ agent },
					params,
					assertion,
				);
			const before = asked.length;
			await expect(run(root, await signCmd(target, params))).rejects.toThrow();
			await expect(
				run(child(sessions[1]!), await signCmd(target, params)),
			).rejects.toThrow();
			expect(await run(target, await signCmd(target, params))).toMatchObject({
				result: "ok",
				via: "acp",
			});
			expect(asked.slice(before)).toEqual([
				expect.objectContaining({
					kind: "command",
					childSessionId: sessions[0],
					line: params.line,
				}),
			]);
		} finally {
			restoreEnv("PULSAR_HOME", previous);
		}
	});
});
