import { test as base } from "@e2e-dev/web";
import type realConfig from "../../../e2e.real.config.ts";
import { allowError, errorsFixture, expect } from "../fixtures.ts";

export const test = base.extend<
	{ errors: string[]; swGate: undefined; sendGate: undefined },
	{},
	typeof realConfig
>({
	swGate: [
		async ({ browser }, use) => {
			await browser.addInitScript(() => {
				try {
					const sw = navigator.serviceWorker;
					if (sw) sw.register = () => new Promise(() => {});
				} catch {}
			});
			await use(undefined);
		},
		{ auto: true },
	] as const,
	sendGate: [
		async ({ browser }, use) => {
			await browser.addInitScript(() => {
				try {
					sessionStorage.setItem("pulsar.sendUnproven", "1");
				} catch {}
			});
			await use(undefined);
		},
		{ auto: true },
	] as const,
	errors: errorsFixture,
});

export const describe = test.describe;
export { allowError, expect };
