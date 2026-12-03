import type { Message } from "@earendil-works/pi-ai";

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const texts = msg.content.filter((part) => part?.type === "text" && typeof part.text === "string");
		if (texts.length) return texts.map((part) => (part as { text: string }).text).join("");
	}
	return "";
}

/** 结果是否有可交付文本；只有思考块或工具调用的回答不算完成。 */
export function hasTextOutput(messages: Message[]): boolean {
	return getFinalOutput(messages).trim().length > 0;
}
