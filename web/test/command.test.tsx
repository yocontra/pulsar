import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { galleryEvents } from "../mock/blocks.ts";
import { buildItems, type Item } from "../src/data/items.ts";
import { text } from "./helpers.tsx";

mock.module("../src/render/message.tsx", () => ({
	MessageResponse: ({ children }: { children?: ReactNode }) => (
		<div className="md">{children}</div>
	),
}));
const { CommandBody } = await import("../src/session/tools/CommandBody.tsx");
const { default: ToolBody } = await import("../src/session/tools/bodies.tsx");
const { CommandBlock } = await import("../src/session/tools/CommandBlock.tsx");
type Props = Parameters<typeof CommandBody>[0];

const body = (p: Partial<Props> & { name: string; input: unknown }) =>
	renderToStaticMarkup(
		<CommandBody
			output=""
			isError={false}
			layout="unified"
			done
			agentCwd="/work/demo"
			{...p}
		/>,
	);
const tools = buildItems(galleryEvents((id) => `/img/${id}`)).filter(
	(i): i is Extract<Item, { t: "tool" }> => i.t === "tool",
);
const gallery = (name: string, re: RegExp) => {
	const it = tools.find(
		(t) =>
			t.call?.tool?.name === name &&
			re.test(JSON.stringify(t.call?.tool?.input)),
	)!;
	return body({
		name,
		input: it.call!.tool!.input,
		output: it.result?.text ?? "",
		...(it.call?.tool?.cwd ? { callCwd: it.call.tool.cwd } : {}),
	});
};

describe("command card", () => {
	test("Claude Bash, Codex script folding, unknown/root folders, denied/failed, CommandBlock", () => {
		const bash = gallery("Bash", /Build the web app/);
		expect(bash).toContain("ds-term ds-cmd");
		expect(bash).toContain('title="/work/demo/web"');
		expect(text(bash)).toMatch(
			/Build the web app[\s\S]*in web\/[\s\S]*bun run build[\s\S]*index\.html/,
		);

		const root = body({
			name: "exec_command",
			input: { cmd: "rg -n retry src", workdir: "/work/demo" },
		});
		expect(root).toContain('title="/work/demo"');
		expect(text(root)).toContain("in demo");

		const unk = body({
			name: "bash",
			input: { command: "ls", i: "List files" },
			agentCwd: null,
		});
		expect(unk).not.toContain("ds-term-dir");
		expect(text(unk)).toContain("List files");

		const ex = gallery("exec", /bun test net --reporter=dots/);
		expect(ex).toContain('data-lang="typescript"');
		expect(text(ex)).toMatch(
			/in packages\/net\/[\s\S]*bun test net --reporter=dots[\s\S]*4 pass[\s\S]*Script call[\s\S]*Show script[\s\S]*2\.1 s/,
		);
		expect(text(ex)).not.toContain("text(JSON.stringify(a))");

		const plain = body({
			name: "exec",
			input: "text(String(1 + 1));",
			output: "2",
		});
		expect(plain).not.toContain("ds-cmd");
		expect(text(plain)).toContain("text(String(1 + 1));");

		expect(
			text(
				body({
					name: "Bash",
					input: { command: "rm -rf build" },
					detail: { denied: true },
				}),
			),
		).toContain("permission was denied");
		const failed = body({
			name: "Bash",
			input: { command: "bun test" },
			output: "boom\nExit code 1",
			detail: { exitCode: 1 },
			isError: true,
		});
		expect(failed).toContain("is-failed");
		expect(text(failed)).toContain("Exit 1");

		const blk = renderToStaticMarkup(
			<CommandBlock command="echo 'a' &&  ls" cwd="/srv/x" />,
		);
		expect(blk).toContain('title="/srv/x"');
		expect(text(blk)).toContain("echo 'a' && ls");
	});

	test("a script's own tool calls are drawn as those tools", () => {
		const it = tools.find((t) =>
			String(t.call?.tool?.input).includes('load("edit")'),
		)!;
		const html = text(
			renderToStaticMarkup(
				<ToolBody
					kind="edit"
					hasCall
					name="exec"
					input={it.call!.tool!.input}
					output={it.result!.text}
					isError={false}
					layout="unified"
					done
					agentCwd="/work/demo"
				/>,
			),
		);
		expect(html).toMatch(
			/src\/net\/layout\.ts[\s\S]*nodes: number;[\s\S]*levels: number\[\];[\s\S]*src\/net\/capacity\.ts[\s\S]*maxBranch[\s\S]*rg -n levels src\/net[\s\S]*Show script/,
		);
		expect(html).not.toContain("await eval");
		expect(html).not.toContain("Script completed");
	});
});
