import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SensitiveSession } from "../../src/harnesses/sensitive.ts";

const root = await mkdtemp(join(tmpdir(), "pulsar-kiro-"));
process.env.PULSAR_HOME = join(root, "state");
const marker = crypto.randomUUID();
async function run(id?: string) {
	const session: SensitiveSession = new SensitiveSession("kiro", root, () => {
		for (const card of session.view().permissions) {
			const allow = card.options.find((o) => /allow|approve/i.test(o.label));
			if (
				card.title.startsWith("Write File") &&
				card.title.includes(join(root, "example.txt")) &&
				allow
			)
				session.decide(card.id, allow.id);
			else session.decide(card.id);
		}
	});
	const timer = setTimeout(() => session.close(), 90000);
	try {
		await session.open(id);
		if (id) {
			assert.equal(session.view().sessionId, id);
			assert(
				session.view().lines.some((l) => l.text.includes(marker)),
				"History was not replayed",
			);
			await session.prompt(`Reply only with ${marker}. No tools.`);
		} else await session.prompt(`Reply only with ${marker}. Do not use tools.`);
		assert(
			session
				.view()
				.lines.filter((l) => l.role === "assistant")
				.at(-1)
				?.text.includes(marker),
			"Missing response",
		);
		if (id) {
			await session.prompt(
				`Create example.txt in the current directory with only ${marker} using the file write tool. No other operations.`,
			);
			assert.equal(
				(await readFile(join(root, "example.txt"), "utf8")).trim(),
				marker,
			);
		}
		assert(!(await readdir(root)).includes("state"));
		return session.view().sessionId;
	} finally {
		clearTimeout(timer);
		session.close();
	}
}
try {
	const id = await run();
	console.log("Kiro sensitive prompt passed");
	await run(id);
	console.log("Kiro replay, follow-up and file edit passed");
} finally {
	await rm(root, { recursive: true, force: true });
}
