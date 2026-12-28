import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from 'node:http';
import { text } from 'node:stream/consumers';
import logger from '../utils/logger.ts';
import type { FillReports } from './fill-reports.ts';
import { HttpError } from './http-error.ts';
import type { Logins } from './logins.ts';
import type { Mail } from './mail.ts';

const LOGINS_HOST = 'logins.broker';
const MAIL_HOST = 'imap.broker';
// The ID of our own extension in chromium/extension/. Chrome derives it from the `key` in the manifest.
const EXTENSION_ORIGIN = 'chrome-extension://eajfecbeimkiabplgnijkincnflnapmd';
const FILL_TIMEOUT_MS = 25_000; // 25 seconds, a bit longer than a 1Password read may take

/** Read-only endpoints for Wicek's login and mail tools. They never return a username or password. */
export function createGateway(logins: Logins, mail: Mail): Server {
	return serve(async (request, response) => {
		if (request.method !== 'GET') {
			throw new HttpError(405, 'The login gateway is read-only');
		}
		const { pathname, searchParams } = parseUrl(request);
		const params = Object.fromEntries(searchParams);
		const { item = '' } = params;
		// Wicek's hooks look for these names to keep other agents away
		switch (`${request.headers.host}${pathname}`) {
			case `${LOGINS_HOST}/list`:
				return { logins: await logins.list() };
			case `${LOGINS_HOST}/email`:
				return mail.newestFrom(await logins.emailSites(item));
			case `${LOGINS_HOST}/otp`:
				return logins.oneTimeCode(item);
			case `${MAIL_HOST}/folders`:
				return mail.folders();
			case `${MAIL_HOST}/search`:
				return mail.search(params);
			case `${MAIL_HOST}/message`:
				return mail.message(params);
			case `${MAIL_HOST}/attachment`:
				await mail.sendAttachment(params, response);
				return;
		}
		throw new HttpError(404, `Unknown endpoint ${pathname}`);
	});
}

/**
 * Hands out real usernames and passwords, so it must only listen on 127.0.0.1. Web pages in the
 * browser can reach it too, but Chrome always sends their real Origin with a POST.
 */
export function createFillServer(
	logins: Logins,
	reports: FillReports,
	fillTimeoutMs = FILL_TIMEOUT_MS,
): Server {
	return serve(async (request) => {
		const { pathname } = parseUrl(request);
		const { origin } = request.headers;
		if (request.method !== 'POST') throw new HttpError(405, 'Expected a POST');
		// Only the browser's MCP server waits for fills, and it sends no Origin
		if (origin !== (pathname === '/wait' ? undefined : EXTENSION_ORIGIN)) {
			throw new HttpError(403, 'Only the fill extension may ask');
		}
		const body = await readJson(request);
		const placeholder = String(body.placeholder ?? '');
		const url = String(body.url ?? '');

		if (pathname === '/fill') {
			return { value: await logins.valueFor(placeholder, url) };
		}
		if (pathname === '/file') return logins.fileFor(url);
		if (pathname === '/filled') {
			const error = body.error ? String(body.error) : undefined;
			const details = { placeholder, host: new URL(url).hostname, error };
			if (error) logger.warn(details, 'Login not filled');
			else logger.info(details, 'Login filled');
			reports.add(placeholder, error);
			return {};
		}
		if (pathname === '/wait') {
			const placeholders = (body.placeholders as unknown[]).map(String);
			const since = Number(body.since);
			const error = await reports.wait(placeholders, since, fillTimeoutMs);
			if (error) logger.warn({ placeholders, error }, 'Fill failed');
			return { error };
		}
		throw new HttpError(404, `Unknown endpoint ${pathname}`);
	});
}

/** Sends the answer as JSON, unless the handler already sent a response itself. */
function serve(
	answer: (
		request: IncomingMessage,
		response: ServerResponse,
	) => Promise<object | undefined>,
): Server {
	return createServer(async (request, response) => {
		try {
			const body = await answer(request, response);
			if (body) respond(response, 200, body);
		} catch (error) {
			if (response.headersSent) {
				logger.error({ err: error }, 'Sending a response failed');
				return response.destroy();
			}
			if (error instanceof HttpError) {
				return respond(response, error.status, { error: error.message });
			}
			logger.error({ err: error }, 'Login request failed');
			respond(response, 500, { error: 'The login service failed' });
		}
	});
}

function parseUrl({ url }: IncomingMessage): URL {
	return new URL(url ?? '/', 'http://localhost');
}

async function readJson(
	request: IncomingMessage,
): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await text(request));
	} catch {
		throw new HttpError(400, 'Expected a JSON body');
	}
}

function respond(response: ServerResponse, status: number, body: object) {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}
