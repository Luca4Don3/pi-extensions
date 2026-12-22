import type { Message } from "@earendil-works/pi-ai";

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const texts = msg.content.filter((part) => part?.type === "text" && typeof part.text === "string");
		if (texts.length === 0) continue;
		const joined = texts.map((part) => (part as { text: string }).text).join("");
		// 跳过只有空白的文本块（例如伴随 toolCall 的空字符串），避免遮蔽前一条有效回答。
		if (joined.trim().length > 0) return joined;
	}
	return "";
}

/** 结果是否有可交付文本；只有思考块或工具调用的回答不算完成。 */
export function hasTextOutput(messages: Message[]): boolean {
	return getFinalOutput(messages).trim().length > 0;
}
