import { once } from 'node:events';
import { get, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { buffer } from 'node:stream/consumers';

const GATEWAY_URL = process.env.LOGINS_GATEWAY_URL;
const GATEWAY_TIMEOUT_MS = 60_000; // 1 minute

export type GatewayParams = Record<
	string,
	string | number | boolean | undefined
>;

/** Asks the login service for mail or logins, and returns the answer as a tool result. */
export async function askGateway(
	host: string,
	path: string,
	params: GatewayParams = {},
	gatewayUrl = GATEWAY_URL,
) {
	try {
		const { status, body } = await getFromGateway(
			host,
			path,
			params,
			gatewayUrl,
		);
		return textResult(body.toString(), status !== 200);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return textResult(`The login service is unreachable: ${message}`, true);
	}
}

export function textResult(text: string, isError = false) {
	return { content: [{ type: 'text' as const, text }], isError };
}

/**
 * The made-up host picks mail or logins, and the hooks in mail.ts and logins.ts look for it to
 * keep other agents away. fetch can't set a Host header.
 */
export async function getFromGateway(
	host: string,
	path: string,
	params: GatewayParams,
	gatewayUrl = GATEWAY_URL,
): Promise<{
	status?: number;
	headers: IncomingHttpHeaders;
	body: Buffer;
}> {
	const url = new URL(path, gatewayUrl);
	for (const [name, value] of Object.entries(params)) {
		if (value !== undefined) url.searchParams.set(name, String(value));
	}
	const request = get(url, {
		headers: { host },
		signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
	});
	const [response] = (await once(request, 'response')) as [IncomingMessage];
	const { statusCode: status, headers } = response;
	return { status, headers, body: await buffer(response) };
}
