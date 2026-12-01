// Adapted under MIT from pi-herdr-pstack/test/fixtures/faux-provider.ts at b6dfcbcf1d94578d7c61d41d9b4531b68f8afdab.
import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function verifyProvider(pi: ExtensionAPI) {
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", name: "Faux 1", contextWindow: 100_000, maxTokens: 4_000 }],
	});
	faux.setResponses([(context) => {
		const content = context.messages.findLast((message) => message.role === "user")?.content;
		const user = typeof content === "string" ? content
			: content?.map((part) => part.type === "text" ? part.text : "").join("") ?? "";
		const log = process.env.PSTACK_ADO_VERIFY_REQUESTS;
		if (log) appendFileSync(log, `${JSON.stringify(user)}\n`);
		return fauxAssistantMessage("ok");
	}]);
	pi.registerProvider(faux.provider);
}
