/**
 * pi-daemon — the shared text owners' tests.
 *
 * `BoundedText` keeps every tool answer inside one character budget with the
 * caller's own notice; `Utf8Tail` keeps the newest bytes of a text on a
 * character boundary. The cases pin the exact boundary and suffix.
 */

import { test, assertEq } from "./harness.ts";
import { BoundedText } from "../../pi/extensions/shared/bounded-text.ts";
import { Utf8Tail } from "../../pi/extensions/shared/utf8-tail.ts";

test("BoundedText: a text inside the budget is returned whole", () => {
	assertEq(BoundedText.truncate("abc", 3, "!"), "abc",
		"exactly at the budget is not truncated");
	assertEq(BoundedText.truncate("abc", 4, "!"), "abc", "under the budget");
});

test("BoundedText: a longer text is cut to the budget then the suffix", () => {
	assertEq(BoundedText.truncate("abcdef", 3, "\n… truncated (6 chars)"),
		"abc\n… truncated (6 chars)", "the head and the caller's notice");
	assertEq(BoundedText.truncate("abcdef", 0, "…"), "…", "a zero budget");
});

test("BoundedText: a suffix that counts inside the budget", () => {
	assertEq(BoundedText.within("abcdef", 6, "..."), "abcdef",
		"exactly at the budget is not truncated");
	assertEq(BoundedText.within("abcdefg", 6, "..."), "abc...",
		"the suffix is part of the six characters");
	assertEq(BoundedText.within("abcd", 2, "..."), "...",
		"a budget under the suffix keeps the suffix alone");
});

test("Utf8Tail: a supplementary character is kept whole", () => {
	const text = "a\u{1F600}";
	assertEq(Utf8Tail.take(text, 4), "\u{1F600}", "the pair fits in four bytes");
	assertEq(Utf8Tail.take(text, 3), "", "no half of the pair survives");
	assertEq(Utf8Tail.take(text, 5), text, "the whole text fits");
	assertEq(Utf8Tail.take(text, 0), "", "a zero budget keeps nothing");
});

test("Utf8Tail: the suffix is the longest whole-character one that fits", () => {
	const text = "a\u00e9\u20ac\u{1F600}z";
	const points = [...text];
	for (let max = -1; max <= Buffer.byteLength(text, "utf8") + 1; max++) {
		let expected = "";
		for (let at = points.length - 1; at >= 0; at--) {
			const candidate = points.slice(at).join("");
			if (Buffer.byteLength(candidate, "utf8") <= max) expected = candidate;
		}
		assertEq(Utf8Tail.take(text, max), expected, `budget ${max}`);
	}
});

test("Utf8Tail: a clipped ticket stream keeps the newest character whole", async () => {
	const { TicketStream } = await import(
		"../../pi/extensions/tickets/ticket-stream.ts");
	const source = {
		outputFrom: async (_id: string, offset: number) => {
			const data = offset === 0 ? Buffer.from("a\u{1F600}") : Buffer.alloc(0);
			return { data, next: offset + data.length };
		},
	};
	const stream = new TicketStream("t-1", 4);
	await stream.pull(source, 2);
	assertEq(stream.tail(), "\u{1F600}", "five bytes keep the four-byte character");
});
