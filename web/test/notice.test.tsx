import "./window-shim.ts";
import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { galleryEvents } from "../mock/blocks.ts";
import type { TranscriptEvent } from "../src/api/types.ts";
import { html as renderHtml } from "./helpers.tsx";

mock.module("../src/components/ai-elements/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) => (
		<div className="md">{children}</div>
	),
}));
const { NoticeCard, isLong, noticeLabel } = await import(
	"../src/session/NoticeCard.tsx"
);
const { SystemRow } = await import("../src/session/Transcript.tsx");

type Notice = NonNullable<TranscriptEvent["notice"]>;
const card = (ev: TranscriptEvent) =>
	renderHtml(<NoticeCard ev={ev as TranscriptEvent & { notice: Notice }} />);
const ev = (
	notice: Notice,
	text = "",
	extra: object = {},
): TranscriptEvent => ({
	id: "e1",
	ts: Date.UTC(2026, 10, 18, 16, 12),
	role: "peer",
	kind: "peer",
	text,
	from: "worker",
	notice,
	...extra,
});
const events = galleryEvents((id) => `/img/${id}`);
const gallery = (re: RegExp) =>
	events.find((e) => e.notice && re.test(e.text))!;

describe("notice card & labels", () => {
	test("finished, quiet idle, failed, plain message, task result, system rows, and XSS escaping", () => {
		const fin = card(gallery(/four fixes/));
		expect(fin).toContain('data-notice="idle_notification"');
		expect(fin).toContain(
			'class="ds-agent-mark ds-notice-dot" data-agent-color="blue"',
		);
		expect(fin).toContain(">Finished<");
		expect(fin).toContain(
			'<div class="ds-notice-title">Four fixes ready for review</div>',
		);
		expect(fin).toContain("ds-notice-body is-clamped");
		expect(fin).toContain(">Show more<");
		expect(fin).not.toContain("{&quot;type&quot;");

		const quiet = card(ev({ type: "idle_notification", color: "green" }));
		expect(quiet).toMatch(/ds-notice-quiet[\s\S]*role="status"[\s\S]*>idle</);
		expect(quiet).not.toContain("ds-notice-card");

		const err = card(gallery(/Chromium did not start/));
		expect(err).toContain('ds-notice-label is-error">Failed<');
		expect(err).not.toContain("Show more");

		const plain = card(gallery(/drafted the \*\*Setup\*\*/));
		expect(plain).toContain("README section drafted");
		expect(plain).not.toMatch(/ds-notice-label|is-clamped/);

		const task = renderHtml(
			<SystemRow
				ev={events.find((e) => e.notice?.type === "task_notification")!}
			/>,
		);
		expect(task).toMatch(
			/Background task[\s\S]*>Task done<[\s\S]*Survey the callers/,
		);
		for (const subtype of [
			"interrupted",
			"compacted",
			"task",
			"shell",
			"command",
			undefined,
		] as const)
			expect(
				renderHtml(
					<SystemRow
						ev={{
							id: "transcript#4",
							role: "system",
							kind: "system",
							text: "Details",
							ts: 1,
							subtype,
						}}
					/>,
				),
			).toContain('data-ev-id="transcript#4"');

		const xss = card(
			ev(
				{ type: "message", summary: "<img src=x onerror=alert(1)>" },
				"<script>alert(1)</script>",
				{ from: '"><svg onload=alert(1)>' },
			),
		);
		expect(xss).not.toMatch(/<img|<script|<svg/);
	});

	test("noticeLabel mapping and isLong clamp threshold", () => {
		const l = (type: string, status?: string, text = true) =>
			noticeLabel({ type, ...(status ? { status } : {}) }, text);
		expect(l("message")).toBeUndefined();
		expect(l("idle_notification", "available", false)).toBe("Idle");
		expect(l("idle_notification", "available")).toBe("Finished");
		expect(l("idle_notification", "failed")).toBe("Failed");
		expect(l("plan_approval_request")).toBe("Plan for approval");
		expect(l("plan_approval_response", "approved")).toBe("Plan approved");
		expect(l("plan_approval_response", "rejected")).toBe(
			"Plan changes requested",
		);
		expect(l("shutdown_request")).toBe("Asked to shut down");
		expect(l("shutdown_response", "approved")).toBe("Shutting down");
		expect(l("task_notification", "completed")).toBe("Task done");
		expect(l("task_notification", "killed")).toBe("Task stopped");
		expect(l("frob_event")).toBe("Frob event");
		expect([
			isLong("a\nb\nc"),
			isLong(Array(10).fill("line").join("\n")),
			isLong("x".repeat(1000)),
		]).toEqual([false, true, true]);
	});
});
