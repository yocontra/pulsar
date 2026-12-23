import { PlusIcon } from "lucide-react";
import { openDraft } from "../../lib/draft-seed.ts";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { isMaterial } from "../../mobile-ui/platform.ts";

export default function PhoneButton() {
	if (isMaterial) return null;
	return (
		<IonButton aria-label="New agent" onClick={() => openDraft()}>
			<PlusIcon />
		</IonButton>
	);
}
