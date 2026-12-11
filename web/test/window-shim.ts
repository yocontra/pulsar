import { environmentManager } from "@tanstack/react-query";

const g = globalThis as { window?: unknown };
g.window ??= globalThis;
environmentManager.setIsServer(() => false);
