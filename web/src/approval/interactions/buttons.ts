export function btn(
	mobile: boolean,
	kind: "primary" | "secondary" | "danger",
): string {
	if (mobile)
		return kind === "primary"
			? "m-btn m-allow"
			: kind === "danger"
				? "m-btn danger"
				: "m-btn gray";
	return kind === "primary"
		? "ds-btn is-primary"
		: kind === "danger"
			? "ds-btn is-danger"
			: "ds-btn";
}
