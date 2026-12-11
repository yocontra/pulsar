import { describe, expect, test } from "bun:test";
import { parseClaude } from "../src/harnesses/claude-transcript.ts";
import { taskNotice, teammateMessages } from "../src/transcripts/team.ts";
import { NOTICE_TEXT_CAP, newParseState } from "../src/transcripts/types.ts";

const tag = (attrs: string, body: string) =>
	`<teammate-message ${attrs}>\n${body}\n</teammate-message>`;
const wrapped = (...m: string[]) =>
	`Another Claude session sent a message:\n${m.join("\n\n")}\n\nThis came from another Claude session — not typed by your user.`;
const idle = (extra: object = {}) =>
	JSON.stringify({
		type: "idle_notification",
		from: "worker",
		timestamp: "2026-11-18T16:12:28.623Z",
		...extra,
	});
let n = 0;
const userLine = (content: unknown, extra: object = {}) =>
	JSON.stringify({
		type: "user",
		uuid: `u${++n}`,
		timestamp: "2026-11-18T16:12:30.000Z",
		message: { role: "user", content },
		...extra,
	});
const parse = (line: string) => parseClaude(line, newParseState());

describe("teammate & task notifications", () => {
	test("idle notification, multi-tag ids, sidechain bare tag, queued attachment, peer origin", () => {
		const result = "Done.\n\n| A | B |\n|---|---|\n| 1 | 2 |";
		const [e, ...rest] = parse(
			userLine(
				wrapped(
					tag(
						'teammate_id="worker" color="blue" summary="Fixes ready"',
						idle({ idleReason: "available", result }),
					),
				),
			),
		);
		expect(rest).toEqual([]);
		expect(e).toMatchObject({
			role: "peer",
			kind: "peer",
			from: "worker",
			text: result,
			notice: {
				type: "idle_notification",
				color: "blue",
				summary: "Fixes ready",
				status: "available",
			},
		});
		expect(e!.text).not.toContain('"type"');

		const ev = parse(
			userLine(
				wrapped(
					tag('teammate_id="a" color="green"', idle({ from: "a" })),
					tag('teammate_id="b" summary="hi"', "plain **text**"),
					tag('teammate_id="c" color="red"', idle({ from: "c", result: "ok" })),
				),
			),
		);
		expect(ev.map((x) => x.from)).toEqual(["a", "b", "c"]);
		expect(ev.map((x) => x.id)).toEqual([
			ev[0]!.id,
			`${ev[0]!.id}#t1`,
			`${ev[0]!.id}#t2`,
		]);
		expect(ev[1]).toMatchObject({
			text: "plain **text**",
			notice: { type: "message", summary: "hi" },
		});

		const [side] = parse(
			userLine(
				tag('teammate_id="team-lead" color="orange" summary="Take"', "Task."),
				{ isSidechain: true, agentId: "agent-1" },
			),
		);
		expect(side).toMatchObject({
			role: "peer",
			from: "team-lead",
			sidechain: "agent-1",
			text: "Task.",
			notice: { type: "message", color: "orange" },
		});

		const body = wrapped(tag('teammate_id="w"', idle({ result: "r" })));
		expect(
			parse(
				JSON.stringify({
					type: "attachment",
					uuid: "q1",
					timestamp: "2026-11-18T16:12:30.000Z",
					attachment: { type: "queued_command", prompt: body },
				}),
			)[0],
		).toMatchObject({ role: "peer", text: "r", from: "worker" });
		expect(
			parse(userLine(body, { origin: { kind: "peer", name: "w" } }))[0],
		).toMatchObject({ role: "peer", text: "r" });
	});

	test("failures, protocol responses, unknown types, malformed fallback, bounds, caps, ordinary & task tags", () => {
		expect(
			teammateMessages(
				tag(
					'teammate_id="t"',
					idle({ idleReason: "failed", failureReason: "Browser died" }),
				),
			)![0],
		).toMatchObject({
			text: "Browser died",
			notice: { type: "idle_notification", status: "failed" },
		});
		expect(
			teammateMessages(
				tag(
					'teammate_id="t"',
					idle({
						idleReason: "failed",
						result: "Half done",
						failureReason: "OOM",
					}),
				),
			)![0]!.text,
		).toBe("Half done\n\n**Failed:** OOM");

		const [yes, no] = teammateMessages(
			tag(
				'teammate_id="x"',
				'{"type":"plan_approval_response","request_id":"r","approve":true}',
			) +
				tag(
					'teammate_id="x"',
					'{"type":"shutdown_response","request_id":"r","approve":false,"reason":"busy"}',
				),
		)!;
		expect(yes!.notice).toMatchObject({
			type: "plan_approval_response",
			status: "approved",
		});
		expect(no).toMatchObject({
			text: "busy",
			notice: { type: "shutdown_response", status: "rejected" },
		});

		const [unk] = teammateMessages(
			tag('teammate_id="x"', '{"type":"frob_event","count":3}'),
		)!;
		expect(unk!.notice.type).toBe("frob_event");
		expect(unk!.text).toContain("```json");

		for (const bad of [
			'{"type":"idle_notification", "result": "cut',
			'{"no_type": true}',
			'{"type": 7}',
			'{"type": "<img src=x>"}',
			"[1, 2]",
		])
			expect(teammateMessages(tag('teammate_id="x"', bad))![0]).toMatchObject({
				text: bad,
				notice: { type: "message" },
			});

		const [bnd] = teammateMessages(
			tag(
				`teammate_id="${"n".repeat(500)}" color="#fff;background:url(x)" summary="${"s ".repeat(400)}"`,
				'{"type":"idle_notification"}',
			),
		)!;
		expect(bnd!.notice.color).toBeUndefined();
		expect(bnd!.notice.summary!.length).toBeLessThanOrEqual(200);
		expect(bnd!.from!.length).toBeLessThanOrEqual(80);
		expect(
			teammateMessages("<teammate-message>hi</teammate-message>")![0],
		).toEqual({ text: "hi", notice: { type: "message" } });

		const [cap] = teammateMessages(
			tag('teammate_id="x"', idle({ result: "x".repeat(200_000) })),
		)!;
		expect(cap!.text.length).toBeLessThanOrEqual(NOTICE_TEXT_CAP + 3);
		expect(cap!.text.endsWith("…")).toBe(true);

		const [plain] = parse(
			userLine("Why does <teammate-message> show raw JSON?"),
		);
		expect(plain).toMatchObject({ role: "user", kind: "text" });
		expect(plain!.notice).toBeUndefined();

		const [cross] = parse(
			userLine(
				'Another Claude session sent a message:\n<cross-session-message from-name="pal">\nhello\n</cross-session-message>',
				{ origin: { kind: "peer", name: "pal" } },
			),
		);
		expect(cross).toMatchObject({ role: "peer", from: "pal" });
		expect(cross!.notice).toBeUndefined();

		const withResult =
			"<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent done</summary>\n<result>Found **3**</result>\n</task-notification>";
		expect(taskNotice(withResult)).toEqual({
			text: "Found **3**",
			notice: {
				type: "task_notification",
				summary: "Agent done",
				status: "completed",
			},
		});
		expect(
			parse(userLine(withResult, { origin: { kind: "task-notification" } }))[0],
		).toMatchObject({ role: "system", subtype: "task", text: "Found **3**" });
		const [noRes] = parse(
			userLine(
				"<task-notification>\n<summary>Done</summary>\n</task-notification>",
				{ origin: { kind: "task-notification" } },
			),
		);
		expect(noRes).toMatchObject({ subtype: "task", text: "Done" });
		expect(noRes!.notice).toBeUndefined();
	});
});
