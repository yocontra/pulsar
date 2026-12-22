import { expect, test } from "bun:test";
import { SessionHistory } from "../src/service/session-history.ts";
import { Store } from "../src/store.ts";

test("saved-session search matches names with non-ASCII capital letters", () => {
	const store = new Store(":memory:");
	try {
		const history = new SessionHistory(store, "studio");
		const save = (
			id: string,
			name: string,
			project: string,
			lastSeen: number,
		) =>
			store.run(
				"INSERT INTO session_history(id,binding) VALUES(?,?)",
				id,
				JSON.stringify({
					name,
					harness: "claude",
					project,
					lastSeen,
					meta: {},
				}),
			);
		save("claude:a", "Überblick", "docs", 3);
		save("claude:b", "Привет мир", "Ärger", 2);
		save("claude:c", "Plain", "docs", 1);
		const ids = (query: string) =>
			history.search(query, []).map((hit) => hit.id);
		expect([
			ids("überblick"),
			ids("ÜBERBLICK docs"),
			ids("привет"),
			ids("ärger МИР"),
			ids("PLAIN"),
			ids("docs"),
		]).toEqual([
			["claude:a"],
			["claude:a"],
			["claude:b"],
			["claude:b"],
			["claude:c"],
			["claude:a", "claude:c"],
		]);
	} finally {
		store.close();
	}
});
