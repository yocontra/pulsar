import "./window-shim.ts";
import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentRow, AttentionItem, TreeNode } from "../src/api/types.ts";
import { requestDetail } from "../src/approval/requestText.ts";
import {
	branches,
	expanded,
	filter,
	nodes,
	pins,
	putNode,
} from "../src/lib/store.ts";
import { unpin } from "../src/mobile/nav-actions.ts";
import { revealAgent, revealStep, revealWant } from "../src/shell/treeRows.ts";

const request = (input: Record<string, unknown> | null): AttentionItem =>
	({
		id: "r1",
		title: "Approve Bash",
		agent: { id: "a1", name: "auth", machine: "studio" },
		...(input ? { approval: { tool: "Bash", input } } : {}),
	}) as unknown as AttentionItem;

describe("requestDetail", () => {
	test("gives the command, then a path, then a URL", () => {
		expect(requestDetail(request({ command: "bun build", path: "/x" }))).toBe(
			"bun build",
		);
		expect(requestDetail(request({ file_path: "/src/a.ts" }))).toBe(
			"/src/a.ts",
		);
		expect(requestDetail(request({ url: "https://example.com" }))).toBe(
			"https://example.com",
		);
	});

	test("cuts a long value to 160 characters", () => {
		expect(requestDetail(request({ command: "x".repeat(400) }))).toHaveLength(
			160,
		);
	});

	test("is null when the request has no command or path", () => {
		expect(requestDetail(request(null))).toBeNull();
		expect(requestDetail(request({ count: 3, command: "" }))).toBeNull();
	});
});

test("a machine that reconnects loses its old offline reason", () => {
	const m = { id: "m:air", kind: "machine", label: "air" } as TreeNode;
	putNode({ ...m, link: "asleep" as TreeNode["link"], reason: "asleep 5m" });
	putNode({ ...m, link: "connected" as TreeNode["link"] });
	expect(nodes.get(m.id)?.reason).toBeUndefined();
	nodes.clear();
});

test("Unpin works for a pin whose row is not loaded", () => {
	pins.value = [
		{ id: "n:gone", kind: "agent", name: "gone", selector: "id=gone" },
	];
	unpin("n:gone");
	expect(pins.value).toEqual([]);
});

describe("reveal of the open agent in the tree", () => {
	const agent = {
		id: "a1",
		name: "auth",
		machineId: "studio",
		machine: "studio",
		project: "apparish",
		state: "idle",
	} as unknown as AgentRow;
	const node = (n: Partial<TreeNode>) => putNode(n as TreeNode);
	const branch = (id: string, ids: string[]) =>
		branches.set(id, {
			ids,
			nextCursor: null,
			total: ids.length,
			loading: false,
		});

	beforeEach(() => {
		nodes.clear();
		branches.clear();
		expanded.value = new Set();
		filter.value = "";
		node({
			id: "m:studio",
			kind: "machine",
			machineId: "studio",
			label: "studio",
		});
		node({
			id: "m:studio/p:apparish",
			kind: "project",
			machineId: "studio",
			project: "apparish",
			label: "apparish",
		});
		node({ id: "n:a1", kind: "agent", label: "auth", agent });
	});

	test("a subagent asks for the row of its parent", () => {
		revealAgent("a1/sub:7");
		expect(revealWant.value).toBe("a1");
		revealWant.value = null;
	});

	test("opens each closed branch, then gives the row", () => {
		expect(revealStep("a1")).toBe("wait");
		branch("", ["m:studio"]);
		expect(revealStep("a1")).toBe("wait");
		expect(expanded.value.has("m:studio")).toBe(true);
		branch("m:studio", ["m:studio/p:apparish"]);
		expect(revealStep("a1")).toBe("wait");
		expect(expanded.value.has("m:studio/p:apparish")).toBe(true);
		branch("m:studio/p:apparish", ["n:a1"]);
		expect(revealStep("a1")).toBe("n:a1");
	});

	test("stops when a filter is on or the machine is not loaded", () => {
		branch("", []);
		expect(revealStep("a1")).toBe("stop");
		branch("", ["m:studio"]);
		filter.value = "zz";
		expect(revealStep("a1")).toBe("stop");
		expect(expanded.value.size).toBe(0);
	});

	test("waits for an agent that is not known", () => {
		expect(revealStep("nope")).toBe("wait");
	});
});
