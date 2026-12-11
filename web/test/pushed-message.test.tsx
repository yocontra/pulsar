import "./window-shim.ts";
import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { parseCodex } from "../../src/harnesses/codex-transcript.ts";
import { formatPush, type PushMessage } from "../../src/push-frame.ts";
import { newParseState } from "../../src/transcripts/types.ts";
import type { TranscriptEvent } from "../src/api/types.ts";
import { visible as baseVisible, html } from "./helpers.tsx";

mock.module("../src/components/ai-elements/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) => (
		<div className="md">{children}</div>
	),
}));
const { Transcript } = await import("../src/session/Transcript.tsx");
const { setLocalSend } = await import("../src/data/pending.ts");

const MSG: PushMessage = {
	id: "m_7f3a9c21",
	threadId: "t",
	fromId: "user:me@example.com",
	fromName: "user",
	to: "x",
	body: "tighten the refresh lock and add a test",
	priority: "normal",
	replyTo: null,
	expectReply: false,
	createdAt: 0,
};
const APP = { name: "user", harness: "user", project: null, machine: "mbp" };
const pushed = (text: string): TranscriptEvent =>
	parseCodex(
		`${JSON.stringify({ timestamp: "2026-11-18T16:56:00.000Z", type: "response_item", payload: { type: "message", id: "u-1", role: "user", content: [{ type: "input_text", text }] } })}\n`,
		newParseState({ atStart: false }),
	)[0]!;
const render = (ev: TranscriptEvent) =>
	html(<Transcript events={[ev]} variant="desktop" agent={null} />);
const visible = (h: string) => baseVisible(h).trim();

describe("pushed & optimistic messages in transcript", () => {
	test("operator, unverified app, and peer agent push headers omit wire framing", () => {
		const op = render(
			pushed(formatPush(MSG, APP, { kind: "human", name: "Ada Lovelace" })),
		);
		expect(op).toContain("ds-turn--user");
		expect(op).not.toContain("ds-turn--peer");
		expect(visible(op)).toMatch(
			/^Ada Lovelace via Pulsar on mbp \S+(?: [AP]M)? tighten the refresh lock and add a test$/,
		);
		expect(op).toContain('title="Pulsar message m_7f3a9c21"');
		expect(op).toContain('data-pulsar-id="m_7f3a9c21"');
		expect(visible(op)).not.toMatch(/human operator|respond|— |Another agent/);

		const unv = render(pushed(formatPush(MSG, APP, { kind: "unverified" })));
		expect(unv).toContain("ds-turn--peer is-app");
		expect(visible(unv)).toContain("From the Pulsar app (not verified) on mbp");
		expect(visible(unv)).not.toMatch(/Another agent|respond/);

		const peer = render(
			pushed(
				formatPush(MSG, {
					name: "codex@api",
					harness: "codex",
					project: "api",
					machine: "studio",
				}),
			),
		);
		expect(peer).toContain("ds-turn--peer");
		expect(visible(peer)).toContain("codex@api Another agent");
		expect(visible(peer)).not.toMatch(/\[pulsar\]|respond/);
	});

	test("optimistic send shows Sending/Failed controls and hides once accepted", () => {
		const local = (sender: "operator" | "app"): TranscriptEvent => ({
			id: "local:c_test1",
			ts: Date.parse("2026-11-18T16:56:00Z"),
			role: sender === "operator" ? "user" : "peer",
			kind: "text",
			text: "ship it",
			from: "you",
			pulsar: { sender },
		});
		const noop = () => {};
		for (const sender of ["operator", "app"] as const) {
			setLocalSend("local:c_test1", {
				state: "sending",
				retry: noop,
				discard: noop,
			});
			expect(render(local(sender))).toMatch(
				/data-send-state="sending"[\s\S]*Sending…/,
			);
			setLocalSend("local:c_test1", {
				state: "failed",
				error: "offline",
				retry: noop,
				discard: noop,
			});
			const failed = render(local(sender));
			expect(failed).toMatch(
				/Not sent: offline\.[\s\S]*>Retry<[\s\S]*>Delete</,
			);
			expect(failed).not.toContain("Sending…");
		}
		setLocalSend("local:c_test1", {
			state: "sent",
			retry: noop,
			discard: noop,
		});
		expect(
			render({
				...local("operator"),
				pulsar: { sender: "operator", messageId: "m_else" },
			}),
		).not.toMatch(/ds-send-state|ds-delivery/);
		setLocalSend("local:c_test1", null);
	});
});
