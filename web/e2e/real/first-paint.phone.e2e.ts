import { devices } from "@playwright/test";
import { test } from "../fixtures.ts";
import { revisitPaintsFromSnapshot } from "./first-paint.shared.ts";

const { defaultBrowserType: _, ...phone } = devices["iPhone 13 Mini"];
test.use({ ...phone, browserName: "webkit" });

test("a revisit paints the last screen before the network answers (phone) @real", async ({
	page,
	request,
}) => {
	await revisitPaintsFromSnapshot(page, request, { phone: true });
});
