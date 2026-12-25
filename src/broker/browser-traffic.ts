import logger from '../utils/logger.ts';
import type { Logins } from './logins.ts';
import {
	type Forward,
	jsonReply,
	type Policy,
	type ProxyRequest,
	type Reply,
	ReplyError,
} from './proxy.ts';

const LOGINS_HOST = 'logins.broker';
const EXTENSION_ORIGIN = 'chrome-extension://eajfecbeimkiabplgnijkincnflnapmd';
const MAX_FILL_REQUEST_BYTES = 64 * 1024;
const MAX_FORM_BYTES = 5 * 1024 * 1024;

/**
 * The account browser's traffic. Fills login placeholders in pages through the extension and,
 * as a fallback, in forms on their way out. It never adds API credentials.
 */
export class BrowserTraffic implements Policy {
	#logins: () => Promise<Logins>;

	constructor(logins: () => Promise<Logins>) {
		this.#logins = logins;
	}

	route() {
		return 'intercept' as const;
	}

	async handle(request: ProxyRequest): Promise<Reply | Forward> {
		if (request.target.host === LOGINS_HOST) return this.#answer(request);

		// Login forms are small. Anything larger is an upload, which must not be held in memory.
		const size = Number(request.headers['content-length'] ?? 0);
		const isEncoded = request.headers['content-encoding'] !== undefined;
		if (size === 0 || size > MAX_FORM_BYTES || isEncoded) return {};

		const body = await request.readBody(MAX_FORM_BYTES);
		if (!hasPlaceholder(body)) return { body };
		const logins = await this.#logins();
		return {
			body: await logins.fillForm(
				body,
				request.headers['content-type'] ?? '',
				request.target,
			),
		};
	}

	onAnswered({ target }: ProxyRequest, status: number) {
		if (status >= 400) logger.info(`browser ${target.host} HTTP ${status}`);
	}

	// Errors can include the full URL, so leave them out
	onFailed({ target }: ProxyRequest) {
		logger.warn(`browser ${target.host} transport error`);
	}

	async #answer(request: ProxyRequest): Promise<Reply> {
		const path = request.path.split('?')[0];
		if (request.method !== 'POST' || !['/fill', '/file'].includes(path)) {
			return jsonReply(404, { error: 'Not found' });
		}
		if (request.headers.origin !== EXTENSION_ORIGIN) {
			return jsonReply(403, { error: 'Only the fill extension may ask' });
		}
		const { url, placeholder } = parseFillRequest(
			await request.readBody(MAX_FILL_REQUEST_BYTES),
		);
		const logins = await this.#logins();
		return jsonReply(
			200,
			path === '/file'
				? await logins.fileFor(url)
				: { value: await logins.valueFor(placeholder, url) },
		);
	}
}

function hasPlaceholder(body: Buffer): boolean {
	return /wicek_login_/i.test(body.toString('latin1'));
}

function parseFillRequest(body: Buffer) {
	try {
		const { url, placeholder } = JSON.parse(body.toString());
		return { url: String(url ?? ''), placeholder: String(placeholder ?? '') };
	} catch {
		throw new ReplyError(400, 'Expected a JSON body');
	}
}
