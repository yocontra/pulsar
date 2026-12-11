export const PI_STEER_OWNED = "acp-pi-steer-owned";
export const ACP_STEER_OWNED = "acp-steer-owned";
export const ownsSteering = (via: string | null | undefined) =>
	via === PI_STEER_OWNED || via === ACP_STEER_OWNED;
