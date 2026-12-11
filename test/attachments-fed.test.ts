import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { attachedLine, attachedUploadId } from "../src/attached-text.ts";
import type { AttachmentUpload } from "../src/http/wire.ts";
import { ATTACH_LIMITS } from "../src/service/attachments.ts";
import type { Caller } from "../src/service/caller.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { g } from "./git-repo.ts";
import { registration, until, withEnv } from "./helpers.ts";
import { acpChildRecord, seedAcpChildren } from "./transcript-builders.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(20_000);
const pushed: unknown[] = [];
const H = createFedHarness("attach-fed");
const { USER, tailnet, originOf, stopAll, discoverAll, agent, enrollOn } = H;
const startNode = (name: string) =>
	H.startNode(name, {
		service: (dir) => ({
			attachments: { dir: () => join(dir, "attachments") },
		}),
	});
const agentOn = (n: Node, name: string) =>
	agent(
		n,
		{ name, meta: { acp: "1", acpImage: "1" } },
		{
			autoInterrupt: false,
			onEmit: (ev, data) => ev === "push" && pushed.push(data),
		},
	).agent;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const streamOf = (data: Uint8Array) =>
	new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(data);
			c.close();
		},
	});
const manifestOf = (
	nonce: string,
	files: Array<{ name: string; data: Uint8Array; type?: string }>,
	extra: Record<string, unknown> = {},
) => ({
	nonce,
	...extra,
	files: files.map((f) => ({
		name: f.name,
		type: f.type ?? "",
		size: f.data.length,
		sha256: sha(f.data),
	})),
});

let home: Node;
let relay: Node;
let homeAgent: string;
let phone: SoftAuthenticator;
const address = () => `${home.service.machineId}/${homeAgent}`;

beforeAll(async () => {
	tailnet.add("phone");
	[home, relay] = await Promise.all([startNode("home"), startNode("relay")]);
	homeAgent = agentOn(home, "hotel").id;
	agentOn(relay, "romeo");
	await discoverAll();
	await until(() => relay.service.registry.find(address()) !== undefined, 5000);
	phone = await enrollOn(home);
});
afterAll(() => stopAll());

async function openUpload(
	target: string,
	manifest: unknown,
): Promise<AttachmentUpload> {
	const opts = (await relay.service.acting.options(
		USER,
		"attachments.upload",
		{ agent: target },
		manifest,
	)) as { challenge: string };
	return (await relay.service.acting.run(
		USER,
		"attachments.upload",
		{ agent: target },
		manifest,
		phone.assert(opts, { origin: originOf("relay") }),
	)) as AttachmentUpload;
}
const recv = (
	target: string,
	upload: string,
	idx: number,
	data: Uint8Array,
	offset?: number,
) =>
	relay.service.attachments.receive(
		USER,
		target,
		upload,
		idx,
		streamOf(data),
		offset,
	);
const uploadFile = async (
	target: string,
	nonce: string,
	name: string,
	data: Uint8Array,
	type?: string,
	extra?: Record<string, unknown>,
) =>
	recv(
		target,
		(await openUpload(target, manifestOf(nonce, [{ name, data, type }], extra)))
			.upload,
		0,
		data,
	);
function attachExt(
	node: Node,
	onEmit?: (event: string, data: unknown, caller: Caller) => void,
) {
	const ac = new AbortController();
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: ac.signal,
		emit: (event, data) => onEmit?.(event, data, caller),
	};
	node.service.attach(caller);
	node.service.setRole(caller, "extension");
	return { caller, close: () => ac.abort() };
}

