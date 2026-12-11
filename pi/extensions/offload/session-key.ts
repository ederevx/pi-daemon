/** pi-daemon — the owning session's stable key. */

export class SessionKey {
	/** The hosted session's short name when hosted, else the conversation
	 *  file's stem, else "standalone". */
	static of(sessionFile?: string | null): string {
		const hosted = process.env.PI_HOSTED_SESSION;
		if (hosted) return hosted.replace(/^pi-/, "");
		const file = sessionFile || process.env.PI_SESSION_FILE;
		if (file) return file.replace(/\.jsonl$/, "").split("/").pop() || "standalone";
		return "standalone";
	}
}
