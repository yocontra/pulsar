// The shared parts in one place, for lazy pages and features.
// Do not import this file on the first-download path (main.tsx, App, the two
// layouts, each register file and what they import statically): it makes
// every part below a part of the first download. Import the part's own file
// there. `test/initial-imports.test.ts` checks this.

export { apiErrorText } from "../lib/api-error.ts";
export { type ConfirmOptions, confirmAction } from "../lib/confirm.ts";
export {
	age,
	ago,
	badgeCount,
	clock,
	duration,
	needYou,
	noun,
	num,
	plural,
	STATUS_LABEL,
	shortModel,
	since,
	stamp,
	timer,
	timeText,
} from "../lib/format.ts";
export { undoToast } from "../lib/toast.ts";
export { WAKE_TAG, WAKE_WHY, wakeSummary } from "../lib/wake.ts";
export {
	AgentAvatar,
	type AvatarSize,
	HarnessGlyph,
	type HarnessKey,
	harnessKey,
	harnessName,
} from "./ui/agent-avatar.tsx";
export { AgentMark } from "./ui/agent-mark.tsx";
export { ConfirmHost } from "./ui/ConfirmHost.tsx";
export { DisabledReason } from "./ui/disabled-reason.tsx";
export { Kbd } from "./ui/kbd.tsx";
export { PageHeader, SectionHeader } from "./ui/page-header.tsx";
export {
	SegmentedControl,
	type SegmentOption,
} from "./ui/segmented.tsx";
export { Select } from "./ui/select.tsx";
export {
	Skeleton,
	SkeletonAvatar,
	SkeletonGroup,
	SkeletonText,
} from "./ui/skeleton.tsx";
export {
	ConnectionNotice,
	EmptyState,
	ErrorState,
	LoadingRows,
	NotFound,
} from "./ui/states.tsx";
export {
	type AgentState,
	AgentStatus,
	CountBadge,
	NeedsBadge,
	StatusBadge,
	StatusDot,
	type Tone,
} from "./ui/status.tsx";
export { Switch } from "./ui/switch.tsx";
