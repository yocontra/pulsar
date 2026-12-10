import { join } from "node:path";
import { withReadOnlyDb } from "../sqlite.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";
import { message, repeated, utf8 } from "./antigravity-proto.ts";
import type { TerminalCommandWait } from "./types.ts";

function label(value: number | Uint8Array | undefined) {
	return utf8(value)
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.trim()
		.slice(0, 180);
}

/** Native step 132 stores the actual dialog separately from the model's proposed tool call. */
function dialog(payload: Uint8Array, idx: number) {
	const step = message(payload);
	if (step.get(1) !== 132 || step.get(4) !== 9) return null;
	const pending = message(step.get(56));
	const command = message(pending.get(21));
	const arguments_ = repeated(pending.get(21), 1);
	const commands = arguments_.map((raw) => {
		const argument = message(raw);
		return utf8(argument.get(1)) === "command" ? utf8(argument.get(2)) : "";
	});
	if (commands.length && commands.every(Boolean))
		return { step: idx, commands };
	for (const raw of arguments_) {
		const argument = message(raw);
		const action = label(argument.get(1));
		const target = label(argument.get(2));
		if (!target) continue;
		if (action === "command") return `Run this command? ${target}`;
		if (action === "read_file") return `Read file? ${target}`;
		if (/^[\w.-]{1,64}$/.test(action)) return `Review ${action}: ${target}`;
	}
	if (command.size) return "Review the requested permission";
	const questions = [];
	for (const raw of repeated(pending.get(22), 1, 5)) {
		const text = label(message(raw).get(1));
		if (!text) continue;
		const options = repeated(raw, 2, 8)
			.map((option) => label(message(option).get(2)))
			.filter(Boolean);
		questions.push(options.length ? `${text} (${options.join(" / ")})` : text);
	}
	return questions.join(" · ").slice(0, 180) || null;
}

export function antigravityTerminalWait(
	session: string,
	directory = antigravityConversations(),
): string | TerminalCommandWait | null {
	if (!ANTIGRAVITY_SESSION_ID.test(session)) return null;
	try {
		return withReadOnlyDb(join(directory, `${session}.db`), (db) => {
			if (
				db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get()
					?.cascade_id !== session
			)
				return null;
			// Read the bounded tail of the current model invocation. A previous turn
			// may retain an abandoned tool step when a user rewinds or cancels.
			const rows = db
				.prepare(`SELECT idx, step_type, status,
			CASE WHEN step_type=132 AND status=9 AND step_format=0 AND length(step_payload)<=65536
			     THEN step_payload END AS payload
			FROM steps ORDER BY idx DESC LIMIT 32`)
				.iterate();
			for (const row of rows) {
				if (row.step_type === 14 || row.step_type === 15) break;
				if (!(row.payload instanceof Uint8Array)) continue;
				const prompt = dialog(row.payload, Number(row.idx));
				if (prompt) return prompt;
			}
			return null;
		});
	} catch {
		/* An older, unavailable or incomplete database supplies no dialog. */
		return null;
	}
}
