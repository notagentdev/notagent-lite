import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "../../../src/extensions/index.ts";

export default function extension(pi: ExtensionAPI): void {
	const faux = fauxProvider({ provider: "rpc-e2e", models: [{ id: "test-model" }] });
	faux.setResponses([fauxAssistantMessage("answer from the faux provider")]);
	pi.registerProvider(faux.provider);
	pi.on("session_start", async (event, ctx) => {
		console.log(`extension startup: ${event.reason}`);
		const confirmed = await ctx.ui.confirm("Welcome", "Start the session?");
		ctx.ui.notify(confirmed ? "started" : "cancelled");
	});
	pi.registerCommand("handled", {
		description: "Handle a prompt locally",
		handler: async (args, ctx) => ctx.ui.notify(args),
	});
}
