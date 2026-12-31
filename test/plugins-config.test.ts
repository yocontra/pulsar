import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginsConfigPath, pluginsDir } from "../src/paths.ts";
import { parsePluginId } from "../src/plugin-sdk.ts";
import {
	parsePluginsFile,
	readPluginsFileAsync,
	resolvePluginPlan,
	writePluginsFileAsync,
} from "../src/plugins/config.ts";
import {
	configurePlugin,
	setPluginEnabled,
	uninstallPlugin,
} from "../src/plugins/manager.ts";
import { createPluginStorage } from "../src/plugins/storage.ts";

import { withEnv, writeFakeBin } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("plugin id validation", () => {
	test("accepts valid ids and rejects invalid or reserved names", () => {
		expect(String(parsePluginId("web"))).toBe("web");
		expect(String(parsePluginId("office-3d"))).toBe("office-3d");
		expect(String(parsePluginId("a"))).toBe("a");
		expect(parsePluginId("v1")).toBeUndefined();
		expect(parsePluginId("core")).toBeUndefined();
		expect(parsePluginId("system")).toBeUndefined();
		expect(parsePluginId("plugins")).toBeUndefined();
		expect(parsePluginId("__proto__")).toBeUndefined();
		expect(parsePluginId("constructor")).toBeUndefined();
		expect(parsePluginId("../escape")).toBeUndefined();
		expect(parsePluginId("UpperCase")).toBeUndefined();
		expect(parsePluginId("123start")).toBeUndefined();
		expect(parsePluginId("a".repeat(65))).toBeUndefined();
	});
});

describe("resolvePluginPlan", () => {
	test("enables built-in plugins by default (mesh dormant)", () => {
		const plan = resolvePluginPlan({ version: 1, plugins: {} }, {}, {});
		const web = plan.plugins.find((p) => p.id === "web");
		const mesh = plan.plugins.find((p) => p.id === "mesh");
		const ssh = plan.plugins.find((p) => p.id === "ssh");
		const ports = plan.plugins.find((p) => p.id === "ports");
		const artifacts = plan.plugins.find((p) => p.id === "artifacts");
		expect(web?.enabled).toBe(true);
		expect(mesh?.enabled).toBe(true);
		expect(mesh?.config.active).toBe(false);
		expect(ssh?.enabled).toBe(true);
		expect(ports?.enabled).toBe(true);
		expect(artifacts?.enabled).toBe(true);
		expect(plan.rootUi).toBeUndefined();
	});

	test("bridges legacy settings.remote and PULSAR_REMOTE into mesh.config.active", () => {
		const fromSettings = resolvePluginPlan(
			{ version: 1, plugins: {} },
			{ remote: true },
			{},
		);
		expect(
			fromSettings.plugins.find((p) => p.id === "mesh")?.config.active,
		).toBe(true);

		const fromEnv = resolvePluginPlan(
			{ version: 1, plugins: {} },
			{ remote: false },
			{ PULSAR_REMOTE: "1" },
		);
		expect(fromEnv.plugins.find((p) => p.id === "mesh")?.config.active).toBe(
			true,
		);

		// Explicitly disabling mesh plugin overrides legacy remote: true!
		const disabled = resolvePluginPlan(
			{ version: 1, plugins: { mesh: { enabled: false } } },
			{ remote: true },
			{},
		);
		const mesh = disabled.plugins.find((p) => p.id === "mesh");
		expect(mesh?.enabled).toBe(false);
		expect(mesh?.config.active).toBe(false);
	});

	test("honors PULSAR_PLUGINS_DISABLED, PULSAR_NO_MESH, PULSAR_NO_WEB", () => {
		const plan = resolvePluginPlan(
			{
				version: 1,
				plugins: { "office-3d": { source: "local", path: "/tmp/o" } },
			},
			{},
			{
				PULSAR_PLUGINS_DISABLED: "office-3d,ssh,ports,artifacts",
				PULSAR_NO_MESH: "1",
				PULSAR_NO_WEB: "1",
			},
		);
		expect(plan.plugins.every((p) => !p.enabled)).toBe(true);
	});

	test("persists and parses plugins.json atomically including ui.root null", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-pcfg-"));
		dirs.push(dir);
		const file = join(dir, "plugins.json");
		await writePluginsFileAsync(
			{
				version: 1,
				plugins: {
					web: { source: "builtin", enabled: false },
					"office-3d": {
						source: "local",
						path: "/tmp/office",
						enabled: true,
						config: { fps: 60 },
					},
					"../bad": { source: "local", path: "/etc" },
				},
				ui: { root: null },
			},
			file,
		);
		const read = await readPluginsFileAsync(file);
		expect(read.plugins.web?.enabled).toBe(false);
		expect(read.plugins["office-3d"]?.config?.fps).toBe(60);
		expect(read.plugins["../bad"]).toBeUndefined();
		expect(read.ui?.root).toBeNull();
		expect(parsePluginsFile("not json")).toEqual({ version: 1, plugins: {} });
	});
});

