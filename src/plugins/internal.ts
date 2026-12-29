import { defineService } from "../plugin-sdk.ts";
import type { PulsarService } from "../service/index.ts";

/**
 * Internal daemon service token consumed by built-in plugins (`mesh`, etc.)
 * via the exact same `ctx.use(...)` primitive as third-party plugins.
 */
export const INTERNAL_SERVICE = defineService<PulsarService>(
	"pulsar.internal.service",
);
