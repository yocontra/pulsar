import { SearchIcon } from "lucide-react";
import { observer } from "../../base/signals.ts";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { FindOverlayPortal, useFindButton } from "./FindBar.tsx";

function FindButtonPhoneImpl({
	agent,
}: {
	agent: { id: string; hasTranscript?: boolean; archived?: boolean };
	mobile: boolean;
}) {
	const { ref, root, state, open, close, toggle, disabled, why } =
		useFindButton(agent);
	return (
		<>
			<span
				ref={(el) => {
					ref.current = el;
				}}
				className={agent.archived ? "p-find-btn is-archive" : "p-find-btn"}
				title={why}
			>
				<IonButton
					aria-label="Find in messages"
					aria-pressed={open}
					disabled={disabled}
					onClick={toggle}
				>
					<SearchIcon />
				</IonButton>
			</span>
			<FindOverlayPortal
				open={open}
				state={state}
				root={root}
				mobile
				onClose={close}
			/>
		</>
	);
}

export default observer(FindButtonPhoneImpl);
