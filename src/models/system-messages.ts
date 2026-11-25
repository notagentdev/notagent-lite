import type { Model } from "@earendil-works/pi-ai";

/** Whether the adapter receives system updates at their original transcript positions. */
export function keepsSystemMessagesInPlace(
	model: (Pick<Model<string>, "api"> & { compat?: unknown }) | undefined,
): boolean {
	switch (model?.api) {
		case "anthropic-messages":
		case "openai-completions":
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
		case "mistral-conversations": {
			const compat = model.compat;
			return (
				typeof compat === "object" &&
				compat !== null &&
				"supportsMidConvoSystemMessages" in compat &&
				compat.supportsMidConvoSystemMessages === true
			);
		}
		case "google-generative-ai":
		case "google-vertex":
		case "bedrock-converse-stream":
		case undefined:
			return false;
		default:
			// The gateway, faux and registered transports receive the transcript directly.
			return true;
	}
}
