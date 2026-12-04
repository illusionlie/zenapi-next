import { describe, expect, it } from "vitest";
import { getModelCardActions } from "../apps/ui/src/core/model-card-actions";

describe("getModelCardActions", () => {
	it("shows alias and pricing actions for native models when both callbacks exist", () => {
		expect(
			getModelCardActions({
				realModelId: null,
				hasAliasCallback: true,
				hasPriceCallback: true,
			}),
		).toEqual(["alias", "price"]);
	});

	it("keeps the pricing action but hides alias editing for alias models", () => {
		expect(
			getModelCardActions({
				realModelId: "real-model",
				hasAliasCallback: true,
				hasPriceCallback: true,
			}),
		).toEqual(["price"]);
	});

	it("shows no actions when neither callback exists", () => {
		expect(
			getModelCardActions({
				realModelId: null,
				hasAliasCallback: false,
				hasPriceCallback: false,
			}),
		).toEqual([]);
	});

	it("does not show an action whose callback is missing", () => {
		expect(
			getModelCardActions({
				realModelId: null,
				hasAliasCallback: false,
				hasPriceCallback: true,
			}),
		).toEqual(["price"]);
		expect(
			getModelCardActions({
				realModelId: null,
				hasAliasCallback: true,
				hasPriceCallback: false,
			}),
		).toEqual(["alias"]);
	});

	it("does not show alias editing for alias models even when only that callback exists", () => {
		expect(
			getModelCardActions({
				realModelId: "real-model",
				hasAliasCallback: true,
				hasPriceCallback: false,
			}),
		).toEqual([]);
	});
});
