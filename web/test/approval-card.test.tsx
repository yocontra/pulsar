import { describe, expect, test } from "bun:test";
import type { Approval } from "../src/api/types.ts";
import {
	ApprovalDetails,
	projectName,
	WhereLine,
} from "../src/approval/ApprovalDetails.tsx";
import { verifyName } from "../src/approval/faceid.ts";
import { QuestionForm } from "../src/approval/interactions/QuestionForm.tsx";
import { MarkHidden, Tok } from "../src/render/highlight.tsx";
import { makeApproval, html as renderHtml } from "./helpers.tsx";

const base = makeApproval({
	input: {
		command: "rm -rf dist && bun build\necho ‮txt.exe​",
		description: "Clean and rebuild",
		timeout: 120000,
	},
	sessionRules: ["Bash(bun build *)"],
});
const agent = {
	name: "apparish-auth",
	machine: "studio",
	harness: "claude",
	project: "apparish",
};
const html = (ap: Approval) =>
	renderHtml(<ApprovalDetails approval={ap} agent={agent} variant="desktop" />);

describe("approval & question cards", () => {
	test("provider grants show scope without duplicating protocol metadata", () => {
		const h = html({
			...base,
			input: {
				arguments: { command: "true" },
				acpPermissionOptions: [
					{ kind: "allow_always", optionId: "internal-rule-id" },
				],
			},
			sessionRules: ["Remember this project"],
		});
		expect(h).toContain("Always allow uses");
		expect(h).toContain("Remember this project");
		expect(h).not.toContain("internal-rule-id");
		expect(h).toContain("command");
	});
	test("Bash markers, highlighted tokens, WhereLine, Edit, unknown tool, and QuestionForm", () => {
		const h = html(base);
		expect(h.indexOf("Clean and rebuild")).toBeLessThan(h.indexOf("rm -rf"));
		// Approval arguments have one text color (web/DESIGN.md).
		expect(h).toContain("rm -rf dist &amp;&amp; bun build");
		expect(h).not.toContain("color:");
		expect(h).toContain('class="mk mk-ctl">&lt;U+202E&gt;');
		expect(h).toContain('class="mk mk-ctl">&lt;U+200B&gt;');
		expect(h).not.toMatch(/‮|​|>\/Users\/me\/Projects\/apparish</);
		expect(
			html({ ...base, input: { command: "ls\u{E0100}\u{E01EF} -l" } }),
		).toContain("&lt;U+E0100&gt;");
		expect(h).toContain("timeout");
		expect(h).toContain(">apparish<");
		expect(h).toContain('title="/Users/me/Projects/apparish"');
		expect(projectName(null, "/a/b/widgets/")).toBe("widgets");
		expect(
			renderHtml(<WhereLine project={null} cwd={null} branch={null} />),
		).toBe("");

		const tok = renderHtml(
			<MarkHidden.Provider value>
				<Tok t={{ content: "echo ⁦x⁩", offset: 0, color: "red" }} />
			</MarkHidden.Provider>,
		);
		expect(tok).toMatch(/&lt;U\+2066&gt;[\s\S]*&lt;U\+2069&gt;/);
		expect(tok).not.toContain("⁦");

		expect(
			html({
				...base,
				tool: "Edit",
				input: {
					file_path: "src/a.ts",
					old_string: "a",
					new_string: "b‮",
					replace_all: true,
				},
			}),
		).toMatch(/src\/a\.ts[\s\S]*replace_all/);
		expect(html({ ...base, tool: "Frobnicate", input: { x: "a b" } })).toMatch(
			/>x<[\s\S]*mk-space/,
		);

		const q = renderHtml(
			<QuestionForm
				approval={{ ...base, kind: "question" }}
				agent={agent as never}
				mobile={false}
				disabled={false}
				submit={() => {}}
				prompt={{
					kind: "question",
					questions: [
						{
							id: "Color?",
							question: "Color?",
							header: "Color",
							multiSelect: false,
							allowOther: true,
							options: [
								{ label: "Red", description: "Use red for the test." },
								{ label: "Green" },
							],
						},
					],
				}}
			/>,
		);
		expect(q).toMatch(/>Color<[\s\S]*Use red for the test\.[\s\S]*>Green</);
	});
});

test("the verification step is named by device, not by shell", () => {
	const nav = (userAgent: string, platform: string, maxTouchPoints = 0) =>
		verifyName({ userAgent, platform, maxTouchPoints });
	expect(nav("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "iPhone", 5)).toBe(
		"Face ID",
	);
	expect(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X)", "MacIntel", 5)).toBe(
		"Face ID",
	);
	expect(nav("Mozilla/5.0 (Macintosh; Intel Mac OS X)", "MacIntel")).toBe(
		"Touch ID",
	);
	expect(nav("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32")).toBe(
		"passkey",
	);
	expect(
		nav("Mozilla/5.0 (Linux; Android 15; Pixel 9)", "Linux armv8l", 5),
	).toBe("passkey");
});

test("phone provider links expose the real host and isolate the opener", async () => {
	const { ConfirmForm } = await import(
		"../src/approval/interactions/DialogForms.tsx"
	);
	const form = (url: string) =>
		renderHtml(
			<ConfirmForm
				mobile
				disabled={false}
				submit={() => {}}
				approval={{ ...base, input: { mode: "url", url } }}
				prompt={{ kind: "confirm", message: "Continue?", title: "Sign in" }}
			/>,
		);
	const h = form("https://login.example.org/auth");
	expect(h).toContain("Open login.example.org");
	expect(h).toContain("noopener noreferrer");
	for (const url of [
		"javascript:bad()",
		"https://evil@example.org",
		"http://example.org",
	])
		expect(form(url)).not.toContain("href=");
});

test("an edit approval shows every field of each chunk", () => {
	const h = html({
		...base,
		tool: "multi_replace_file_content",
		input: {
			TargetFile: "src/a.ts",
			Path: "src/other.ts",
			ReplacementChunks: [
				{
					TargetContent: "a",
					ReplacementContent: "b",
					AllowMultiple: true,
					StartLine: 41,
				},
				{ Target: "c", TargetContent: "hidden", Replacement: "d" },
			],
		},
	});
	expect(h).toMatch(/AllowMultiple[\s\S]*true[\s\S]*StartLine[\s\S]*41/);
	expect(h).toMatch(/TargetContent[\s\S]*hidden/);
	expect(h).toContain("src/a.ts");
	expect(h).toContain("src/other.ts");
	expect(h).not.toContain("ReplacementChunks");
});
