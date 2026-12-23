import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Switch } from "../src/components/ui/switch.tsx";

test("Switch is a named checkbox with the switch role and its state", () => {
	const on = renderToStaticMarkup(
		<Switch label="Share session" checked onChange={() => {}} />,
	);
	expect(on).toContain('role="switch"');
	expect(on).toContain('type="checkbox"');
	expect(on).toContain('aria-label="Share session"');
	expect(on).toContain('aria-checked="true"');
	expect(on).toContain('class="ds-switch"');
	const off = renderToStaticMarkup(
		<Switch checked={false} disabled onChange={() => {}} className="x" />,
	);
	expect(off).toContain('aria-checked="false"');
	expect(off).toContain("disabled");
	expect(off).toContain('class="ds-switch x"');
});
