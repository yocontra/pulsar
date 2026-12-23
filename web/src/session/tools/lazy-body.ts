import { type ComponentType, lazy } from "react";
import type { BodyProps } from "./bodies.tsx";

type Bodies = typeof import("./bodies.tsx");

export function lazyBody(
	name: {
		[K in keyof Bodies]: Bodies[K] extends ComponentType<BodyProps> ? K : never;
	}[keyof Bodies],
): ComponentType<BodyProps> {
	return lazy(() =>
		import("./bodies.tsx").then((m) => ({
			default: m[name] as ComponentType<BodyProps>,
		})),
	);
}

type OmpBodies = typeof import("./omp.tsx");

export const ompBody = (
	name: "OmpReadBody" | "OmpGrepBody" | "OmpGlobBody",
): ComponentType<BodyProps> =>
	lazy(() =>
		import("./omp.tsx").then((m: OmpBodies) => ({
			default: m[name],
		})),
	);
