import * as fs from "node:fs";
import * as path from "node:path";

/** 支持的最小 JSON Schema 子集；未知关键字忽略。 */
export interface JsonSchema {
	type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
	required?: string[];
	properties?: Record<string, JsonSchema>;
	items?: JsonSchema;
	enum?: unknown[];
	additionalProperties?: boolean;
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeMatches(value: unknown, type: JsonSchema["type"]): boolean {
	switch (type) {
		case undefined:
			return true;
		case "object":
			return isObject(value);
		case "array":
			return Array.isArray(value);
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "null":
			return value === null;
		default:
			return true;
	}
}

/** 校验并返回错误列表；空数组表示通过。 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema, at = "$"): string[] {
	const errors: string[] = [];
	if (!typeMatches(value, schema.type)) {
		errors.push(`${at}: 期望 ${schema.type}`);
		return errors;
	}
	if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
		errors.push(`${at}: 不在 enum 中`);
	}
	if (typeof value === "string") {
		if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: 长度小于 ${schema.minLength}`);
		if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: 长度大于 ${schema.maxLength}`);
	}
	if (typeof value === "number") {
		if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: 小于 ${schema.minimum}`);
		if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: 大于 ${schema.maximum}`);
	}
	if (Array.isArray(value) && schema.items) {
		value.forEach((item, index) => errors.push(...validateAgainstSchema(item, schema.items!, `${at}[${index}]`)));
	}
	if (isObject(value)) {
		for (const key of schema.required ?? []) {
			if (!(key in value)) errors.push(`${at}: 缺少必填字段 ${key}`);
		}
		for (const [key, child] of Object.entries(schema.properties ?? {})) {
			if (key in value) errors.push(...validateAgainstSchema(value[key], child, `${at}.${key}`));
		}
		if (schema.additionalProperties === false) {
			const allowed = new Set(Object.keys(schema.properties ?? {}));
			for (const key of Object.keys(value)) {
				if (!allowed.has(key)) errors.push(`${at}: 不允许的字段 ${key}`);
			}
		}
	}
	return errors;
}

/** 读取 schema：以 `{` 开头视为内联 JSON，否则按 cwd 相对路径读取。 */
export async function loadOutputSchema(raw: string, cwd: string): Promise<JsonSchema> {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("outputSchema 为空");
	if (trimmed.startsWith("{")) {
		const parsed = JSON.parse(trimmed);
		if (!isObject(parsed)) throw new Error("outputSchema 必须是 JSON 对象");
		return parsed as JsonSchema;
	}
	const root = path.resolve(cwd);
	const file = path.resolve(root, trimmed);
	if (file !== root && !file.startsWith(`${root}${path.sep}`)) {
		throw new Error("outputSchema 路径必须在工作目录内");
	}
	const realRoot = await fs.promises.realpath(root).catch(() => root);
	const realFile = await fs.promises.realpath(file).catch(() => file);
	if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) {
		throw new Error("outputSchema 路径必须在工作目录内");
	}
	const content = await fs.promises.readFile(file, "utf8");
	const parsed = JSON.parse(content);
	if (!isObject(parsed)) throw new Error("outputSchema 文件必须是 JSON 对象");
	return parsed as JsonSchema;
}
