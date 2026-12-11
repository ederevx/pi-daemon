/** pi-daemon — the newest bytes of a text, on a character boundary. */

export class Utf8Tail {
	/** The longest whole-character suffix of `text` whose UTF-8 encoding
	 *  fits in `maxBytes`; `text` itself when it already fits. */
	static take(text: string, maxBytes: number): string {
		const bytes = Buffer.from(text, "utf8");
		if (bytes.length <= maxBytes) return text;
		let start = bytes.length - maxBytes;
		while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) {
			start += 1;
		}
		return bytes.subarray(start).toString("utf8");
	}
}
