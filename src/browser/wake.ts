import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const WAKE_TIMEOUT_MS = 15_000;
const WAKE_POLL_INTERVAL_MS = 250;

export async function wakeBrowser(activityFile: string, debugUrl: string) {
	await writeFile(activityFile, `${Math.floor(Date.now() / 1000)}\n`);
	const signal = AbortSignal.timeout(WAKE_TIMEOUT_MS);
	const url = new URL('/json/version', debugUrl);
	while (!signal.aborted) {
		const response = await fetch(url, { signal }).catch(() => undefined);
		await response?.body?.cancel();
		if (response?.ok) return;
		await delay(WAKE_POLL_INTERVAL_MS);
	}
	throw new Error('Chromium did not start within 15 seconds');
}
