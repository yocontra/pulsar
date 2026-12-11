import { expect, test } from "bun:test";
import { acpTranscriptUpdate } from "../src/harnesses/acp-content.ts";
import { AcpToolResults } from "../src/harnesses/acp-tool-results.ts";

test("ACP diffs, late args, field replacement & child scoping", () => {
	const tools = new AcpToolResults(1000),
		first = tools.apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: "read",
				title: "Reading",
				kind: "read",
				name: "read_file",
				locations: [{ path: "a.ts" }],
			},
			"antigravity",
			false,
		),
		next = tools.apply(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "read",
				rawInput: { StartLine: 3, EndLine: 6 },
			},
			"antigravity",
			false,
		),
		res = tools.apply(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "read",
				status: "completed",
			},
			"antigravity",
			false,
		);
	expect([
		first[0]?.tool?.input,
		next[0]?.id === first[0]?.id,
		next[0]?.tool?.input,
		res.length,
		res[0]?.tool?.name,
	]).toEqual([
		{ path: "a.ts" },
		true,
		{ path: "a.ts", offset: 3, limit: 4 },
		1,
		"read_file",
	]);

	const snapshot = {
			type: "diff" as const,
			path: "file.ts",
			oldText: "a\nb\n",
			newText: "a\nc\n",
		},
		base = {
			toolCallId: "same-id",
			sessionUpdate: "tool_call_update" as const,
		};
	for (const child of [false, true]) {
		const [editStart] = tools.apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: base.toolCallId,
				title: "Repair file",
				kind: "edit",
				status: "in_progress",
				content: [snapshot],
			},
			"fixture",
			child,
		);
		expect(editStart?.tool).toMatchObject({
			name: "Repair file",
			protocolKind: "edit",
		});
		expect(editStart?.tool?.detail?.edits).toBeUndefined();
		expect(
			tools.apply({ ...base, status: "completed" }, "fixture", child).at(-1)!
				.tool?.detail?.edits,
		).toEqual([
			{
				path: "file.ts",
				status: "modified",
				patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
			},
		]);
	}

	const changed = (
		kind: "edit" | "delete" | "read",
		oldText?: string | null,
		newText: string | null = "",
	) =>
		tools
			.apply(
				{
					sessionUpdate: "tool_call",
					toolCallId: "sample",
					kind,
					title: "Provider label",
					content: [
						{ type: "diff", path: "file", oldText, newText: newText as string },
					],
					status: "completed",
				},
				"fixture",
			)
			.at(-1)?.tool?.detail?.edits;
	expect([
		changed("edit", undefined, "new\n"),
		changed("edit", null, ""),
		changed("edit", "old\n", "")?.[0]?.status,
		changed("delete", "old\n", null),
		changed("edit", "same", "same"),
		changed("read", "before", "after"),
	]).toEqual([
		[{ path: "file", status: "added", patch: "@@ -0,0 +1,1 @@\n+new\n" }],
		[{ path: "file", status: "added" }],
		"modified",
		[{ path: "file", status: "deleted", patch: "@@ -1,1 +0,0 @@\n-old\n" }],
		[],
		undefined,
	]);

	tools.apply({ ...base, kind: "edit", content: [snapshot] }, "fixture");
	tools.apply({ ...base, content: [] }, "fixture");
	expect(
		tools.apply({ ...base, status: "completed" }, "fixture").at(-1)?.tool
			?.detail?.edits,
	).toBeUndefined();
});

