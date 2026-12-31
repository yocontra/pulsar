import { createInterface } from "node:readline";
import { SensitiveSession } from "../harnesses/sensitive.ts";
import { protect } from "../service/sensitive-policy.ts";

export async function sensitiveCli(
	harness: string,
	cwd: string,
	resume?: string,
) {
	const input = createInterface({ input: process.stdin, terminal: false });
	let output = "";
	const session: SensitiveSession = new SensitiveSession(harness, cwd, () => {
		const state = session.view();
		const now = state.lines.map((l) => l.text).join("\n");
		if (now !== output)
			process.stdout.write(
				now.startsWith(output) ? now.slice(output.length) : now,
			);
		output = now;
		const card = state.permissions[0];
		if (card)
			console.error(
				"\n",
				card.title,
				card.options.map((o, i) => `${i + 1} ${o.label}`).join(" / "),
				"0 Cancel",
			);
	});
	const stop = () => {
		session.close();
		input.close();
	};
	process.once("SIGINT", stop);
	try {
		await session.open(resume);
		await protect(
			"session",
			JSON.stringify([harness, session.view().sessionId]),
		);
		console.error("Sensitive session", session.view().sessionId);
		for await (const line of input) {
			const state = session.view();
			const card = state.permissions[0];
			if (line === "/quit") break;
			if (line === "/stop") session.cancel();
			else if (card)
				session.decide(card.id, card.options[Number(line) - 1]?.id);
			else if (!state.active && line.trim())
				void session.prompt(line).catch(stop);
		}
	} finally {
		process.off("SIGINT", stop);
		stop();
	}
}
