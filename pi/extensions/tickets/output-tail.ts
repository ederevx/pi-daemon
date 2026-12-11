/** pi-daemon — the bounded decoded tail of one byte stream. A UTF-8
 *  sequence split across chunks is held until whole. */

import { StringDecoder } from "node:string_decoder";

import { Utf8Tail } from "../shared/utf8-tail.ts";

export class OutputTail {
	private readonly decoder = new StringDecoder("utf8");
	private retained = "";

	constructor(private readonly maxBytes: number) {}

	append(data: Buffer): void {
		this.retained = Utf8Tail.take(
			this.retained + this.decoder.write(data), this.maxBytes);
	}

	text(): string {
		return this.retained;
	}
}
