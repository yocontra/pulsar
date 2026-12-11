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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { attachedLine, attachedUploadId } from "../src/attached-text.ts";
import type { AttachmentUpload } from "../src/http/wire.ts";
import { ATTACH_LIMITS } from "../src/service/attachments.ts";
import type { Caller } from "../src/service/caller.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { g } from "./git-repo.ts";
import { registration, until, withEnv, withTempDir } from "./helpers.ts";
import {
	acpChildRecord,
	jsonl,
	piSession,
	seedAcpChildren,
} from "./transcript-builders.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(20_000);

const pushed: unknown[] = [];
const H = createFedHarness("attach-fed");
const {
	OWNER,
	USER,
	tailnet,
	originOf,
	stopAll,
	discoverAll,
	agent,
	enrollOn,
} = H;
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
			onEmit: (ev, data) => {
				if (ev === "push") pushed.push(data);
			},
		},
	).agent;

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const streamOf = (data: Uint8Array, piece = 64 * 1024) =>
	new ReadableStream<Uint8Array>({
		start(c) {
			for (let i = 0; i < data.length; i += piece)
				c.enqueue(data.subarray(i, i + piece));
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
	home = await startNode("home");
	relay = await startNode("relay");
	homeAgent = agentOn(home, "hotel").id;
	agentOn(relay, "romeo");
	await discoverAll();
	await until(() => relay.service.registry.find(address()) !== undefined, 5000);
	phone = await enrollOn(home);
});
afterAll(() => stopAll());

async function openUpload(
	node: Node,
	target: string,
	manifest: unknown,
): Promise<AttachmentUpload> {
	if (node === home)
		return (await node.service.acting.run(
			{ ...USER, verified: true },
			"attachments.upload",
			{ agent: target },
			manifest,
		)) as AttachmentUpload;
	const options = (await node.service.acting.options(
		USER,
		"attachments.upload",
		{ agent: target },
		manifest,
	)) as { challenge: string };
	return (await node.service.acting.run(
		USER,
		"attachments.upload",
		{ agent: target },
		manifest,
		phone.assert(options, { origin: originOf("relay") }),
	)) as AttachmentUpload;
}
const openRemote = (manifest: unknown) =>
	openUpload(relay, address(), manifest);
const recv = (
	node: Node,
	target: string,
	upload: string,
	idx: number,
	data: Uint8Array,
	offset?: number,
) =>
	node.service.attachments.receive(
		USER,
		target,
		upload,
		idx,
		streamOf(data, data.length || 1),
		offset,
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
	test("chunked upload, resume, hash check & auth guards", async () => {
		const big = Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 12345, 3);
		const small = Buffer.from("hello from the phone\n");
		const up = await openRemote(
			manifestOf("fed0000000000000000001", [
				{ name: "big.bin", data: big },
				{ name: "hi.txt", data: small, type: "text/plain" },
			]),
		);
		const a = await recv(relay, address(), up.upload, 0, big);
		const b = await recv(relay, address(), up.upload, 1, small);
		expect(a.file.size).toBe(big.length);
		expect(a.file.path.startsWith(join(home.dir, "attachments"))).toBe(true);
		expect(sha(readFileSync(a.file.path))).toBe(sha(big));
		expect(readFileSync(b.file.path, "utf8")).toBe("hello from the phone\n");
		if (process.platform !== "win32")
			expect(statSync(b.file.path).mode & 0o777).toBe(0o600);
		expect(
			(
				home.store.db
					.prepare(
						"SELECT COUNT(*) AS n FROM audit WHERE op = 'fed.attachments.chunk'",
					)
					.get() as { n: number }
			).n,
		).toBe(4);
		expect(
			JSON.parse(
				(
					home.store.db
						.prepare(
							"SELECT detail FROM audit WHERE op = 'attachments.upload.relayed'",
						)
						.get() as { detail: string }
				).detail,
			),
		).toEqual({ device: "iPhone", via: "relay" });

		const data = Buffer.concat([
			Buffer.alloc(ATTACH_LIMITS.chunkBytes, 26),
			Buffer.from("tail"),
		]);
		const resUp = await openRemote(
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
			recv(relay, address(), resUp.upload, 0, data, 0),
		).rejects.toMatchObject({ code: "conflict" });
		const saved = await recv(
			relay,
			address(),
			resUp.upload,
			0,
			data.subarray(ATTACH_LIMITS.chunkBytes),
			ATTACH_LIMITS.chunkBytes,
		);
		expect(readFileSync(saved.file.path)).toEqual(data);
		expect(
			await relay.service.attachments.progress(
				USER,
				address(),
				resUp.upload,
				0,
			),
		).toEqual(saved);

		const hashUp = await openRemote(
			manifestOf("fed0000000000000000002", [
				{ name: "a.txt", data: Buffer.from("the real file") },
			]),
		);
		await expect(
			recv(relay, address(), hashUp.upload, 0, Buffer.from("a forged file")),
		).rejects.toThrow("changed in transit");
		await expect(
			relay.service.acting.run(
				USER,
				"attachments.upload",
				{ agent: address() },
				{ nonce: "fed0000000000000000003", files: [] },
			),
		).rejects.toMatchObject({ code: "session_required" });
		await expect(
			relay.service.attachments.receive(
				{ kind: "agent", agentId: "x" },
				address(),
				"nope",
				0,
				streamOf(Buffer.from("x")),
			),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(
			recv(relay, address(), "missing", 0, Buffer.from("x")),
		).rejects.toMatchObject({ code: "not_found" });
	});

	test("image resolution & PDF preview retention stay scoped to recipient", async () => {
		const bytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
		const imgUp = await openRemote(
			manifestOf("fed-image-prompt-0001", [
				{ name: "pixel.png", data: bytes, type: "image/png" },
			]),
		);
		const imgSaved = await recv(relay, address(), imgUp.upload, 0, bytes);
		expect(imgSaved.file.imageDelivery).toBe("inline");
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
						sha256: sha(bytes),
						mimeType: "image/png",
					}),
				],
			}),
		);

		const pdfBytes = Buffer.from(SAMPLE_PDF);
		const pdfUp = await openRemote(
			manifestOf("fed-preview-pdf-00001", [
				{ name: "manual.pdf", data: pdfBytes },
			]),
		);
		const pdfSaved = await recv(relay, address(), pdfUp.upload, 0, pdfBytes);
		const key = attachedUploadId(pdfSaved.file.path)!;
		expect(home.store.uploadedImages([key], OWNER, homeAgent)).toBeNull();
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
		const previewId = `outgoing:${pdfSent.message.id}:${key}`;
		const media = await relay.service.transcripts.image(
			address(),
			previewId,
			USER,
		);
		expect([media.mediaType, media.data.equals(pdfBytes)]).toEqual([
			"application/pdf",
			true,
		]);
		const other = agentOn(home, "different-preview-agent");
		await expect(
			home.service.transcripts.image(other.id, previewId, USER),
		).rejects.toMatchObject({ code: "not_found" });
	});

	test("file viewer reads remote folder & enforces traversal/sensitive/media guards", () =>
		withTempDir("pulsar-viewer-fed-", async (folder) => {
			writeFileSync(join(folder, "notes.md"), "# notes\n");
			writeFileSync(
				join(folder, "shot.png"),
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
			);
			const ext = attachExt(home);
			try {
				const local = home.service.registerAgent(
					ext.caller,
					registration({ name: "viewer", project: "demo", cwd: folder }),
				).id;
				const remote = `${home.service.machineId}/${local}`;
				await until(() => !!relay.service.registry.find(remote), 5000);
				expect(
					(await relay.service.files.tree(remote, "", USER)).entries.map(
						(e) => e.name,
					),
				).toEqual(["notes.md", "shot.png"]);
				writeFileSync(join(folder, ".env"), "TOKEN=1\n");
				expect(
					await relay.service.files.read(remote, "notes.md", USER),
				).toMatchObject({ kind: "text", text: "# notes\n" });
				expect(
					(await relay.service.files.read(remote, "../etc/passwd", USER))
						.available,
				).toBe(false);
				expect(
					(await relay.service.files.read(remote, ".env", USER)).kind,
				).toBe("sensitive");
				expect(
					(await relay.service.files.read(remote, ".env", USER, true)).text,
				).toBe("TOKEN=1\n");
				expect(
					await relay.service.files.image(remote, "shot.png", USER),
				).toMatchObject({ mediaType: "image/png" });
				await expect(
					relay.service.files.image(remote, "notes.md", USER),
				).rejects.toMatchObject({ code: "unsupported_media" });
				expect(
					await relay.service.files.search(address(), "", USER),
				).toMatchObject({ available: false, reason: "workspace_missing" });
			} finally {
				ext.close();
			}
		}));

	test("file deep links and direct uploads stay scoped to the exact child", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const parentDir = join(home.dir, "parent-worktree");
			const childDir = join(home.dir, "child-worktree");
			const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			for (const [dir, label, byte] of [
				[parentDir, "parent", 1],
				[childDir, "child", 2],
			] as const) {
				mkdirSync(dir);
				g(dir, "init", "-q");
				writeFileSync(join(dir, "same.txt"), label);
				writeFileSync(join(dir, `${label}-only.txt`), label);
				writeFileSync(
					join(dir, "shot.png"),
					Buffer.concat([png, Buffer.from([byte])]),
				);
			}
			symlinkSync(join(parentDir, "same.txt"), join(childDir, "escape.txt"));
			const wakes: {
				requestId: string;
				sessionId: string;
				images?: { path: string; sha256: string }[];
			}[] = [];
			const ext = attachExt(home, (event, data, caller) => {
				if (event !== "wake") return;
				const wake = data as (typeof wakes)[number];
				wakes.push(wake);
				queueMicrotask(() => {
					void home.service.handle(caller, "wake_result", {
						requestId: wake.requestId,
						ok: true,
					});
				});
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
				home.service.subagents.managedInbox = (agent, key) =>
					agent.id === parent.id && key === childKey("child-file");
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
				const get = (
					node: Node,
					id: string,
					suffix: string,
					client = "phone",
				) =>
					req(client, node, `/agents/${encodeURIComponent(id)}/files${suffix}`);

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
				expect(
					(
						await get(
							relay,
							remote(child),
							"/content?path=same.txt",
							"other-file-reader",
						)
					).status,
				).toBe(403);
				expect(
					await (
						await get(relay, remote(child), "/content?path=same.txt")
					).json(),
				).toMatchObject({ agent: remote(child), text: "child" });
				expect(
					await (
						await get(relay, remote(inherited), "/content?path=same.txt")
					).json(),
				).toMatchObject({ text: "parent" });
				expect(
					await (await get(relay, remote(child), "?q=only")).json(),
				).toMatchObject({ items: [{ path: "child-only.txt" }] });
				expect(
					await (
						await get(relay, remote(child), "/content?path=escape.txt")
					).json(),
				).toMatchObject({ available: false });
				expect(
					await (
						await get(
							relay,
							remote(child),
							"/content?path=../parent-worktree/same.txt",
						)
					).json(),
				).toMatchObject({ available: false });

				const data = Buffer.concat([png, Buffer.from([3])]);
				const manifest = manifestOf("direct-child-scope-0001", [
					{ name: "pixel.png", data, type: "image/png" },
				]);
				const attach = (id: string) =>
					`/agents/${encodeURIComponent(id)}/attachments`;
				const sign = async () => {
					const ch = await req("phone", relay, "/acting/options", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							op: "attachments.upload",
							agent: remote(child),
							params: manifest,
						}),
					});
					return phone.assert((await ch.json()) as { challenge: string }, {
						origin: originOf("relay"),
					});
				};
				const upload = (id: string, sig?: unknown) =>
					req("phone", relay, attach(id), {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ manifest, assertion: sig }),
					});
				expect((await upload(remote(parent.id), await sign())).status).not.toBe(
					200,
				);
				const { upload: uploadId } = (await (
					await upload(remote(child), await sign())
				).json()) as AttachmentUpload;
				expect(
					(
						await req(
							"other-file-reader",
							home,
							`${attach(child)}/${uploadId}/0`,
							{ method: "PUT", body: data },
						)
					).status,
				).toBe(403);
				const { file } = (await (
					await req("phone", relay, `${attach(remote(child))}/${uploadId}/0`, {
						method: "PUT",
						body: data,
					})
				).json()) as { file: { path: string; imageRef: string } };
				expect(
					home.store.uploadedImages([file.imageRef], OWNER, parent.id),
				).toBeNull();
				const direct = await relay.service.app.send(USER, {
					ids: [remote(child)],
					body: "for child",
					imageRefs: [file.imageRef],
				});
				if (direct.dryRun) throw Error("expected message");
				await until(
					() => home.store.receiptsFor(direct.message.id).length === 1,
				);
				expect(
					home.store.receiptsFor(direct.message.id).map((r) => r.agentId),
				).toEqual([child]);

				const largeImage = Buffer.concat([
					png,
					Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 23, 4),
				]);
				const grant = await openUpload(
					relay,
					remote(inlineChild),
					manifestOf("direct-child-inline-0001", [
						{ name: "inline.png", data: largeImage, type: "image/png" },
					]),
				);
				const image = await recv(
					relay,
					remote(inlineChild),
					grant.upload,
					0,
					largeImage,
				);
				expect(image.file.imageDelivery).toBe("inline");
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

	test.each(["antigravity", "claude", "codex", "pi"] as const)(
		"%s parent relays signed files to the exact child",
		(harness) =>
			withEnv({ PULSAR_HOME: home.dir }, async () => {
				const frames: unknown[] = [];
				const ext = attachExt(home, (ev, data) => {
					if (ev === "push") frames.push(data);
				});
				const session = "44444444-1234-4222-8333-444455556666";
				const left =
					harness === "claude"
						? "11111111111111111"
						: "11111111-1234-4222-8333-444455556666";
				const right =
					harness === "claude"
						? "22222222222222222"
						: "22222222-1234-4222-8333-444455556666";
				const sessionOf = (id: string) =>
					harness === "codex" ? `${session}:subagent:${id}` : id;
				const pluginKey = (n: string) => n.slice(0, 17);
				const piDir = join(home.dir, "pi-child-attachments");
				const piPath = (uuid: string) =>
					join(piDir, "sessions", "--relay--", `native_${uuid}.jsonl`);
				await withEnv(
					harness === "pi" ? { PI_CODING_AGENT_DIR: piDir } : {},
					async () => {
						if (harness === "pi") {
							mkdirSync(dirname(piPath(session)), { recursive: true });
							writeFileSync(
								piPath(session),
								jsonl(
									piSession(session, { cwd: home.dir }),
									...[left, right].map((id) => ({
										type: "custom",
										customType: "subagents:record",
										data: {
											id: pluginKey(id),
											type: "reviewer",
											status: "completed",
											startedAt: Date.now() - 2000,
											completedAt: Date.now(),
											sessionFile: piPath(id),
										},
									})),
								),
							);
							for (const id of [left, right])
								writeFileSync(
									piPath(id),
									jsonl(
										piSession(id, {
											cwd: home.dir,
											parentSession: piPath(session),
										}),
									),
								);
						}
						const parent = home.service.registerAgent(
							ext.caller,
							registration({
								harness,
								...(harness === "pi"
									? {
											pid: process.pid,
											sessionId: null,
											resumeKey: `pi:${session}`,
											sessionFile: piPath(session),
											meta: {},
										}
									: { sessionId: session, meta: { acp: "1", acpImage: "1" } }),
							}),
						);
						try {
							if (harness !== "pi")
								seedAcpChildren(
									parent.harness,
									session,
									[left, right].map(sessionOf).map((sid) =>
										acpChildRecord(sid, {
											name: "same name",
											state: harness === "antigravity" ? "idle" : "done",
											finishedAt: Date.now(),
											startedAt: Date.now(),
											updatedAt: Date.now(),
										}),
									),
								);
							await home.service.subagents.refresh(parent.id);
							const local = (n: string) =>
								`${parent.id}/sub:${harness === "pi" ? pluginKey(n) : sha(Buffer.from(sessionOf(n)))}`;
							const remote = (id: string) => `${home.service.machineId}/${id}`;
							await until(
								() => !!relay.service.registry.find(remote(parent.id)),
							);
							const data = [
								Buffer.from("89504e470d0a1a0a00000000", "hex"),
								Buffer.from("Forwarded text file."),
							];
							const manifest = manifestOf(
								"forward-exact-child-0001",
								[
									{ name: "photo.png", data: data[0]!, type: "image/png" },
									{ name: "guide.txt", data: data[1]!, type: "text/plain" },
								],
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

							const upload = await openUpload(
								relay,
								remote(parent.id),
								manifest,
							);
							const files = await Promise.all(
								data.map(
									async (b, i) =>
										(await recv(relay, remote(parent.id), upload.upload, i, b))
											.file,
								),
							);
							const forwardRefs = files.map((f) => f.forwardRef!);
							expect(
								home.store.uploadedImages(forwardRefs, OWNER, local(left)),
							).toBeNull();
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
							await expect(send(remote(parent.id))).rejects.toMatchObject({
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
							expect(frame.text).toContain(
								harness === "pi"
									? `"resume":"${pluginKey(left)}"`
									: `"${left}"`,
							);
							expect(frame.text).not.toContain(right);
							expect(frame.text).toContain("Leave file reads to the child.");
						} finally {
							ext.close();
						}
					},
				);
			}),
	);
});