describe("plugin storage", () => {
	test("reads/writes JSON and blocks path traversal", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-pstore-"));
		dirs.push(dir);
		const store = createPluginStorage("office-3d" as never, dir);
		expect(await store.readJson("layout.json", { desks: 0 })).toEqual({
			desks: 0,
		});
		await store.writeJson("layout.json", { desks: 4 });
		expect(await store.readJson("layout.json", { desks: 0 })).toEqual({
			desks: 4,
		});
		expect(await store.delete("layout.json")).toBe(true);
		expect(await store.delete("layout.json")).toBe(false);
		await expect(store.writeText("../escape.txt", "nope")).rejects.toThrow();
		await expect(store.readText("sub/file.txt")).rejects.toThrow();
		await expect(store.writeText("/abs.txt", "nope")).rejects.toThrow();
	});
});

test("a plugins.json that does not parse is never overwritten", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-pcfg-"));
	dirs.push(dir);
	await withEnv({ PULSAR_HOME: dir }, async () => {
		const file = pluginsConfigPath();
		const broken = '{"plugins":{"mesh":{"config":{"active":true}},}}';
		writeFileSync(file, broken);
		const names = /plugins\.json/;
		await expect(setPluginEnabled("ports", false)).rejects.toThrow(names);
		await expect(configurePlugin("mesh", "active", "false")).rejects.toThrow(
			names,
		);
		// The daemon and `pulsar mesh` write through this function.
		await expect(
			writePluginsFileAsync({ version: 1, plugins: {} }),
		).rejects.toThrow(names);
		expect(readFileSync(file, "utf8")).toBe(broken);

		rmSync(file);
		await setPluginEnabled("ports", false);
		expect((await readPluginsFileAsync()).plugins.ports?.enabled).toBe(false);
	});
});

test.skipIf(process.platform === "win32")(
	"a failed npm uninstall is reported and keeps the plugin entry",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-pcfg-"));
		dirs.push(dir);
		await withEnv({ PULSAR_HOME: dir, PATH: `${dir}:/bin` }, async () => {
			writeFakeBin(dir, "npm", "#!/bin/sh\necho no access >&2\nexit 1\n");
			mkdirSync(pluginsDir(), { recursive: true });
			writeFileSync(join(pluginsDir(), "package.json"), "{}");
			await writePluginsFileAsync({
				version: 1,
				plugins: { greeter: { source: "npm", package: "greeter" } },
			});
			await expect(uninstallPlugin("greeter")).rejects.toThrow("no access");
			expect((await readPluginsFileAsync()).plugins.greeter).toEqual({
				source: "npm",
				package: "greeter",
			});
			writeFakeBin(dir, "npm", "#!/bin/sh\nexit 0\n");
			expect((await uninstallPlugin("greeter")).removed).toBe(true);
			expect((await readPluginsFileAsync()).plugins.greeter).toBeUndefined();
		});
	},
);
