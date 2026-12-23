import { PlusIcon } from "lucide-react";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { isMaterial } from "../../mobile-ui/platform.ts";
import { openDraft } from "./open.ts";

export default function PhoneButton() {
	if (isMaterial) return null;
	return (
		<IonButton aria-label="New agent" onClick={() => openDraft()}>
			<PlusIcon />
		</IonButton>
	);
}
