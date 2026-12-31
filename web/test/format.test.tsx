import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeBlock, TerminalBlock } from "../src/render/CodeBlock.tsx";
import {
	FORMAT_MAX,
	formatCode,
	formatJson,
	splitChain,
} from "../src/render/format.ts";

describe("code formatting & blocks", () => {
	test("formatCode, formatJson, splitChain, and CodeBlock/TerminalBlock rendering", async () => {
		const ts = await formatCode(
			'const repo = "/w/demo"; const r = await tools.exec_command({cmd: "bun test", workdir: repo}); text(JSON.stringify(r));',
			"typescript",
		);
		expect(ts!.split("\n").length).toBeGreaterThan(2);
		expect(ts).toContain('const repo = "/w/demo";');
		expect(await formatCode("function f(a,b){return a+b}", "javascript")).toBe(
			"function f(a, b) {\n  return a + b;\n}",
		);
		expect(formatJson('{"a":1,"b":[1,2]}')).toBe(
			'{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}',
		);
		expect(await formatCode('{"a":1}', "json")).toBe('{\n  "a": 1\n}');
		for (const [s, lang] of [
			["const = = ;(", "typescript"],
			["{nope", "json"],
			[`const a = 1;\n${"x;\n".repeat(FORMAT_MAX)}`, "typescript"],
			["const a = 1;", "typescript"],
			["print( 1 )", "python"],
		] as const)
			expect(await formatCode(s, lang)).toBeNull();

		const cmd =
			"cd packages/net && bun install --frozen-lockfile && bun run build; bun test --coverage";
		expect(splitChain(cmd)).toBe(
			"cd packages/net &&\n  bun install --frozen-lockfile &&\n  bun run build\n  bun test --coverage",
		);
		const long = (s: string) => `${s} ${"x".repeat(60)}`;
		const atWidth = "echo x && echo ".padEnd(80, "x");
		expect(splitChain(`${atWidth}x`)).toContain("&&\n");
		expect(splitChain(long('V="$(git describe)" && echo "$V"'))).toContain(
			"&&\n",
		);
		for (const u of [
			atWidth,
			long("echo 'a && b; c'"),
			long('echo "a && $(b; c)"'),
			'git commit -m "$(printf "%s" "fix the parser; keep the old flag && update every page")" --no-edit',
			'git commit -m "`printf "%s" "fix the parser; keep the old flag && update every page"`" --no-edit',
			long("(cd a && make) | tee log"),
			long("cat <<EOF && ls"),
			long("case $x in a) ls;; esac"),
			long("ls # a && b"),
			long("echo 'unterminated && x"),
			"a &&\nb",
		])
			expect(splitChain(u)).toBeNull();

		const h = renderToStaticMarkup(
			<CodeBlock
				code="function f(a,b){return a+b}"
				lang="javascript"
				title="Script"
				format
			/>,
		);
		expect(h).toMatch(
			/is-formatted[\s\S]*>Original<[\s\S]*aria-label="Copy Script"[\s\S]*return a \+ b;/,
		);
		expect(
			renderToStaticMarkup(
				<CodeBlock
					code="function f(a,b){return a+b}"
					lang="javascript"
					title="Script"
				/>,
			),
		).not.toContain("is-formatted");

		await formatCode(cmd, "bash");
		expect(
			renderToStaticMarkup(<TerminalBlock command={cmd} formatCommand />).match(
				/ds-term-cmd/g,
			)?.length,
		).toBe(4);
		expect(
			renderToStaticMarkup(<TerminalBlock command={cmd} />).match(
				/ds-term-cmd/g,
			)?.length,
		).toBe(1);
	});
});
