import { web } from "@e2e-dev/web";
import { defineConfig } from "e2e";
import {
	DESKTOP_VIEWPORT,
	ensurePortEnv,
	IOS_VIEWPORT,
	IPHONE_13_MINI_UA,
	mockService,
	PHONE_VIEWPORT,
	PIXEL_7_UA,
	serverLogReporter,
} from "./web/e2e/services.ts";

const mockPort = ensurePortEnv("PULSAR_MOCK_PORT");
const mockUrl = `http://127.0.0.1:${mockPort}`;

export default defineConfig({
	projectId: "pulsar-web",
	tests: ["web/e2e/*.e2e.ts"],
	timeout: 45_000,
	actionTimeout: 15_000,
	assertionTimeout: 5_000,
	retries: 0,
	// The mock server holds mutable state per process; CI shards across jobs.
	workers: 1,
	fullyParallel: false,
	output: ".e2e",
	trace: "retain-on-failure",
	reporters: ["list", serverLogReporter("mock")],
	services: { mock: mockService },
	targets: [
		{
			name: "desktop",
			engine: web({
				browser: "chromium",
				viewport: DESKTOP_VIEWPORT,
			}),
			app: {
				url: mockUrl,
				permissions: {
					"clipboard-read": "grant",
					"clipboard-write": "grant",
				},
			},
		},
		{
			name: "phone",
			engine: web({
				browser: "chromium",
				viewport: PHONE_VIEWPORT,
				deviceScaleFactor: 2.625,
				userAgent: PIXEL_7_UA,
			}),
			app: { url: mockUrl },
		},
		{
			name: "ios",
			engine: web({
				browser: "webkit",
				viewport: IOS_VIEWPORT,
				deviceScaleFactor: 3,
				userAgent: IPHONE_13_MINI_UA,
			}),
			app: { url: mockUrl },
		},
	],
});
