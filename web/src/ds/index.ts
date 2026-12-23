// The shared parts in one place, for lazy pages and features.
// Do not import this file on the first-download path (main.tsx, App, the two
// layouts, each register file and what they import statically): it makes
// every part below a part of the first download. Import the part's own file
// there. `test/initial-imports.test.ts` checks this.
export {
	AgentAvatar,
	type AvatarSize,
	HarnessGlyph,
	type HarnessKey,
	harnessKey,
	harnessName,
} from "../components/ui/agent-avatar.tsx";
export { AgentMark } from "../components/ui/agent-mark.tsx";
export { ConfirmHost } from "../components/ui/ConfirmHost.tsx";
export { DisabledReason } from "../components/ui/disabled-reason.tsx";
export { Kbd } from "../components/ui/kbd.tsx";
export { PageHeader, SectionHeader } from "../components/ui/page-header.tsx";
export {
	SegmentedControl,
	type SegmentOption,
} from "../components/ui/segmented.tsx";
export { Select } from "../components/ui/select.tsx";
export {
	Skeleton,
	SkeletonAvatar,
	SkeletonGroup,
	SkeletonText,
} from "../components/ui/skeleton.tsx";
export {
	ConnectionNotice,
	EmptyState,
	ErrorState,
	LoadingRows,
	NotFound,
} from "../components/ui/states.tsx";
export {
	type AgentState,
	AgentStatus,
	CountBadge,
	NeedsBadge,
	StatusBadge,
	StatusDot,
	type Tone,
} from "../components/ui/status.tsx";
export { Switch } from "../components/ui/switch.tsx";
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
