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
import type { Caller } from "../src/service/caller.ts";
import type { Registration } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { registration, restoreEnv, until } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

/**
 * Modes and slash commands of an agent on another machine: the relay reads
 * them through the home node (`controls.read`), and running a command is
 * an acting op the home node verifies itself (one passkey assertion for
 * exactly that line). The home agent is a pi session whose extension
 * answers `control` requests.
 */

setDefaultTimeout(20_000);

const {
	OWNER,
	TAILNET_RP,
	tailnet,
	nodes,
	originOf,
	rpOf,
	startNode: startFedNode,
	stopAll,
} = createFedHarness("controls-fed");
const USER = { kind: "human" as const, login: OWNER, node: "phone" };
const startNode = (name: string) =>
	startFedNode(name, {
		// Never the machine's own: the real ports run the installed
		// `pi --version` and read ~/.pi. Under load that process alone took
		// longer than the federation's 2 s request timeout below.
		service: (dir) => ({
			controls: {
				catalog: {
					home: () => join(dir, "home"),
					version: async () => null,
				},
			},
		}),
	});

const asked: Array<Record<string, unknown>> = [];

function agentOn(n: Node, name: string, options?: Partial<Registration>) {
	const controller = new AbortController();
	let id = "";
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: controller.signal,
		// The pulsar extension's side (src/extension.ts `control`).
		emit: (event, data) => {
			if (event !== "control") return;
			const req = data as Record<string, unknown>;
			asked.push(req);
			queueMicrotask(() =>
				n.service.controls.answer(id, {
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
		},
	};
	n.service.attach(caller);
	n.service.setRole(caller, "extension");
	const agent = n.service.registerAgent(
		caller,
		registration({ name, project: "demo", cwd: "/work/demo", ...options }),
	);
	id = agent.id;
	return agent;
}

let home: Node;
let relay: Node;
let homeAgent: string;
let phone: SoftAuthenticator;
const address = () => `${home.service.machineId}/${homeAgent}`;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	relay = await startNode("relay");
	homeAgent = agentOn(home, "hotel").id;
	agentOn(relay, "romeo");
	for (const n of nodes) await n.fed.discover();
	await until(() => relay.service.registry.find(address()) !== undefined, 5000);
	phone = new SoftAuthenticator({ origin: originOf("home"), rpId: TAILNET_RP });
	const pk = home.service.passkeys;
	const options = await pk.registrationOptions(OWNER, rpOf("home"), {
		label: "iPhone",
	});
	await pk.verifyRegistration(OWNER, rpOf("home"), phone.register(options));
});

afterAll(async () => {
	await stopAll();
});

describe("modes and slash commands of an agent on another machine", () => {
	test("its modes and its / menu come from its home node", async () => {
		const modes = await relay.service.controls.modes(address(), USER);
		expect(modes).toMatchObject({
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
		expect(cat.commands).toContainEqual(
			expect.objectContaining({ name: "compact", source: "builtin" }),
		);
		expect(cat.commands).toContainEqual(
			expect.objectContaining({ name: "deploy", source: "user" }),
		);
	});

	test("child command catalogs and assertions are scoped to the exact child", async () => {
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
			).toMatchObject({
				commands: [{ name: sessions[1] }],
			});
			await expect(
				relay.service.controls.commands(`${root}/sub:missing`, USER),
			).rejects.toMatchObject({ code: "not_found" });
			const noCatalog = child(sessions[2]!);
			const localNoCatalog = noCatalog.slice(home.service.machineId.length + 1);
			expect(
				await home.service.subagents.resolveLocalTarget(localNoCatalog),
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
			const options = async () =>
				phone.assert(
					(await relay.service.acting.options(
						USER,
						"agents.command",
						{ agent: target },
						params,
					)) as { challenge: string },
					{ origin: originOf("relay") },
				);
			const run = (agent: string, assertion: unknown) =>
				relay.service.acting.run(
					USER,
					"agents.command",
					{ agent },
					params,
					assertion,
				);
			const before = asked.length;
			await expect(run(root, await options())).rejects.toThrow();
			await expect(run(child(sessions[1]!), await options())).rejects.toThrow();
			expect(await run(target, await options())).toMatchObject({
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

	test("a command runs only with the home node's proof for exactly that line", async () => {
		asked.length = 0;
		const params = { line: "/deploy now" };
		// No proof: refused, nothing reaches the session.
		await expect(
			relay.service.acting.run(
				USER,
				"agents.command",
				{ agent: address() },
				params,
			),
		).rejects.toThrow();
		expect(asked.filter((r) => r.kind === "command")).toEqual([]);
		const options = (await relay.service.acting.options(
			USER,
			"agents.command",
			{ agent: address() },
			params,
		)) as { challenge: string };
		const assertion = phone.assert(options, { origin: originOf("relay") });
		// A proof for one line does not run another.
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
			phone.assert(
				(await relay.service.acting.options(
					USER,
					"agents.command",
					{ agent: address() },
					params,
				)) as { challenge: string },
				{ origin: originOf("relay") },
			),
		)) as ControlResult;
		expect(r).toMatchObject({ result: "ok", via: "extension" });
		expect(asked.filter((x) => x.kind === "command")).toEqual([
			expect.objectContaining({ kind: "command", line: "/deploy now" }),
		]);
		const relayed = home.store.db
			.prepare("SELECT detail FROM audit WHERE op = 'agents.command.relayed'")
			.get() as { detail: string } | undefined;
		expect(relayed).toBeDefined();
	});
});
