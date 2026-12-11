export function sharedAddress(id: string, revision: number, prompt?: string) {
	return `shared:${revision}:${encodeURIComponent(id)}${prompt === undefined ? "" : `:${encodeURIComponent(prompt)}`}`;
}
