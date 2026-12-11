import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import type { Hello } from "../../src/api/types.ts";
import { expect, withPasskey } from "../fixtures.ts";
import { apiGet } from "../helpers.ts";

export const REAL_PORT = Number(process.env.PULSAR_REAL_PORT ?? 47392);
export const REAL_LOCAL = `http://localhost:${REAL_PORT}`;
export const REAL_CONTROL = `http://127.0.0.1:${Number(process.env.PULSAR_REAL_CONTROL_PORT ?? REAL_PORT + 1)}`;

export interface RealAgents {
	teammatePort: number;
	fixer: string;
	reviewer: string;
	differ: string;
	differCwd: string;
	socketPath: string;
	others: string[];
}

export const realHello = (request: APIRequestContext, base = "") =>
	apiGet<Hello>(request, `${base}/api/v1/hello`);

export async function realAgents(
	request: APIRequestContext,
): Promise<RealAgents> {
	const res = await request.get(`${REAL_CONTROL}/agents`);
	expect(res.ok()).toBe(true);
	return (await res.json()) as RealAgents;
}

export async function realPasskey(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
) {
	await page.goto(`${REAL_LOCAL}/`);
	await withPasskey(page, request, context, { mock: false });
}

export async function openRealHome(
	page: Page,
	request: APIRequestContext,
	base = "",
) {
	const h = await realHello(request, base);
	await page.goto(`${base}/`);
	await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toBeVisible();
	return h;
}
