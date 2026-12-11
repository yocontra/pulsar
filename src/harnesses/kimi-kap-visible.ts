import type { KimiReadPage } from "./kimi-kap-sender.ts";

const TICKET = /[a-zA-Z0-9]{6}\.[a-f0-9]{32}/;
const START =
	"If this task needs a Pulsar message, use Bash with the exact command pulsar agent-send ";
const SEND_END =
	" 'recipient-agent-id' 'message'. Use the recipient’s full Pulsar agent ID. Each ticket permits one operation during this prompt for five minutes. Pulsar verifies the completed Bash tool call before acting.";

const LEGACY_END =
	" 'recipient-agent-id' 'message'. Use the recipient’s full Pulsar agent ID. This ticket permits one send during this prompt for five minutes. The command stages the message. Pulsar verifies the completed tool call before sending it.";

const READ_START =
	" To discover recipient IDs, use Bash with the exact command pulsar agent-list ";
const INBOX_START =
	". To read this actor’s unread inbox without marking it read, use pulsar agent-inbox ";
const READ_END =
	". Bash returns a pending receipt. Pulsar returns read data to this actor separately.";

function legacyHint(ticket: string, sendOnly: boolean): string {
	if (sendOnly) return `${START}${ticket}${LEGACY_END}`;
	return `${START}${ticket}${SEND_END}${READ_START}${ticket}${INBOX_START}${ticket}${READ_END}`;
}

function replyHint(ticket: string): string {
	return ` To reply to an incoming Pulsar message, use Bash with pulsar reply --actor-ticket ${ticket} 'message-id' 'reply'. Use the exact ID from the incoming message or inbox.`;
}

const PAGE_HINT =
	/ To fetch only the next page, use Bash with pulsar agent-(?:list|inbox) [a-zA-Z0-9]{6}\.[a-f0-9]{32} --after [a-zA-Z0-9._+@:/-]{1,512}(?:~[0-9]{1,8})?\.$/;

export function kimiKapSendHint(
	ticket: string,
	sendOnly = false,
	next?: KimiReadPage,
): string {
	return `${legacyHint(ticket, sendOnly)} For priority or reply tracking, use pulsar send --actor-ticket ${ticket} --priority normal --expect-reply 'recipient-agent-id' 'message'. Choose normal, urgent, or fyi. Omit --expect-reply for a one-way send.${replyHint(ticket)}${next ? ` To fetch only the next page, use Bash with pulsar agent-${next.kind} ${ticket} --after ${next.after}.` : ""}`;
}

export function kimiKapVisibleText(text: string): string {
	const index = text.lastIndexOf(START);
	if (index < 0 || (index > 0 && text[index - 1] !== "\n")) return text;
	const ticket = text.slice(index + START.length, index + START.length + 39);
	if (!TICKET.test(ticket)) return text;
	const hint = text.slice(index).replace(PAGE_HINT, "");
	const recognized = [false, true].some((sendOnly) => {
		const legacy = legacyHint(ticket, sendOnly);
		return (
			hint === kimiKapSendHint(ticket, sendOnly) ||
			hint === legacy ||
			hint === legacy + replyHint(ticket)
		);
	});
	if (!recognized) return text;
	return text.slice(0, index).replace(/\n+$/, "");
}

export function kimiKapVisibleCommand(command: string): string {
	return command.replace(
		new RegExp(
			`^(pulsar agent-(?:send|list|inbox) |pulsar (?:send|reply) --actor-ticket )${TICKET.source}(?= |$)`,
		),
		"$1[ticket]",
	);
}
