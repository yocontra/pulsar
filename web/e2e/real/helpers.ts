import type { Browser } from "@e2e-dev/web";
import { type APIRequest, expect } from "e2e";
import type { Hello } from "../../src/api/types.ts";
import { withPasskey } from "../fixtures.ts";
import { apiGet } from "../helpers.ts";

export interface RealAgents {
	teammatePort: number;
	fixer: string;
	reviewer: string;
	differ: string;
	differCwd: string;
	socketPath: string;
	others: string[];
}

export const realHello = (request: APIRequest, base = "") =>
	apiGet<Hello>(request, `${base}/api/v1/hello`);

export async function realAgents(
	request: APIRequest,
	controlUrl: string,
): Promise<RealAgents> {
	const res = await request.get(`${controlUrl}/agents`);
	expect(res).toBeOK();
	return (await res.json()) as RealAgents;
}

export async function realPasskey(
	browser: Browser,
	request: APIRequest,
	baseUrl: string,
) {
	await browser.goto(`${baseUrl.replace("127.0.0.1", "localhost")}/`);
	await withPasskey(browser, request, { mock: false });
}

export async function openRealHome(
	browser: Browser,
	request: APIRequest,
	base = "",
) {
	const h = await realHello(request, base);
	await browser.goto(`${base}/`);
	await expect(browser.locator(`[data-node="m:${h.machineId}"]`)).toBeVisible();
	return h;
}
