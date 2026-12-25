import http, { type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { buffer } from 'node:stream/consumers';

const REQUEST_TIMEOUT_MS = 15_000;

/** A request the broker makes for itself, e.g. to log in. Error messages never include its body. */
export function postDirectly(
	url: string,
	{
		headers,
		body,
		insecureTls = false,
	}: { headers: Record<string, string>; body: string; insecureTls?: boolean },
): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> {
	const { protocol, host, pathname } = new URL(url);
	return new Promise((resolve, reject) => {
		const request = (protocol === 'https:' ? https : http).request(
			url,
			{
				method: 'POST',
				headers: { ...headers, 'content-length': Buffer.byteLength(body) },
				rejectUnauthorized: !insecureTls,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				agent: false,
			},
			(response) => {
				const status = response.statusCode ?? 0;
				if (status < 200 || status > 299) {
					response.resume();
					reject(new Error(`${host}${pathname} answered ${status}`));
					return;
				}
				buffer(response).then(
					(content) => resolve({ headers: response.headers, body: content }),
					reject,
				);
			},
		);
		request.on('error', reject);
		request.end(body);
	});
}
