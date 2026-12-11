/** pi-daemon — the bounded snapshot text: oldest lines leave the longest
 *  section until the sections fit, never below a header. The folded line
 *  is not counted in the budget. */

import type { FeedSection } from "./feed-section.ts";

export class FeedSnapshot {
	private static readonly MAX_BYTES = 16 * 1024;

	static text(sections: readonly FeedSection[], folded: string | null): string {
		FeedSnapshot.fit(sections);
		const out = sections.map((section) => section.text());
		if (folded !== null) out.push(folded);
		return out.join("\n");
	}

	private static fit(sections: readonly FeedSection[]): void {
		let bytes = sections.reduce((total, section) => total + section.bytes(), 0);
		while (bytes > FeedSnapshot.MAX_BYTES) {
			const longest = FeedSnapshot.longest(sections);
			if (!longest || longest.lineCount === 0) break;
			bytes -= longest.dropOldest();
		}
	}

	/** The first section with the most lines. */
	private static longest(
		sections: readonly FeedSection[],
	): FeedSection | undefined {
		let best: FeedSection | undefined;
		for (const section of sections) {
			if (!best || section.lineCount > best.lineCount) best = section;
		}
		return best;
	}
}
