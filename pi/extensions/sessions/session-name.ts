/** The store's one-step `pi-` alias for hosted session names. */
export class SessionName {
	/** The other spelling the store resolves to the same session. */
	static alternate(name: string): string {
		return name.startsWith("pi-") ? name.slice(3) : `pi-${name}`;
	}
}
