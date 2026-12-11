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
const {
	OWNER,
	USER,
	tailnet,
	originOf,
	startNode: startFedNode,
	stopAll,
	discoverAll,
	agent,
	enrollOn,
} = createFedHarness("attach-fed");
const startNode = (name: string) =>
	startFedNode(name, {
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
			onEmit: (event, data) => {
				if (event === "push") pushed.push(data);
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
	if (node === home) {
		return (await node.service.acting.run(
			{ ...USER, verified: true },
			"attachments.upload",
			{ agent: target },
			manifest,
		)) as AttachmentUpload;
	}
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
	test("one proof, chunked bytes, saved on the home node", async () => {
		const big = Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 12345, 3);
		const small = Buffer.from("hello from the phone\n");
		const up = await openRemote(
			manifestOf("fed0000000000000000001", [
				{ name: "big.bin", data: big },
				{ name: "hi.txt", data: small, type: "text/plain" },
			]),
		);
		const a = await relay.service.attachments.receive(
			USER,
			address(),
			up.upload,
			0,
			streamOf(big, big.length),
		);
		const b = await relay.service.attachments.receive(
			USER,
			address(),
			up.upload,
			1,
			streamOf(small),
		);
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
		const relayed = home.store.db
			.prepare(
				"SELECT detail FROM audit WHERE op = 'attachments.upload.relayed'",
			)
			.get() as { detail: string };
		expect(JSON.parse(relayed.detail)).toEqual({
			device: "iPhone",
			via: "relay",
		});
	});

	test("an interrupted upload resumes from the home machine's confirmed byte offset", async () => {
		const data = Buffer.concat([
			Buffer.alloc(ATTACH_LIMITS.chunkBytes, 26),
			Buffer.from("saved only after checking the whole hash"),
		]);
		const up = await openRemote(
			manifestOf("federated-resume-bytes-01", [{ name: "resume.bin", data }]),
		);
		expect(up.resumable).toBe(true);
		const readProgress = () =>
			relay.service.attachments.progress(USER, address(), up.upload, 0);
		let read = false;
		const interrupted = new ReadableStream(
			{
				pull(controller) {
					if (read) throw new Error("fixture transfer interrupted");
					read = true;
					controller.enqueue(data.subarray(0, ATTACH_LIMITS.chunkBytes));
				},
			},
			{ highWaterMark: 0 },
		);
		await expect(
			relay.service.attachments.receive(
				USER,
				address(),
				up.upload,
				0,
				interrupted,
				0,
			),
		).rejects.toThrow("fixture transfer interrupted");
		expect(await readProgress()).toEqual({
			received: ATTACH_LIMITS.chunkBytes,
			file: null,
		});
		await expect(
			relay.service.attachments.receive(
				USER,
				address(),
				up.upload,
				0,
				streamOf(data),
				0,
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await readProgress()).toEqual({
			received: ATTACH_LIMITS.chunkBytes,
			file: null,
		});
		const saved = await relay.service.attachments.receive(
			USER,
			address(),
			up.upload,
			0,
			streamOf(data.subarray(ATTACH_LIMITS.chunkBytes)),
			ATTACH_LIMITS.chunkBytes,
		);
		expect(saved.received).toBe(data.length);
		expect(readFileSync(saved.file.path)).toEqual(data);
		expect(await readProgress()).toEqual(saved);
	});

	test("the remote home resolves an uploaded image only for the identified recipient and sender", async () => {
		const bytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
		const upload = await openRemote(
			manifestOf("fed-image-prompt-0001", [
				{ name: "pixel.png", data: bytes, type: "image/png" },
			]),
		);
		const saved = await relay.service.attachments.receive(
			USER,
			address(),
			upload.upload,
			0,
			streamOf(bytes),
		);
		expect(saved.file.imageDelivery).toBe("inline");
		const imageRefs = [saved.file.imageRef!];
		const sent = await relay.service.app.send(USER, {
			ids: [address()],
			imageRefs,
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
					{
						expiresAt: expect.any(Number),
						path: saved.file.path,
						sha256: sha(bytes),
						mimeType: "image/png",
						size: bytes.length,
					},
				],
			}),
		);
		expect(home.store.getMessage(sent.message.id)?.body).toContain(
			`Attached: ${saved.file.path} (image/png,`,
		);
		expect(home.store.getMessage(sent.message.id)?.imageRefs).toEqual(
			imageRefs,
		);
	});

	test("a signed PDF stays on the target machine and opens through the peer after the upload is gone", async () => {
		const bytes = Buffer.from(SAMPLE_PDF);
		const upload = await openRemote(
			manifestOf("fed-preview-pdf-00001", [
				{ name: "manual.pdf", data: bytes },
			]),
		);
		const saved = await relay.service.attachments.receive(
			USER,
			address(),
			upload.upload,
			0,
			streamOf(bytes),
		);
		const key = attachedUploadId(saved.file.path)!;
		expect(saved.file.imageRef).toBeUndefined();
		expect(home.store.uploadedImages([key], OWNER, homeAgent)).toBeNull();
		const sent = await relay.service.app.send(USER, {
			ids: [address()],
			body: `Read this file\n\n${attachedLine(saved.file)}`,
		});
		if (sent.dryRun) throw Error("expected send");
		await until(
			() =>
				home.store.outgoingPreviews(homeAgent, sent.message.id).length === 1,
		);
		rmSync(saved.file.path);
		const id = `outgoing:${sent.message.id}:${key}`;
		const media = await relay.service.transcripts.image(address(), id, USER);
		expect(media.mediaType).toBe("application/pdf");
		expect(media.data.equals(bytes)).toBe(true);
		const other = agentOn(home, "different-preview-agent");
		await expect(
			home.service.transcripts.image(other.id, id, USER),
		).rejects.toMatchObject({ code: "not_found" });
	});

	test("bytes that don't match the signed hash are not kept", async () => {
		const up = await openRemote(
			manifestOf("fed0000000000000000002", [
				{ name: "a.txt", data: Buffer.from("the real file") },
			]),
		);
		await expect(
			relay.service.attachments.receive(
				USER,
				address(),
				up.upload,
				0,
				streamOf(Buffer.from("a forged file")),
			),
		).rejects.toThrow("changed in transit");
	});

	test("no upload without the home node's proof; an agent never uploads", async () => {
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
			relay.service.attachments.receive(
				USER,
				address(),
				"made-up-upload",
				0,
				streamOf(Buffer.from("x")),
			),
		).rejects.toMatchObject({ code: "not_found" });
	});

	test("the file viewer reads a remote agent's folder through its home node", () =>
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
				await until(
					() => relay.service.registry.find(remote) !== undefined,
					5000,
				);
				const t = await relay.service.files.tree(remote, "", USER);
				expect(t).toMatchObject({ agent: remote, available: true });
				expect(t.entries.map((e) => e.name)).toEqual(["notes.md", "shot.png"]);
				expect(
					await relay.service.files.read(remote, "notes.md", USER),
				).toMatchObject({
					agent: remote,
					kind: "text",
					text: "# notes\n",
					repoPath: null,
				});
				expect(
					(await relay.service.files.read(remote, "../etc/passwd", USER))
						.available,
				).toBe(false);
				writeFileSync(join(folder, ".env"), "TOKEN=1\n");
				expect(
					(await relay.service.files.read(remote, ".env", USER)).kind,
				).toBe("sensitive");
				expect(
					(await relay.service.files.read(remote, ".env", USER, true)).text,
				).toBe("TOKEN=1\n");
				const img = await relay.service.files.image(remote, "shot.png", USER);
				expect(img.mediaType).toBe("image/png");
				expect(img.data.length).toBe(10);
				await expect(
					relay.service.files.image(remote, "notes.md", USER),
				).rejects.toMatchObject({ code: "unsupported_media" });
			} finally {
				ext.close();
			}
		}));

	test("file deep links and uploads stay scoped to the exact child on its home node", () =>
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
				const childKey = (sessionId: string) => sha(Buffer.from(sessionId));
				home.service.subagents.managedInbox = (agent, key) =>
					agent.id === parent.id && key === childKey("child-file");
				const child = `${parent.id}/sub:${childKey("child-file")}`;
				const inherited = `${parent.id}/sub:${childKey("child-inherited")}`;
				const inlineChild = `${parent.id}/sub:${childKey("child-inline")}`;
				const missing = `${parent.id}/sub:missing`;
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

				expect(home.service.subagents.cached(parent.id)).toEqual([]);
				expect(home.service.registry.get(child)).toBeUndefined();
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
						{
							sessionId: "child-inherited",
							cwd: null,
							state: "done" as const,
						},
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
				for (const [node, id] of [
					[home, child],
					[relay, remote(child)],
				] as const)
					expect(
						(await get(node, id, "/content?path=same.txt", "other-file-reader"))
							.status,
					).toBe(403);
				const read = async (node: Node, id: string, path: string) => {
					const res = await get(
						node,
						id,
						`/content?path=${encodeURIComponent(path)}`,
					);
					expect(res.status).toBe(200);
					return res.json();
				};
				expect(await read(relay, remote(child), "same.txt")).toMatchObject({
					agent: remote(child),
					text: "child",
				});
				expect(await read(home, parent.id, "same.txt")).toMatchObject({
					text: "parent",
				});
				expect(await read(home, child, "same.txt")).toMatchObject({
					text: "child",
				});
				expect(await read(relay, remote(inherited), "same.txt")).toMatchObject({
					text: "parent",
				});
				for (const [node, id] of [
					[home, child],
					[relay, remote(child)],
				] as const) {
					const search = await get(node, id, "?q=only");
					expect(search.status).toBe(200);
					expect(await search.json()).toMatchObject({
						agent: id,
						items: [{ path: "child-only.txt", kind: "file" }],
					});
					const tree = await get(node, id, "/tree");
					expect(tree.status).toBe(200);
					expect(await tree.json()).toMatchObject({
						agent: id,
						entries: ["child-only.txt", "same.txt", "shot.png"].map((name) => ({
							name,
							kind: "file",
						})),
					});
					const image = await get(node, id, "/content?path=shot.png&raw=1");
					expect(image.status).toBe(200);
					expect(image.headers.get("Content-Type")).toBe("image/png");
					expect(Buffer.from(await image.arrayBuffer())).toEqual(
						Buffer.concat([png, Buffer.from([2])]),
					);
					expect(await read(node, id, "escape.txt")).toMatchObject({
						available: false,
					});
					expect(
						await read(node, id, "../parent-worktree/same.txt"),
					).toMatchObject({ available: false });
				}
				expect(
					(await get(home, missing, "/content?path=same.txt")).status,
				).toBe(404);
				expect(
					(await get(relay, remote(missing), "/content?path=same.txt")).status,
				).toBe(404);
				const data = Buffer.concat([png, Buffer.from([3])]);
				const manifest = manifestOf("direct-child-scope-0001", [
					{ name: "pixel.png", data, type: "image/png" },
				]);
				const options = (agent: string) =>
					req("phone", relay, "/acting/options", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							op: "attachments.upload",
							agent,
							params: manifest,
						}),
					});
				const attach = (id: string) =>
					`/agents/${encodeURIComponent(id)}/attachments`;
				const upload = (agent: string, assertion?: unknown) =>
					req("phone", relay, attach(agent), {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ manifest, assertion }),
					});
				const put = (
					node: Node,
					agent: string,
					uploadId: string,
					login = "phone",
				) =>
					req(login, node, `${attach(agent)}/${uploadId}/0`, {
						method: "PUT",
						body: data,
					});
				expect((await options(remote(missing))).status).toBe(404);
				expect((await options(remote(inherited))).status).toBe(404);
				expect((await upload(remote(child))).status).not.toBe(200);
				const sign = async () => {
					const challenge = await options(remote(child));
					expect(challenge.status).toBe(200);
					return phone.assert(
						(await challenge.json()) as { challenge: string },
						{ origin: originOf("relay") },
					);
				};
				expect((await upload(remote(parent.id), await sign())).status).not.toBe(
					200,
				);
				const opened = await upload(remote(child), await sign());
				expect(opened.status).toBe(200);
				const { upload: uploadId } = (await opened.json()) as AttachmentUpload;
				expect((await put(relay, remote(parent.id), uploadId)).status).toBe(
					404,
				);
				expect((await put(home, inherited, uploadId)).status).toBe(404);
				expect(
					(await put(home, child, uploadId, "other-file-reader")).status,
				).toBe(403);
				const saved = await put(relay, remote(child), uploadId);
				expect(saved.status).toBe(200);
				const { file } = (await saved.json()) as {
					file: { path: string; imageRef: string; imageDelivery?: string };
				};
				expect(readFileSync(file.path)).toEqual(data);
				expect(file.imageDelivery).toBe("path");
				expect(
					home.store.uploadedImages([file.imageRef], OWNER, child),
				).toHaveLength(1);
				expect(
					home.store.uploadedImages([file.imageRef], OWNER, parent.id),
				).toBeNull();

				const direct = await relay.service.app.send(USER, {
					ids: [remote(child)],
					body: "for the exact child",
					imageRefs: [file.imageRef],
				});
				if (direct.dryRun) throw Error("expected message");
				await until(
					() => home.store.receiptsFor(direct.message.id).length === 1,
				);
				expect(home.store.getMessage(direct.message.id)?.body).toContain(
					`Attached: ${file.path} (image/png,`,
				);
				expect(home.store.getMessage(direct.message.id)?.imageRefs).toEqual([
					file.imageRef,
				]);
				expect(
					home.store.receiptsFor(direct.message.id).map((r) => r.agentId),
				).toEqual([child]);
				await expect(
					home.service.app.send(USER, {
						ids: [child],
						viaParent: true,
						body: "a child image cannot move to the parent",
						imageRefs: [file.imageRef],
					}),
				).rejects.toMatchObject({ code: "bad_request" });
				await expect(
					relay.service.app.send(USER, {
						ids: [remote(child)],
						viaParent: true,
						body: "a child upload stays with that child",
						imageRefs: [file.imageRef],
					}),
				).rejects.toMatchObject({ code: "bad_request" });

				const local = await openUpload(home, child, manifest);
				expect((await put(home, child, local.upload)).status).toBe(200);
				const largeImage = Buffer.concat([
					png,
					Buffer.alloc(ATTACH_LIMITS.chunkBytes * 2 + 23, 4),
				]);
				const inlineManifest = manifestOf("direct-child-inline-0001", [
					{ name: "inline.png", data: largeImage, type: "image/png" },
				]);
				for (const [node, id] of [
					[home, inlineChild],
					[relay, remote(inlineChild)],
				] as const) {
					const grant = await openUpload(node, id, inlineManifest);
					const image = await node.service.attachments.receive(
						USER,
						id,
						grant.upload,
						0,
						streamOf(largeImage, ATTACH_LIMITS.chunkBytes - 7),
					);
					expect(image.file.imageDelivery).toBe("inline");
					expect(readFileSync(image.file.path)).toEqual(largeImage);
					const sent = await node.service.app.send(USER, {
						ids: [id],
						imageRefs: [image.file.imageRef!],
					});
					if (sent.dryRun) throw Error("expected message");
					await until(
						() =>
							home.store.receipt(sent.message.id, inlineChild)?.state ===
							"delivered",
					);
					expect(wakes.at(-1)).toMatchObject({
						sessionId: "child-inline",
						images: [{ path: image.file.path, sha256: sha(largeImage) }],
					});
					expect(
						home.store.uploadedImages([image.file.imageRef!], OWNER, child),
					).toBeNull();
				}
				expect(wakes).toHaveLength(2);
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

	const providers = ["antigravity", "claude", "codex", "pi"] as const;
	test.each(providers)(
		"%s parent relays signed files to the exact child",
		(harness) =>
			withEnv({ PULSAR_HOME: home.dir }, async () => {
				const frames: unknown[] = [];
				const ext = attachExt(home, (event, data) => {
					if (event === "push") frames.push(data);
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
				const pluginKey = (native: string) => native.slice(0, 17);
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
							if (harness !== "pi") {
								seedAcpChildren(
									parent.harness,
									session,
									[left, right].map(sessionOf).map((sessionId) =>
										acpChildRecord(sessionId, {
											name: "same name",
											state: harness === "antigravity" ? "idle" : "done",
											finishedAt: Date.now(),
											startedAt: Date.now(),
											updatedAt: Date.now(),
										}),
									),
								);
							}
							await home.service.subagents.refresh(parent.id);
							const local = (native: string) =>
								`${parent.id}/sub:${harness === "pi" ? pluginKey(native) : sha(Buffer.from(sessionOf(native)))}`;
							const remote = (id: string) => `${home.service.machineId}/${id}`;
							await until(
								() => !!relay.service.registry.find(remote(parent.id)),
							);
							const data = [
								Buffer.from("89504e470d0a1a0a00000000", "hex"),
								Buffer.from("Forwarded text file."),
							];
							for (const [node, parentId, childId, sibling] of [
								[home, parent.id, local(left), local(right)],
								[
									relay,
									remote(parent.id),
									remote(local(left)),
									remote(local(right)),
								],
							] as const) {
								const manifest = manifestOf(
									"forward-exact-child-0001",
									[
										{ name: "photo.png", data: data[0]!, type: "image/png" },
										{ name: "guide.txt", data: data[1]!, type: "text/plain" },
									],
									{ forwardTo: local(left) },
								);
								if (node === relay) {
									const opts = (await node.service.acting.options(
										USER,
										"attachments.upload",
										{ agent: parentId },
										manifest,
									)) as { challenge: string };
									await expect(
										node.service.acting.run(
											USER,
											"attachments.upload",
											{ agent: parentId },
											{ ...manifest, forwardTo: local(right) },
											phone.assert(opts, { origin: originOf("relay") }),
										),
									).rejects.toMatchObject({ code: "bad_assertion" });
								}
								const upload = await openUpload(node, parentId, manifest);
								const files = await Promise.all(
									data.map(
										async (bytes, i) =>
											(
												await node.service.attachments.receive(
													USER,
													parentId,
													upload.upload,
													i,
													streamOf(bytes),
												)
											).file,
									),
								);
								const forwardRefs = files.map((file) => file.forwardRef!);
								expect(files.every((f) => !!f.forwardRef && !f.imageRef)).toBe(
									true,
								);
								expect(
									home.store.uploadedImages(forwardRefs, OWNER, parent.id),
								).toBeNull();
								expect(
									home.store.uploadedImages(forwardRefs, OWNER, local(left)),
								).toBeNull();
								await expect(
									home.service.attachments.forwardLines(
										"someone-else@example.com",
										parent.id,
										local(left),
										forwardRefs,
									),
								).rejects.toMatchObject({ code: "bad_request" });
								if (harness === "pi") {
									const lookup = (sdk: string) =>
										home.service.attachments.forwardLines(
											OWNER,
											parent.id,
											local(left),
											forwardRefs,
											sdk,
										);
									await expect(lookup(right)).rejects.toMatchObject({
										code: "bad_request",
									});
									expect(await lookup(left)).toHaveLength(2);
								}
								const send = (id: string) =>
									node.service.app.send(USER, {
										ids: [id],
										body: "Share both files",
										viaParent: true,
										forwardRefs,
									});
								await expect(send(sibling)).rejects.toMatchObject({
									code: "bad_request",
								});
								await expect(send(parentId)).rejects.toMatchObject({
									code: "bad_request",
								});
								await expect(
									node.service.app.send(USER, {
										ids: [childId],
										viaParent: true,
										imageRefs: forwardRefs,
									}),
								).rejects.toMatchObject({ code: "bad_request" });
								const first = files[0]!;
								writeFileSync(first.path, Buffer.alloc(first.size, 9));
								await expect(send(childId)).rejects.toMatchObject({
									code: "bad_request",
								});
								writeFileSync(first.path, data[0]!);
								const sent = await send(childId);
								if (sent.dryRun) throw Error("expected send");
								await until(() =>
									frames.some(
										(f) =>
											(f as { message?: { id?: string } }).message?.id ===
											sent.message.id,
									),
								);
								const frame = frames.find(
									(f) =>
										(f as { message?: { id?: string } }).message?.id ===
										sent.message.id,
								);
								const text = (frame as { text: string }).text;
								if (harness === "pi") {
									expect(text).toContain(`"resume":"${pluginKey(left)}"`);
									expect(text).toContain(left);
								} else expect(text).toContain(`"${left}"`);
								expect(text).not.toContain(right);
								expect(text).toContain("Leave file reads to the child.");
								expect(frame).not.toHaveProperty("images");
								for (const [i, file] of files.entries()) {
									expect(readFileSync(file.path)).toEqual(data[i]!);
									expect(text).toContain(
										harness === "pi"
											? JSON.stringify(file.path).slice(1, -1)
											: file.path,
									);
								}
								expect(
									home.store
										.receiptsFor(sent.message.id)
										.map(({ agentId }) => agentId),
								).toEqual([parent.id]);
							}
							expect(frames).toHaveLength(2);
						} finally {
							ext.close();
						}
					},
				);
			}),
	);

	test("@ files of a remote agent come from its home node", async () => {
		const r = await relay.service.files.search(address(), "", USER);
		expect(r).toMatchObject({
			agent: address(),
			available: false,
			reason: "workspace_missing",
		});
	});
});
