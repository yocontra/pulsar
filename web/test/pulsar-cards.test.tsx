import "./window-shim.ts";
import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { pulsarTool } from "../../src/transcripts/pulsar.ts";
import { galleryEvents } from "../mock/blocks.ts";
import { buildItems, type Item } from "../src/data/items.ts";
import { text as baseText, html } from "./helpers.tsx";

mock.module("../src/render/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) => (
		<div className="md">{children}</div>
	),
}));
const { ToolCard } = await import("../src/session/ToolCard.tsx");
const { default: PulsarBody } = await import(
	"../src/session/tools/PulsarBody.tsx"
);
const { knownMessages, PulsarMessages } = await import(
	"../src/session/tools/pulsar-messages.ts"
);

const text = (h: string) => baseText(h).trim();
const events = galleryEvents();
const known = knownMessages(events);
type ToolItem = Extract<Item, { t: "tool" }>;
const tools = buildItems(events).filter(
	(i): i is ToolItem =>
		i.t === "tool" && !!pulsarTool(i.call?.tool?.name ?? ""),
);
const nameOf = (it: ToolItem) => it.call!.tool!.name;
const pick = (name: string, nth = 0) =>
	tools.filter((t) => nameOf(t) === name)[nth]!;
const card = (it: ToolItem) =>
	html(
		<PulsarMessages.Provider value={known}>
			<ToolCard item={it} />
		</PulsarMessages.Provider>,
	);
const head = (it: ToolItem) => text(card(it));
const body = (it: ToolItem) =>
	html(
		<PulsarMessages.Provider value={known}>
			<PulsarBody
				name={nameOf(it)}
				input={it.call!.tool!.input}
				output={(it.result?.text ?? "").trim()}
				isError={!!it.result?.tool?.isError}
				layout="unified"
				done={!!it.result}
			/>
		</PulsarMessages.Provider>,
	);

describe("Pulsar cards", () => {
	test("bespoke card rendering, raw JSON folding, and error states across harnesses", () => {
		const names = new Set(tools.map(nameOf));
		for (const n of [
			"mcp__pulsar__send",
			"mcp__pulsar_send",
			"mcp_pulsar_send",
			"mcp_pulsar_wait",
			"mcp__pulsar_reply",
		])
			expect(names.has(n)).toBe(true);
		for (const it of tools) {
			const h = card(it);
			expect(h).toContain("is-pulsar");
			expect(text(h)).not.toContain("Called");
			const b = body(it);
			expect(text(b)).toContain("Show details");
			expect(b).not.toMatch(/ds-json-block|ds-args/);
		}

		expect(head(pick("mcp__pulsar__send"))).toBe(
			"Sent to reviewer Urgent Reply from reviewer",
		);
		expect(head(pick("mcp__pulsar__send", 1))).toBe(
			"Sent to everyone on demo Don't wake Delivered to 2 1 queued",
		);
		expect(head(pick("mcp_pulsar_send"))).toContain("Sent to everyone");
		const sendB = body(pick("mcp__pulsar__send"));
		expect(sendB).toContain("ds-pulsar-msg");
		expect(text(sendB)).toContain("Three tries is fine.");

		expect(head(pick("mcp__pulsar__respond"))).toBe(
			"Working on it reviewer@demo",
		);
		expect(head(pick("mcp__pulsar__respond", 1))).toBe(
			"Replied to reviewer@demo Delivered to 1",
		);
		expect(text(body(pick("mcp__pulsar__respond", 1)))).toContain(
			"Fixed: the test now uses fake timers.",
		);
		expect(head(pick("mcp__pulsar__respond", 2))).toBe(
			"Declined (retry later)",
		);
		expect(text(body(pick("mcp__pulsar__respond", 2)))).toContain(
			"In answer to a message",
		);
		expect(text(body(pick("mcp__pulsar__respond")))).not.toContain(
			"respond done",
		);
		expect(head(pick("mcp_pulsar_reply"))).toBe(
			"Replied to builder Delivered to 1",
		);

		expect(head(pick("mcp__pulsar__wait"))).toBe(
			"Waited for reviewer to finish Timed out after 5 min",
		);
		expect(head(pick("mcp_pulsar_wait"))).toBe(
			"Waited for a message Message from builder 4 s",
		);
		expect(head(pick("mcp__pulsar__list_agents"))).toBe(
			"Looked up agents everyone on demo 3 agents",
		);
		expect(body(pick("mcp__pulsar__list_agents"))).toContain(
			'href="#/a/codex%3Ademo-reviewer"',
		);
		expect(head(pick("mcp__pulsar__list_agents", 1))).toBe(
			"Looked up agents who is editing src/net/retry.ts 1 agent",
		);
		expect(head(pick("mcp__pulsar__inbox"))).toBe(
			"Read 2 messages docs reviewer",
		);
		expect(text(body(pick("mcp__pulsar__inbox")))).toContain(
			"CI is red on main",
		);
		expect(head(pick("mcp__pulsar__set_identity"))).toBe(
			"Set status: Fixing the flaky retry test pr:12 role:author",
		);
		expect(head(pick("mcp__pulsar__whoami"))).toBe("Checked its identity");

		const err = pick("mcp__pulsar__send", 2);
		expect(card(err)).toContain("is-error");
		expect(head(err)).toBe("Sent to ghost Failed , failed");
		expect(text(body(err))).toContain(
			"No live agent matches \u201cghost\u201d",
		);
		expect(body(err)).toContain("ds-pulsar-error");
	});
});

test("a failed wait, inbox or history call shows its error once", () => {
	for (const tool of ["wait", "inbox", "history"]) {
		const h = html(
			<PulsarBody
				name={`mcp__pulsar__${tool}`}
				input={{}}
				output="pulsar: the daemon is not running"
				isError
				layout="unified"
				done
				kind="pulsar"
				hasCall
			/>,
		);
		expect(text(h).match(/daemon is not running/g), tool).toHaveLength(1);
		expect(h).toContain('role="alert"');
	}
});
