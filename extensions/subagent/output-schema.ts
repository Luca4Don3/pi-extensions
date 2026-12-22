import * as fs from "node:fs";
import * as path from "node:path";

type PrimitiveSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

/** 支持的最小 JSON Schema 子集；未知关键字忽略。 */
export interface JsonSchema {
	type?: PrimitiveSchemaType | PrimitiveSchemaType[];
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

function singleTypeMatches(value: unknown, type: string): boolean {
	switch (type) {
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
			return false;
	}
}

function typeMatches(value: unknown, type: JsonSchema["type"]): boolean {
	if (type === undefined) return true;
	if (Array.isArray(type)) {
		return type.some((entry) => typeof entry === "string" && singleTypeMatches(value, entry));
	}
	return typeof type === "string" ? singleTypeMatches(value, type) : false;
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, index) => jsonDeepEqual(item, b[index]));
	}
	if (isObject(a) && isObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		return keysA.every((key) => Object.hasOwn(b, key) && jsonDeepEqual(a[key], b[key]));
	}
	return false;
}

/** 校验并返回错误列表；空数组表示通过。 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema, at = "$"): string[] {
	if (!isObject(schema as unknown)) return [`${at}: 非法 schema`];
	const errors: string[] = [];
	if (!typeMatches(value, schema.type)) {
		const expected = Array.isArray(schema.type) ? schema.type.join(" | ") : String(schema.type);
		errors.push(`${at}: 期望 ${expected}`);
		return errors;
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((item) => jsonDeepEqual(item, value))) {
		errors.push(`${at}: 不在 enum 中`);
	}
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${at}: 长度小于 ${schema.minLength}`);
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${at}: 长度大于 ${schema.maxLength}`);
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${at}: 小于 ${schema.minimum}`);
		if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${at}: 大于 ${schema.maximum}`);
	}
	if (Array.isArray(value) && schema.items !== undefined) {
		value.forEach((item, index) => errors.push(...validateAgainstSchema(item, schema.items!, `${at}[${index}]`)));
	}
	if (isObject(value)) {
		if (Array.isArray(schema.required)) {
			for (const key of schema.required) {
				if (typeof key === "string" && !Object.hasOwn(value, key)) {
					errors.push(`${at}: 缺少必填字段 ${key}`);
				}
			}
		}
		if (isObject(schema.properties)) {
			for (const [key, child] of Object.entries(schema.properties)) {
				if (Object.hasOwn(value, key) && child !== undefined) {
					errors.push(...validateAgainstSchema(value[key], child as JsonSchema, `${at}.${key}`));
				}
			}
		}
		if (schema.additionalProperties === false) {
			const allowed = new Set(isObject(schema.properties) ? Object.keys(schema.properties) : []);
			for (const key of Object.keys(value)) {
				if (!allowed.has(key)) errors.push(`${at}: 不允许的字段 ${key}`);
			}
		}
	}
	return errors;
}

function isWithinRoot(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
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
	if (!isWithinRoot(root, file)) {
		throw new Error("outputSchema 路径必须在工作目录内");
	}
	const realRoot = await fs.promises.realpath(root);
	const realFile = await fs.promises.realpath(file);
	if (!isWithinRoot(realRoot, realFile)) {
		throw new Error("outputSchema 路径必须在工作目录内");
	}
	const content = await fs.promises.readFile(realFile, "utf8");
	const parsed = JSON.parse(content);
	if (!isObject(parsed)) throw new Error("outputSchema 文件必须是 JSON 对象");
	return parsed as JsonSchema;
}
