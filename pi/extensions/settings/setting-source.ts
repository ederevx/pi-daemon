/** pi-daemon — one setting's source precedence. */

/** The effective value and whether the environment pinned it. */
export interface ResolvedSetting<T> {
	value: T;
	pinned: boolean;
}

/** Environment first, then the stored value, then the owner's default. */
export class SettingSource {
	static resolve<T>(
		env: string,
		readStored: () => unknown,
		fallback: T,
		decodeEnv: (raw: string) => T | null,
		decodeStored: (raw: unknown) => T | null,
	): ResolvedSetting<T> {
		return SettingSource.resolveCandidates(
			process.env[env],
			readStored,
			fallback,
			decodeEnv,
			decodeStored,
		);
	}

	/** One already-captured environment value, then the stored value,
	 *  then an optional legacy source, then the owner's default. */
	static resolveCandidates<T>(
		raw: string | undefined,
		readStored: () => unknown,
		fallback: T,
		decodeEnv: (raw: string) => T | null,
		decodeStored: (raw: unknown) => T | null,
		readLegacy?: () => T | null,
	): ResolvedSetting<T> {
		if (raw !== undefined && raw !== "") {
			const value = decodeEnv(raw);
			if (value !== null) return { value, pinned: true };
		}
		const stored = readStored();
		const value = stored === undefined || stored === ""
			? null : decodeStored(stored);
		if (value !== null) return { value, pinned: false };
		const legacy = readLegacy?.();
		return { value: legacy ?? fallback, pinned: false };
	}
}
