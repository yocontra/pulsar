import type { Identity } from "../net/identity.ts";
import { defineService } from "../plugin-sdk.ts";
import type { PulsarService } from "../service/index.ts";

/**
 * Internal daemon service token consumed by built-in plugins (`mesh`, etc.)
 * via the exact same `ctx.use(...)` primitive as third-party plugins.
 */
export const INTERNAL_SERVICE = defineService<PulsarService>(
	"pulsar.internal.service",
);

/**
 * The verified connection identity behind a `/fed` request. The public
 * `PluginPrincipal` leaves out fields that the pool needs to admit a node.
 */
export const fedIdentities = new WeakMap<object, Identity>();
