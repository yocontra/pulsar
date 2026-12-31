import { web } from "@e2e-dev/web";
import { defineConfig } from "e2e";
import {
	DESKTOP_VIEWPORT,
	ensurePortEnv,
	IPHONE_13_MINI_UA,
	REAL_PHONE_VIEWPORT,
	realService,
	serverLogReporter,
} from "./web/e2e/services.ts";

const realPort = ensurePortEnv("PULSAR_REAL_PORT");
ensurePortEnv("PULSAR_REAL_CONTROL_PORT");
ensurePortEnv("PULSAR_REAL_TLS_PORT");
const realUrl = `http://127.0.0.1:${realPort}`;

export default defineConfig({
	projectId: "pulsar-real",
	tests: ["web/e2e/real/*.e2e.ts"],
	timeout: 45_000,
	actionTimeout: 15_000,
	assertionTimeout: 5_000,
	retries: 0,
	workers: 1,
	fullyParallel: false,
	output: ".e2e/real",
	trace: "retain-on-failure",
	reporters: ["list", serverLogReporter("real")],
	services: { real: realService },
	targets: [
		{
			name: "real-desktop",
			engine: web({
				browser: "chromium",
				viewport: DESKTOP_VIEWPORT,
			}),
			app: {
				url: realUrl,
				permissions: {
					"clipboard-read": "grant",
					"clipboard-write": "grant",
				},
			},
		},
		{
			name: "real-phone",
			engine: web({
				browser: "webkit",
				viewport: REAL_PHONE_VIEWPORT,
				deviceScaleFactor: 3,
				userAgent: IPHONE_13_MINI_UA,
			}),
			app: { url: realUrl },
		},
	],
});
