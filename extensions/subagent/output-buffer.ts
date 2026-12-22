import { StringDecoder } from "node:string_decoder";

// 固定资源上限：字节均按 UTF-8 编码计量，不接受模型覆盖。
export const OUTPUT_LIMITS = Object.freeze({ lineBytes: 1024 * 1024, stderrBytes: 64 * 1024,
	messageCount: 256, messageBytes: 2 * 1024 * 1024, toolIds: 1024, toolIdBytes: 4096 });

export class LineBuffer {
	private decoder = new StringDecoder("utf8");
	private pending = "";
	private bytes = 0;
	private failed = false;
	constructor(private onLine: (line: string) => void, private onOverflow: () => void) {}
	write(chunk: Buffer) {
		if (this.failed || chunk.length === 0) return;
		let start = 0;
		while (start < chunk.length) {
			const nl = chunk.indexOf(10, start);
			const end = nl === -1 ? chunk.length : nl;
			const part = chunk.subarray(start, end);
			this.bytes += part.length;
			if (this.bytes > OUTPUT_LIMITS.lineBytes) {
				this.failed = true;
				this.pending = "";
				this.onOverflow();
				return;
			}
			this.pending += this.decoder.write(part);
			if (nl !== -1) {
				// 先完成本行解码并重置状态再回调，避免 onLine 抛错后 end() 重复投递同一行。
				const line = this.pending + this.decoder.end();
				this.decoder = new StringDecoder("utf8");
				this.pending = "";
				this.bytes = 0;
				this.onLine(line);
				start = nl + 1;
			} else {
				break;
			}
		}
	}
	end() {
		if (this.failed) return;
		const line = this.pending + this.decoder.end();
		this.pending = "";
		this.bytes = 0;
		if (line) this.onLine(line);
	}
}

const STDERR_MARKER = "[stderr 已截断，仅保留尾部]\n";
const MAX_STDERR_TAIL_BYTES = OUTPUT_LIMITS.stderrBytes - Buffer.byteLength(STDERR_MARKER);

export class TailBuffer {
	private chunks: Buffer[] = [];
	private totalBytes = 0;
	private cachedText: string | undefined;
	truncated = false;

	write(chunk: Buffer) {
		if (chunk.length === 0) return;
		this.cachedText = undefined;
		if (this.totalBytes + chunk.length > MAX_STDERR_TAIL_BYTES) {
			this.truncated = true;
		}
		if (chunk.length >= MAX_STDERR_TAIL_BYTES) {
			this.chunks = [Buffer.from(chunk.subarray(chunk.length - MAX_STDERR_TAIL_BYTES))];
			this.totalBytes = MAX_STDERR_TAIL_BYTES;
			return;
		}
		this.chunks.push(Buffer.from(chunk));
		this.totalBytes += chunk.length;
		while (this.totalBytes > MAX_STDERR_TAIL_BYTES && this.chunks.length > 0) {
			const excess = this.totalBytes - MAX_STDERR_TAIL_BYTES;
			const head = this.chunks[0];
			if (head.length <= excess) {
				this.chunks.shift();
				this.totalBytes -= head.length;
			} else {
				this.chunks[0] = head.subarray(excess);
				this.totalBytes -= excess;
			}
		}
	}

	end() {
		this.cachedText = undefined;
	}

	get text() {
		if (this.cachedText !== undefined) return this.cachedText;
		const bytes = this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.totalBytes);
		let start = 0;
		if (this.truncated) {
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
		}
		const decoded = bytes.subarray(start).toString("utf8");
		this.cachedText = (this.truncated ? STDERR_MARKER : "") + decoded;
		return this.cachedText;
	}
}

export class MessageBuffer<T> {
	private sizes: number[] = [];
	bytes = 0;
	truncated = false;
	constructor(readonly messages: T[]) {}
	push(message: T) {
		const size = Buffer.byteLength(JSON.stringify(message));
		if (size > OUTPUT_LIMITS.messageBytes) { this.truncated = true; return; }
		this.messages.push(message);
		this.sizes.push(size);
		this.bytes += size;
		while (this.messages.length > OUTPUT_LIMITS.messageCount || this.bytes > OUTPUT_LIMITS.messageBytes) {
			this.messages.shift();
			this.bytes -= this.sizes.shift()!;
			this.truncated = true;
		}
	}
}

export class ToolIdBuffer {
	private ids = new Set<string>();
	truncated = false;
	get size() { return this.ids.size; }
	has(id: string) { return this.ids.has(id); }
	add(id: string): boolean {
		if (this.truncated) return false;
		if (Buffer.byteLength(id) > OUTPUT_LIMITS.toolIdBytes ||
			(!this.ids.has(id) && this.ids.size >= OUTPUT_LIMITS.toolIds)) {
			this.truncated = true;
			return false;
		}
		this.ids.add(id);
		return true;
	}
}
