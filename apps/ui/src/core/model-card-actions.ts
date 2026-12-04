export type ModelCardAction = "alias" | "price";

export type ModelCardActionState = {
	realModelId: string | null;
	hasAliasCallback: boolean;
	hasPriceCallback: boolean;
};

/**
 * Resolves the actions available on a model card.
 *
 * Alias editing belongs to the native model identity only. Pricing targets the
 * real model ID, so alias cards keep the pricing action whenever its callback is
 * available.
 */
export const getModelCardActions = ({
	realModelId,
	hasAliasCallback,
	hasPriceCallback,
}: ModelCardActionState): ModelCardAction[] => {
	const actions: ModelCardAction[] = [];
	if (hasAliasCallback && !realModelId) {
		actions.push("alias");
	}
	if (hasPriceCallback) {
		actions.push("price");
	}
	return actions;
};