describe("attachments for an agent on another machine", () => {
	test("chunked upload, resume, auth guard, image inline & PDF preview retention", async () => {
		const big = Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 12345, 3);
		const up = await openUpload(
			address(),
			manifestOf("fed0000000000000000001", [{ name: "big.bin", data: big }]),
		);
		const a = await recv(address(), up.upload, 0, big);
		expect([
			a.file.size,
			sha(readFileSync(a.file.path)),
			process.platform === "win32" ? 0o600 : statSync(a.file.path).mode & 0o777,
			(
				home.store.db
					.prepare(
						"SELECT COUNT(*) AS n FROM audit WHERE op = 'fed.attachments.chunk'",
					)
					.get() as { n: number }
			).n,
		]).toEqual([big.length, sha(big), 0o600, 3]);

		const data = Buffer.concat([
			Buffer.alloc(ATTACH_LIMITS.chunkBytes, 26),
			Buffer.from("tail"),
		]);
		const resUp = await openUpload(
			address(),
			manifestOf("federated-resume-bytes-01", [{ name: "resume.bin", data }]),
		);
		let read = false;
		const interrupted = new ReadableStream(
			{
				pull(c) {
					if (read) throw new Error("interrupted");
					read = true;
					c.enqueue(data.subarray(0, ATTACH_LIMITS.chunkBytes));
				},
			},
			{ highWaterMark: 0 },
		);
		await expect(
			relay.service.attachments.receive(
				USER,
				address(),
				resUp.upload,
				0,
				interrupted,
				0,
			),
		).rejects.toThrow("interrupted");
		await expect(
			recv(address(), resUp.upload, 0, data, 0),
		).rejects.toMatchObject({ code: "conflict" });
		const saved = await recv(
			address(),
			resUp.upload,
			0,
			data.subarray(ATTACH_LIMITS.chunkBytes),
			ATTACH_LIMITS.chunkBytes,
		);
		expect(readFileSync(saved.file.path)).toEqual(data);
		await expect(
			relay.service.attachments.receive(
				{ kind: "agent", agentId: "x" },
				address(),
				"nope",
				0,
				streamOf(Buffer.from("x")),
			),
		).rejects.toMatchObject({ code: "forbidden" });

		const imgBytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
		const imgSaved = await uploadFile(
			address(),
			"fed-image-prompt-0001",
			"pixel.png",
			imgBytes,
			"image/png",
		);
		const sent = await relay.service.app.send(USER, {
			ids: [address()],
			imageRefs: [imgSaved.file.imageRef!],
		});
		if (sent.dryRun) throw Error("expected message");
		await until(() =>
			pushed.some(
				(p) =>
					(p as { message?: { id?: string } }).message?.id === sent.message.id,
			),
		);
		expect(pushed).toContainEqual(
			expect.objectContaining({
				images: [
					expect.objectContaining({
						path: imgSaved.file.path,
						sha256: sha(imgBytes),
					}),
				],
			}),
		);

		const pdfBytes = Buffer.from(SAMPLE_PDF);
		const pdfSaved = await uploadFile(
			address(),
			"fed-preview-pdf-00001",
			"manual.pdf",
			pdfBytes,
		);
		const key = attachedUploadId(pdfSaved.file.path)!;
		const pdfSent = await relay.service.app.send(USER, {
			ids: [address()],
			body: `Read\n\n${attachedLine(pdfSaved.file)}`,
		});
		if (pdfSent.dryRun) throw Error("expected send");
		await until(
			() =>
				home.store.outgoingPreviews(homeAgent, pdfSent.message.id).length === 1,
		);
		rmSync(pdfSaved.file.path);
		const media = await relay.service.transcripts.image(
			address(),
			`outgoing:${pdfSent.message.id}:${key}`,
			USER,
		);
		expect([media.mediaType, media.data.equals(pdfBytes)]).toEqual([
			"application/pdf",
			true,
		]);
	});

	test("file viewer, child deep-link scoping, traversal guards & direct inline child upload", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const parentDir = join(home.dir, "parent-worktree");
			const childDir = join(home.dir, "child-worktree");
			const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			for (const [dir, label] of [
				[parentDir, "parent"],
				[childDir, "child"],
			] as const) {
				mkdirSync(dir);
				g(dir, "init", "-q");
				writeFileSync(join(dir, "same.txt"), label);
			}
			const wakes: {
				requestId: string;
				sessionId: string;
				images?: { path: string; sha256: string }[];
			}[] = [];
			const ext = attachExt(home, (event, data, caller) => {
				if (event !== "wake") return;
				const wake = data as (typeof wakes)[number];
				wakes.push(wake);
				queueMicrotask(
					() =>
						void home.service.handle(caller, "wake_result", {
							requestId: wake.requestId,
							ok: true,
						}),
				);
			});
			const managedInbox = home.service.subagents.managedInbox;
			try {
				const parent = home.service.registerAgent(
					ext.caller,
					registration({
						cwd: parentDir,
						harness: "opencode",
						sessionId: "child-file-root",
						meta: { acp: "1", acpImage: "1" },
					}),
				);
				const childKey = (sid: string) => sha(Buffer.from(sid));
				home.service.subagents.managedInbox = (ag, key) =>
					ag.id === parent.id && key === childKey("child-file");
				const child = `${parent.id}/sub:${childKey("child-file")}`;
				const inherited = `${parent.id}/sub:${childKey("child-inherited")}`;
				const inlineChild = `${parent.id}/sub:${childKey("child-inline")}`;
				const remote = (id: string) => `${home.service.machineId}/${id}`;
				const req = (
					client: string,
					node: Node,
					path: string,
					init: RequestInit = {},
				) =>
					tailnet.request(client, node.name, `/api/v1${path}`, {
						...init,
						headers: { "X-Pulsar": "1", ...init.headers },
					});
				const getFile = (id: string, suffix: string, client = "phone") =>
					req(
						client,
						relay,
						`/agents/${encodeURIComponent(id)}/files${suffix}`,
					);

				await until(() => !!relay.service.registry.find(remote(parent.id)));
				seedAcpChildren(
					parent.harness,
					parent.sessionId!,
					[
						{
							sessionId: "child-file",
							cwd: childDir,
							state: "running" as const,
						},
						{ sessionId: "child-inherited", cwd: null, state: "done" as const },
						{
							sessionId: "child-inline",
							cwd: childDir,
							state: "idle" as const,
							acpPrompt: true,
						},
					].map((r) =>
						acpChildRecord(r.sessionId, {
							...r,
							name: r.sessionId,
							startedAt: Date.now(),
							updatedAt: Date.now(),
						}),
					),
				);
				tailnet.add("other-file-reader", { login: "other@example.com" });
				await Promise.all([
					expect(
						getFile(
							remote(child),
							"/content?path=same.txt",
							"other-file-reader",
						),
					).resolves.toMatchObject({ status: 403 }),
					expect(
						getFile(remote(child), "/content?path=same.txt").then((r) =>
							r.json(),
						),
					).resolves.toMatchObject({ agent: remote(child), text: "child" }),
					expect(
						getFile(remote(inherited), "/content?path=same.txt").then((r) =>
							r.json(),
						),
					).resolves.toMatchObject({ text: "parent" }),
					expect(
						getFile(
							remote(child),
							"/content?path=../parent-worktree/same.txt",
						).then((r) => r.json()),
					).resolves.toMatchObject({ available: false }),
				]);

				const largeImage = Buffer.concat([
					png,
					Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 23, 4),
				]);
				const manifest = manifestOf("direct-child-inline-0001", [
					{ name: "inline.png", data: largeImage, type: "image/png" },
				]);
				const opts = (await relay.service.acting.options(
					USER,
					"attachments.upload",
					{ agent: remote(inlineChild) },
					manifest,
				)) as { challenge: string };
				const sig = phone.assert(opts, { origin: originOf("relay") });
				await expect(
					relay.service.acting.run(
						USER,
						"attachments.upload",
						{ agent: remote(parent.id) },
						manifest,
						sig,
					),
				).rejects.toThrow();

				const grant = await openUpload(remote(inlineChild), manifest);
				const image = await recv(
					remote(inlineChild),
					grant.upload,
					0,
					largeImage,
				);
				const s = await relay.service.app.send(USER, {
					ids: [remote(inlineChild)],
					imageRefs: [image.file.imageRef!],
				});
				if (s.dryRun) throw Error("expected message");
				await until(
					() =>
						home.store.receipt(s.message.id, inlineChild)?.state ===
						"delivered",
				);
				expect(wakes.at(-1)).toMatchObject({
					sessionId: "child-inline",
					images: [{ path: image.file.path, sha256: sha(largeImage) }],
				});
				await expect(
					relay.fed.act(
						remote(parent.id),
						{
							op: "files.read",
							agent: `${relay.service.machineId}/${child}`,
							path: "same.txt",
						},
						USER,
					),
				).rejects.toMatchObject({ code: "not_found" });
			} finally {
				home.service.subagents.managedInbox = managedInbox;
				ext.close();
			}
		}));

	test("codex parent relays signed files to the exact child", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const frames: unknown[] = [];
			const ext = attachExt(
				home,
				(ev, data) => ev === "push" && frames.push(data),
			);
			const session = "44444444-1234-4222-8333-444455556666";
			const [left, right] = [
				"11111111-1234-4222-8333-444455556666",
				"22222222-1234-4222-8333-444455556666",
			];
			const sessionOf = (id: string) => `${session}:subagent:${id}`;
			const parent = home.service.registerAgent(
				ext.caller,
				registration({
					harness: "codex",
					sessionId: session,
					meta: { acp: "1", acpImage: "1" },
				}),
			);
			try {
				seedAcpChildren(
					parent.harness,
					session,
					[left, right].map(sessionOf).map((sid) =>
						acpChildRecord(sid, {
							name: "same name",
							state: "done",
							finishedAt: Date.now(),
							startedAt: Date.now(),
							updatedAt: Date.now(),
						}),
					),
				);
				await home.service.subagents.refresh(parent.id);
				const local = (n: string) =>
					`${parent.id}/sub:${sha(Buffer.from(sessionOf(n)))}`;
				const remote = (id: string) => `${home.service.machineId}/${id}`;
				await until(() => !!relay.service.registry.find(remote(parent.id)));
				const data = Buffer.from("Forwarded text file.");
				const manifest = manifestOf(
					"forward-exact-child-0001",
					[{ name: "guide.txt", data, type: "text/plain" }],
					{ forwardTo: local(left) },
				);
				const opts = (await relay.service.acting.options(
					USER,
					"attachments.upload",
					{ agent: remote(parent.id) },
					manifest,
				)) as { challenge: string };
				await expect(
					relay.service.acting.run(
						USER,
						"attachments.upload",
						{ agent: remote(parent.id) },
						{ ...manifest, forwardTo: local(right) },
						phone.assert(opts, { origin: originOf("relay") }),
					),
				).rejects.toMatchObject({ code: "bad_assertion" });

				const upload = await uploadFile(
					remote(parent.id),
					"forward-exact-child-0001",
					"guide.txt",
					data,
					"text/plain",
					{ forwardTo: local(left) },
				);
				const forwardRefs = [upload.file.forwardRef!];
				const send = (id: string) =>
					relay.service.app.send(USER, {
						ids: [id],
						body: "Share",
						viaParent: true,
						forwardRefs,
					});
				await expect(send(remote(local(right)))).rejects.toMatchObject({
					code: "bad_request",
				});
				const sent = await send(remote(local(left)));
				if (sent.dryRun) throw Error("expected send");
				await until(() =>
					frames.some(
						(f) =>
							(f as { message?: { id?: string } }).message?.id ===
							sent.message.id,
					),
				);
				const frame = frames.at(-1) as { text: string };
				expect([
					frame.text.includes(`"${left}"`),
					frame.text.includes(right),
				]).toEqual([true, false]);
			} finally {
				ext.close();
			}
		}));
});
