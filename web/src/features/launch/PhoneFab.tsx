import { Fab } from "konsta/react";
import { PlusIcon } from "lucide-react";
import { openDraft } from "./open.ts";

export default function PhoneFab() {
	return (
		<Fab
			className="p-fab"
			aria-label="New agent"
			icon={<PlusIcon />}
			onClick={() => openDraft()}
		/>
	);
}
