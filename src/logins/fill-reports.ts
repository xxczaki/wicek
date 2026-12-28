import { EventEmitter, once } from 'node:events';

const KEPT_REPORTS = 50;

interface Report {
	placeholder: string;
	error?: string;
	at: number;
}

/** Remembers what the extension did with each placeholder, so the browser tools can wait for it. */
export class FillReports {
	#reports: Report[] = [];
	#events = new EventEmitter();

	add(placeholder: string, error?: string) {
		const key = placeholder.toUpperCase();
		this.#reports.push({ placeholder: key, error, at: Date.now() });
		this.#reports = this.#reports.slice(-KEPT_REPORTS);
		this.#events.emit('report');
	}

	/** Resolves with an error message, or undefined once every placeholder typed since then is filled. */
	async wait(
		placeholders: string[],
		since: number,
		timeoutMs: number,
	): Promise<string | undefined> {
		const signal = AbortSignal.timeout(timeoutMs);
		while (true) {
			const missing = placeholders.map((placeholder) =>
				placeholder.toUpperCase(),
			);
			for (const { placeholder, error, at } of this.#reports) {
				const index = missing.indexOf(placeholder);
				if (at < since || index === -1) continue;
				if (error) return error;
				missing.splice(index, 1);
			}
			if (missing.length === 0) return undefined;
			try {
				await once(this.#events, 'report', { signal });
			} catch {
				return "The page's field never received the placeholder";
			}
		}
	}
}
