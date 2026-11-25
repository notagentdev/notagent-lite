import type { ImageContent } from "@earendil-works/pi-ai";

export interface InitialMessages {
	initialMessage?: string;
	initialImages?: ImageContent[];
	messages: string[];
}
