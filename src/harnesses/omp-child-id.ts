const root = /^omp:[A-Za-z0-9-]{1,100}$/;
export const OMP_CHILD_KEY = /^omp-child:[A-Za-z0-9._-]{1,100}$/;

export function ompRootId(id: string | null | undefined): string | null {
	return id && root.test(id) ? id : null;
}

export function ompChildKey(sessionId: string): string {
	return `omp-child:${sessionId}`;
}