test("execute results, arg caps, media replacement/budget, long IDs & null patch scope", () => {
	const tools = new AcpToolResults(1000);
	tools.apply(
		{
			sessionUpdate: "tool_call",
			toolCallId: "s",
			kind: "execute",
			title: "Shell",
			name: "run_command",
			rawInput: { CommandLine: "pwd" },
		},
		"antigravity",
	);
	tools.apply(
		{
			sessionUpdate: "tool_call_update",
			toolCallId: "s",
			rawOutput: { output: "permission denied", exit_code: 1 },
		},
		"antigravity",
	);
	expect(
		tools.apply(
			{ sessionUpdate: "tool_call_update", toolCallId: "s", status: "failed" },
			"antigravity",
		),
	).toMatchObject([
		{
			text: "permission denied",
			tool: { detail: { exitCode: 1 }, isError: true },
		},
	]);

	const capped = new AcpToolResults(50, 1),
		large = capped.apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: "a",
				name: "write_file",
				title: "Write",
				rawInput: { Content: "a".repeat(100) },
			},
			"omp",
		);
	expect([
		large[0]?.tool?.truncated,
		large[0]?.tool?.input,
		capped.apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: "b",
				name: "write_file",
				title: "Write",
				rawInput: { Content: "a" },
			},
			"omp",
		)[0]?.tool?.input,
		capped.has("a"),
	]).toEqual([true, undefined, { Content: "a" }, false]);

	const ref = {
			digest: "1".repeat(64),
			mediaType: "image/png",
			bytes: 20,
		} as const,
		upd = { sessionUpdate: "tool_call_update", toolCallId: "screen" } as const,
		content = [
			{ type: "content", content: { type: "text", text: "[image]" } },
		] as const;
	for (const replace of [false, true]) {
		tools.apply({ ...upd, content: [...content] }, "omp", false, undefined, [
			ref,
		]);
		if (replace) tools.apply({ ...upd, content: [] }, "omp");
		expect(
			tools.apply({ ...upd, status: "completed" }, "omp")[0]?.acpImages,
		).toEqual(replace ? undefined : [ref]);
	}

	const png = {
			type: "image",
			mimeType: "image/png",
			data: "png-bytes",
		} as const,
		pdf = {
			type: "resource",
			resource: {
				uri: "file:///private/report.pdf",
				mimeType: "application/pdf",
				blob: "pdf-bytes",
			},
		} as const,
		block = acpTranscriptUpdate(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "result",
				content: [
					{ type: "content", content: png },
					{ type: "content", content: pdf },
					{
						type: "content",
						content: {
							type: "audio",
							data: "audio-bytes",
							mimeType: "audio/wav",
						},
					},
					{
						type: "content",
						content: {
							type: "resource_link",
							uri: "file:///link-only.pdf",
							name: "report.pdf",
							mimeType: "application/pdf",
						},
					},
				],
			},
			(encoded) => encoded === "png-bytes",
		);
	expect(block).toMatchObject({
		content: [
			{ type: "content", content: png },
			{ type: "content", content: { type: "text", text: "[document]" } },
			{ type: "content", content: { type: "text", text: "[audio]" } },
			{
				type: "content",
				content: { type: "text", text: "file:///link-only.pdf" },
			},
		],
	});
	expect([
		JSON.stringify(block).includes("pdf-bytes"),
		JSON.stringify(block).includes("/private/"),
	]).toEqual([false, false]);

	const longTools = new AcpToolResults(4096),
		[idA, idB] = [`${"q".repeat(500)}A`, `${"q".repeat(500)}B`];
	for (const [id, path] of [
		[idA, "one"],
		[idB, "two"],
	] as const)
		longTools.apply(
			{
				sessionUpdate: "tool_call",
				toolCallId: id,
				title: "Vendor tool",
				kind: "edit",
				content: [{ type: "diff", path, oldText: "before", newText: "after" }],
			},
			"fixture",
		);
	expect(
		longTools
			.apply(
				{
					sessionUpdate: "tool_call_update",
					toolCallId: idB,
					status: "completed",
				},
				"fixture",
			)
			.at(-1)?.tool?.detail?.edits?.[0]?.path,
	).toBe("two");
	expect(
		longTools
			.apply(
				{
					sessionUpdate: "tool_call_update",
					toolCallId: idA,
					status: "completed",
				},
				"fixture",
			)
			.at(-1)?.tool?.detail?.edits?.[0]?.path,
	).toBe("one");

	const [scope, other, input] = [Symbol(), Symbol(), { path: "fixture.txt" }];
	tools.apply(
		{
			sessionUpdate: "tool_call",
			toolCallId: "read",
			title: "Read fixture",
			kind: "read",
			rawInput: input,
			rawOutput: "fixture text",
		},
		"fixture",
		false,
		scope,
	);
	tools.apply(
		{ sessionUpdate: "tool_call_update", toolCallId: "read", rawInput: null },
		"fixture",
		false,
		scope,
	);
	expect([
		tools.permissionInput("read", other),
		tools.permissionInput("read", scope),
		tools.apply(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "read",
				status: "completed",
				rawOutput: null,
			},
			"fixture",
			false,
			scope,
		),
	]).toMatchObject([
		undefined,
		{ input, kind: "read" },
		[{ kind: "tool_result", text: "fixture text" }],
	]);
});
