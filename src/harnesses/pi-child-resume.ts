export function piResumeSession(
	parent: string,
	key: string,
	session: unknown,
): string | undefined {
	if (
		/^pi:pid:[1-9]\d*$/.test(parent.slice(parent.lastIndexOf("/") + 1)) &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{3}$/.test(key) &&
		typeof session === "string" &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session)
	)
		return session;
}
