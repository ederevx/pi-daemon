/** pi-daemon — a directory as the tool it runs in names it. */

import { resolve } from "node:path";

export class CommsDir {
	/** A local directory is the caller's; a peer's is that node's own path,
	 *  taken verbatim. */
	static local(dir: string, node?: string, ctx?: { cwd?: string }): string {
		return node ? dir : resolve(ctx?.cwd ?? process.cwd(), dir);
	}
}
