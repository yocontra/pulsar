import { defineCustomElement as defineIcon } from "@ionic/core/components/ion-icon.js";
import {
	defineCustomElement as defineItemOption,
	IonItemOption as ItemOptionEl,
} from "@ionic/core/components/ion-item-option.js";
import {
	defineCustomElement as defineItemOptions,
	IonItemOptions as ItemOptionsEl,
} from "@ionic/core/components/ion-item-options.js";
import {
	defineCustomElement as defineItemSliding,
	IonItemSliding as ItemSlidingEl,
} from "@ionic/core/components/ion-item-sliding.js";
import {
	defineCustomElement as defineModal,
	IonModal as ModalEl,
} from "@ionic/core/components/ion-modal.js";
import {
	defineCustomElement as defineRefresher,
	IonRefresher as RefresherEl,
} from "@ionic/core/components/ion-refresher.js";
import {
	defineCustomElement as defineRefresherContent,
	IonRefresherContent as RefresherContentEl,
} from "@ionic/core/components/ion-refresher-content.js";
import { createComponent } from "@stencil/react-output-target/runtime";
import React from "react";

export {
	iosTransitionAnimation,
	mdTransitionAnimation,
} from "@ionic/core/components";

defineIcon();

export const IonItemSliding = createComponent<
	InstanceType<typeof ItemSlidingEl>,
	{ onIonDrag: string }
>({
	tagName: "ion-item-sliding",
	elementClass: ItemSlidingEl,
	react: React,
	events: { onIonDrag: "ionDrag" },
	defineCustomElement: defineItemSliding,
});
export const IonItemOptions = createComponent<
	InstanceType<typeof ItemOptionsEl>,
	{ onIonSwipe: string }
>({
	tagName: "ion-item-options",
	elementClass: ItemOptionsEl,
	react: React,
	events: { onIonSwipe: "ionSwipe" },
	defineCustomElement: defineItemOptions,
});
export const IonItemOption = createComponent<InstanceType<typeof ItemOptionEl>>(
	{
		tagName: "ion-item-option",
		elementClass: ItemOptionEl,
		react: React,
		events: {},
		defineCustomElement: defineItemOption,
	},
);
export const IonRefresher = createComponent<
	InstanceType<typeof RefresherEl>,
	{ onIonRefresh: string }
>({
	tagName: "ion-refresher",
	elementClass: RefresherEl,
	react: React,
	events: { onIonRefresh: "ionRefresh" },
	defineCustomElement: defineRefresher,
});
export const IonRefresherContent = createComponent<
	InstanceType<typeof RefresherContentEl>
>({
	tagName: "ion-refresher-content",
	elementClass: RefresherContentEl,
	react: React,
	events: {},
	defineCustomElement: defineRefresherContent,
});
export const IonModal = createComponent<
	InstanceType<typeof ModalEl>,
	{
		onIonModalDidDismiss: string;
		onIonModalWillDismiss: string;
		onIonModalDidPresent: string;
		onIonBreakpointDidChange: string;
	}
>({
	tagName: "ion-modal",
	elementClass: ModalEl,
	react: React,
	events: {
		onIonModalDidDismiss: "ionModalDidDismiss",
		onIonModalWillDismiss: "ionModalWillDismiss",
		onIonModalDidPresent: "ionModalDidPresent",
		onIonBreakpointDidChange: "ionBreakpointDidChange",
	},
	defineCustomElement: defineModal,
});
