import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { GitReviewThread } from "../src/api/types.ts";
import { parsePatch } from "../src/changes/patch.ts";
import {
	asChanged,
	openThreads,
	threadIndex,
} from "../src/features/prreview/data.ts";
import { hrefFor, parseHash, registerPageName } from "../src/lib/hash.ts";
import { DiffBody } from "../src/session/Diff.tsx";

const PATCH = "@@ -10,3 +10,4 @@ fn\n a\n-b\n+B\n+C\n c\n@@ -40 +41 @@\n-x\n+y";

describe("prreview", () => {
	test("DiffBody line numbers and gutter/thread extras in unified and split modes", () => {
		const p = parsePatch(PATCH);
		expect(
			p.items
				.filter((r) => "sign" in r)
				.map((r) =>
					"sign" in r ? [r.sign, r.oldLine ?? null, r.newLine ?? null] : null,
				),
		).toEqual([
			[" ", 10, 10],
			["-", 11, null],
			["+", null, 11],
			["+", null, 12],
			[" ", 12, 13],
			["-", 40, null],
			["+", null, 41],
		]);
		const extras = {
			gutter: (r: { oldLine?: number; newLine?: number }, side: string) => (
				<button
					type="button"
					data-g={`${side}:${side === "LEFT" ? r.oldLine : r.newLine}`}
				/>
			),
			after: (r: { oldLine?: number; newLine?: number }, side: string) =>
				side === "RIGHT" && r.newLine === 12 ? (
					<p className="t">thread</p>
				) : null,
		};
		for (const layout of ["unified", "split"] as const) {
			const html = renderToStaticMarkup(
				<DiffBody
					items={p.items}
					A={null}
					B={null}
					layout={layout}
					numbers
					extras={extras}
				/>,
			);
			expect(html).toContain('class="ds-diff-ln"');
			expect(html.match(/class="ds-diff-after"/g)?.length).toBe(1);
			expect(html).toContain('data-g="RIGHT:11"');
			expect(html).toContain('data-g="LEFT:11"');
			expect(html).toContain('data-g="RIGHT:10"');
			expect(html).not.toContain('data-g="LEFT:10"');
		}
		const plain = renderToStaticMarkup(
			<DiffBody items={p.items} A={null} B={null} layout="unified" />,
		);
		expect(plain).not.toMatch(/ds-diff-ln|ds-diff-after/);
	});

	test("thread indexing, file row conversion, and route hash", () => {
		const t = (
			id: string,
			path: string,
			line: number | null,
			side: "LEFT" | "RIGHT",
			resolved = false,
		): GitReviewThread => ({
			id,
			path,
			line,
			startLine: null,
			originalLine: line,
			side,
			outdated: line === null,
			resolved,
			canResolve: true,
			canReply: true,
			comments: [],
		});
		const list = [
			t("1", "a", 4, "RIGHT"),
			t("2", "a", 4, "LEFT", true),
			t("3", "a", null, "RIGHT"),
			t("4", "b", 1, "RIGHT"),
		];
		const ix = threadIndex(list);
		expect(
			ix
				.get("a")
				?.at.get("RIGHT:4")
				?.map((x) => x.id),
		).toEqual(["1"]);
		expect(
			ix
				.get("a")
				?.at.get("LEFT:4")
				?.map((x) => x.id),
		).toEqual(["2"]);
		expect(ix.get("a")?.loose.map((x) => x.id)).toEqual(["3"]);
		expect([openThreads(list), openThreads(list, "a")]).toEqual([3, 2]);
		expect(
			asChanged({
				path: "x",
				oldPath: null,
				status: "removed",
				added: 0,
				removed: 3,
				binary: false,
				tooLarge: false,
			}),
		).toMatchObject({ status: "deleted", removed: 3 });
		expect(
			asChanged({
				path: "y",
				oldPath: null,
				status: "modified",
				added: 1,
				removed: 1,
				binary: false,
				tooLarge: true,
			}),
		).toMatchObject({ added: null, removed: null });

		try {
			registerPageName("pr");
		} catch {}
		const r = {
			view: "page" as const,
			name: "pr",
			arg: "m-7f3a/claude:abc/def",
			params: { f: "src/a b?c.ts" },
		};
		expect(parseHash(hrefFor(r))).toEqual(r);
	});
});
