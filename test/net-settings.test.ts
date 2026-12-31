import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSettings, writeSettings } from "../src/net/config.ts";
import { withEnv, withTempDir } from "./helpers.ts";

test("settings.json with a typo is reported and kept, not overwritten", () =>
	withTempDir("pulsar-settings-", (dir) =>
		withEnv({ PULSAR_HOME: dir }, () => {
			const file = join(dir, "settings.json");
			const broken = '{"rpId":"example.com","tls":{"cert":"c","key":"k"},}';
			writeFileSync(file, broken);
			expect(() => writeSettings({ remote: true })).toThrow(file);
			expect(readFileSync(file, "utf8")).toBe(broken);

			writeFileSync(file, '{"rpId":"example.com"}');
			writeSettings({ remote: true });
			expect(readSettings()).toEqual({ rpId: "example.com", remote: true });
			writeFileSync(file, "");
			writeSettings({ remote: false });
			expect(readSettings()).toEqual({ remote: false });
		}),
	));
