import { defineConfig, devices } from "@playwright/test";
import { runPort, serverLog, sh } from "./e2e/infra.ts";

// The UI audit capture (e2e/ui-audit.screens.ts): screenshots and a
// horizontal-overflow report of every route and state, in six variants, in
// web/test-results/ui-audit-shots/<variant>/. `bun run shots:audit`.
// Not part of `bun run test:e2e`.
const PORT = runPort("PULSAR_MOCK_PORT");
const LOG = serverLog("mock-ui-audit");

const desktop = (width: number, height: number, scheme: "light" | "dark") => ({
	...devices["Desktop Chrome"],
	viewport: { width, height },
	colorScheme: scheme,
});
// An iPhone 17 is 390 pt wide. The spec sets the root font size: 17 px, and
// 23 px for Larger Text (the largest Dynamic Type size that is not an
// accessibility size).
const phone = (scheme: "light" | "dark") => ({
	...devices["iPhone 13 Mini"],
	viewport: { width: 390, height: 844 },
	colorScheme: scheme,
});

export default defineConfig({
	testDir: "./e2e",
	testMatch: /ui-audit\.screens\.ts$/,
	outputDir: "./test-results/ui-audit-run",
	fullyParallel: false,
	workers: Number(process.env.PULSAR_E2E_WORKERS) || 3,
	retries: 0,
	timeout: 60_000,
	reporter: [["list"]],
	use: {
		baseURL: `http://127.0.0.1:${PORT}`,
		serviceWorkers: "block",
	},
	webServer: {
		command: `bun web/mock/server.ts > ${sh(LOG)} 2>&1`,
		cwd: "..",
		env: {
			PULSAR_MOCK_PORT: String(PORT),
			PULSAR_MOCK_STEADY: "1",
			PULSAR_MOCK_STREAM: "0",
			PULSAR_MOCK_FEATURES: "hosted,usage,subagents,session-sharing",
		},
		url: `http://127.0.0.1:${PORT}/api/v1/hello`,
		reuseExistingServer: false,
		stdout: "ignore",
		timeout: 20_000,
	},
	projects: [
		{ name: "desktop-light", use: desktop(1440, 900, "light") },
		{ name: "desktop-dark", use: desktop(1440, 900, "dark") },
		{ name: "desktop-narrow", use: desktop(1100, 720, "light") },
		{ name: "phone-light", use: phone("light") },
		{ name: "phone-dark", use: phone("dark") },
		{ name: "phone-large-text", use: phone("light") },
	],
});
