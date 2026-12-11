import type {
	AgentRow,
	MachineCount,
	ReceiptState,
	ReconfirmCode,
	Wake,
} from "../../../src/http/wire.ts";

export type * from "../../../src/http/wire.ts";

export const API_BASE = "/api/v1";
export const API_HEADER = "X-Pulsar";

export interface SendResult {
	messageId?: string;
	total: number;
	machines: number;
	breakdown: MachineCount[];
	counts: Partial<Record<Wake | ReceiptState, number>>;
	resolveToken?: string;
	drift?: boolean;
	reconfirm?: ReconfirmCode;
	preview?: AgentRow[];
}
