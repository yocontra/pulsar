import { execFile, execFileSync } from "node:child_process";

const [MAC, REMOTE] = [process.env.MAC_URL, process.env.REMOTE_URL];
if (!MAC || !REMOTE) {
	console.error("Set MAC_URL and REMOTE_URL");
	process.exit(2);
}
const [REMOTE_MACHINE, CONTAINER] = [
	process.env.REMOTE_MACHINE ?? "pulsar-meshnode",
	process.env.CONTAINER ?? "pulsar-meshnode",
];
const [FAKE, pause, VIA] = [
	`machine=${REMOTE_MACHINE} live-test`,
	!process.argv.includes("--no-pause"),
	process.env.VIA_CONTAINER,
];
const VIA_SCRIPT = `let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{const r=JSON.parse(s);const res=await fetch(r.url,r.init);process.stdout.write(JSON.stringify({status:res.status,text:await res.text()}));});`;
let failed = 0;
const result = (ok: boolean, name: string, detail = "") => {
	if (!ok) failed++;
	console.log(
		`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
	);
};

const viaFetch = (url: string, init: RequestInit) =>
	new Promise<{ status: number; text: string }>((resolve, reject) => {
		const args = [
			"exec",
			"-i",
			"-u",
			"dev",
			...(process.env.VIA_CA
				? ["-e", `NODE_EXTRA_CA_CERTS=${process.env.VIA_CA}`]
				: []),
			VIA!,
			"node",
			"-e",
			VIA_SCRIPT,
		];
		const p = execFile("docker", args, { maxBuffer: 64e6 }, (err, out) =>
			err ? reject(err) : resolve(JSON.parse(out)),
		);
		p.stdin?.end(JSON.stringify({ url, init }));
	});

async function api<T = Record<string, unknown>>(
	base: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; body: T }> {
	const init: RequestInit = {
		method: body !== undefined ? "POST" : "GET",
		headers: {
			"X-Pulsar": "1",
			...(body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	};
	const res = VIA
		? await viaFetch(`${base}/api/v1${path}`, init)
		: await fetch(`${base}/api/v1${path}`, init).then(async (r) => ({
				status: r.status,
				text: await r.text(),
			}));
	try {
		return { status: res.status, body: JSON.parse(res.text) as T };
	} catch {
		return { status: res.status, body: res.text as T };
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(
	what: () => Promise<T | null | undefined | false>,
	ms: number,
): Promise<T | null> {
	for (const end = Date.now() + ms; Date.now() < end; ) {
		const v = await what();
		if (v) return v;
		await sleep(1000);
	}
	return null;
}

await until(
	async () =>
		(await api<{ machines: number }>(MAC, "/hello")).body.machines >= 2,
	60_000,
);
for (const [label, base] of [
	["Mac", MAC],
	["remote", REMOTE],
] as const) {
	const h = await api<{ machine: string; machines: number; version: string }>(
		base,
		"/hello",
	);
	result(
		h.status === 200 && h.body.machines >= 2,
		`${label} /hello: ${h.body.machine} pulsar ${h.body.version}, ${h.body.machines} machines`,
	);
	const tree = await api<{ items: { label: string; link: string }[] }>(
		base,
		"/tree?group=machines",
	);
	const names = (tree.body.items ?? []).map((n) => `${n.label}(${n.link})`);
	result(
		names.length >= 2,
		`${label} pool tree lists both machines`,
		names.join(", "),
	);
}

const remote = await until(
	async () =>
		(
			await api<{ items: { id: string; name: string }[] }>(
				MAC,
				`/agents?selector=${encodeURIComponent(FAKE)}&limit=100&sort=name`,
			)
		).body.items?.length
			? (
					await api<{ items: { id: string; name: string }[] }>(
						MAC,
						`/agents?selector=${encodeURIComponent(FAKE)}&limit=100&sort=name`,
					)
				).body.items
			: null,
	30_000,
);
result(
	Boolean(remote),
	"Mac lists the remote fake agents",
	`${remote?.length ?? 0}`,
);
const [reviewer, fixer] = [
	remote?.find((a) => a.name === "reviewer"),
	remote?.find((a) => a.name === "fixer"),
];
if (!reviewer || !fixer) {
	console.log(
		"fake agents missing on the remote node; run fake-agents.ts there",
	);
	process.exit(1);
}

const waitReply = (id: string, ms: number) =>
	until(
		async () =>
			(
				await api<{ items: { reply?: string }[] }>(
					MAC,
					`/messages/${encodeURIComponent(id)}/receipts`,
				)
			).body.items?.find((i) => i.reply)?.reply ?? null,
		ms,
	);

const sent = await api<{ message: { id: string } }>(MAC, "/send", {
	ids: [reviewer.id],
	body: `live check ${Date.now()}`,
	expectReply: true,
});
const reply =
	sent.status === 200 ? await waitReply(sent.body.message.id, 30_000) : null;
result(
	Boolean(reply?.startsWith("reviewer got:")),
	"Mac → remote send: receipt and reply come back",
	reply ?? `status ${sent.status}`,
);

const page = await api<{ events: { text: string }[] }>(
	MAC,
	`/agents/${encodeURIComponent(fixer.id)}/transcript`,
);
const texts = (page.body.events ?? []).map((e) => e.text).join("\n");
result(
	page.status === 200 &&
		texts.includes("refresh") &&
		texts.includes("live line"),
	"remote transcript through the Mac (history + live lines)",
	`${page.body.events?.length ?? 0} events`,
);

const stop = await api<{ error?: { code: string } }>(
	MAC,
	`/agents/${encodeURIComponent(reviewer.id)}/stop`,
	{},
);
result(
	stop.status === 401 && stop.body.error?.code === "session_required",
	"stop of a remote agent without a session → 401 session_required",
	`${stop.status} ${stop.body.error?.code ?? ""}`,
);

const dry = await api<{ count: number; breakdown: { machine: string }[] }>(
	MAC,
	"/send",
	{ to: FAKE, body: "dry", dryRun: true },
);
result(
	dry.status === 200 &&
		dry.body.count === remote!.length &&
		dry.body.breakdown?.[0]?.machine === REMOTE_MACHINE,
	"broadcast dry run counts the remote fake agents per machine",
	`${dry.body.count} on ${dry.body.breakdown?.map((b) => b.machine).join(",")}`,
);

if (pause) {
	execFileSync("docker", ["pause", CONTAINER]);
	console.log(`… ${CONTAINER} paused`);
	let msgId: string | null = null;
	try {
		const s = await api<{
			message: { id: string };
			receipts: { state: string; detail: string | null }[];
		}>(MAC, "/send", {
			ids: [reviewer.id],
			body: `while away ${Date.now()}`,
			expectReply: true,
		});
		const first = s.body.receipts?.[0];
		result(
			s.status === 200,
			"send while the remote node is away is accepted",
			`${first?.state ?? s.status} ${first?.detail ?? ""}`,
		);
		msgId = s.body.message?.id ?? null;
		await sleep(5000);
	} finally {
		execFileSync("docker", ["unpause", CONTAINER]);
		console.log(`… ${CONTAINER} unpaused`);
	}
	const after = msgId ? await waitReply(msgId, 120_000) : null;
	result(
		Boolean(after),
		"after unpause the outbox delivers and the reply comes back",
		after ?? "no reply within 120 s",
	);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
