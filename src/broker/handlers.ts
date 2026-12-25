import { type Auth, type HostRule, readSecret } from './config.ts';
import type { Logins } from './logins.ts';
import { checkModelCall } from './model.ts';
import type { Forward, ProxyRequest, Reply, Target } from './proxy.ts';
import { postDirectly } from './request.ts';
import {
	cacheToken,
	createEnableBankingToken,
	fetchGitHubAppToken,
	fetchGoogleToken,
} from './tokens.ts';

const MAX_UNIFI_BODY_BYTES = 10 * 1024 * 1024;
const REMOVED_REQUEST_HEADERS = [
	'authorization',
	'cookie',
	'x-api-key',
	'x-csrf-token',
];
const REMOVED_RESPONSE_HEADERS = [
	'set-cookie',
	'x-csrf-token',
	'x-updated-csrf-token',
];

export type Handler = (request: ProxyRequest) => Promise<Reply | Forward>;

/** Returns what the broker does with requests to a listed host. */
export function createHandler(
	{ auth, insecureTls }: HostRule,
	logins: () => Promise<Logins>,
): Handler {
	switch (auth.type) {
		case 'bearer':
			return authorize(() => `Bearer ${readSecret(auth.tokenFile)}`);
		case 'claude':
			return async (request) => ({
				body: await checkModelCall(request),
				...withAuthorization(`Bearer ${readSecret(auth.tokenFile)}`),
			});
		case 'home-assistant':
			return async () => ({
				...withAuthorization(`Bearer ${readSecret(auth.tokenFile)}`),
				rewriteMessage: (text) =>
					replaceAccessToken(text, readSecret(auth.tokenFile)),
			});
		case 'basic':
			return authorize(() =>
				basic(
					auth.username ?? readSecret(auth.usernameFile ?? ''),
					readSecret(auth.passwordFile),
				),
			);
		case 'enable-banking':
			return authorize(() => {
				const applicationId = readSecret(auth.applicationIdFile);
				const privateKey = readSecret(auth.privateKeyFile);
				return `Bearer ${createEnableBankingToken(applicationId, privateKey)}`;
			});
		case 'google-service-account': {
			const token = cacheToken(() =>
				fetchGoogleToken(auth.keyFile, auth.scopes),
			);
			return authorize(async () => `Bearer ${await token()}`);
		}
		case 'github-app': {
			const token = gitHubAppToken(auth);
			return authorize(async () =>
				auth.scheme === 'basic'
					? basic('x-access-token', await token())
					: `Bearer ${await token()}`,
			);
		}
		case 'unifi':
			return createUnifiHandler(auth, insecureTls);
		case 'imap':
			return async (request) => {
				const { answerMail } = await import('./mail.ts');
				return answerMail(request, auth);
			};
		case 'logins':
			return async (request) => {
				const { answerLogins } = await import('./logins.ts');
				return answerLogins(request, await logins());
			};
		default:
			throw new Error(`Unknown auth type ${(auth as Auth).type}`);
	}
}

function authorize(authorization: () => string | Promise<string>): Handler {
	return async () => withAuthorization(await authorization());
}

function withAuthorization(authorization: string): Forward {
	return withCredentials({ authorization });
}

function withCredentials(addedHeaders: Record<string, string>): Forward {
	return {
		addedHeaders,
		removedRequestHeaders: REMOVED_REQUEST_HEADERS,
		removedResponseHeaders: REMOVED_RESPONSE_HEADERS,
	};
}

function basic(username: string, password: string): string {
	return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function replaceAccessToken(text: string, token: string): string {
	let message: { type?: unknown } | null;
	try {
		message = JSON.parse(text);
	} catch {
		return text;
	}
	return message?.type === 'auth'
		? JSON.stringify({ ...message, access_token: token })
		: text;
}

const gitHubAppTokens = new Map<string, () => Promise<string>>();

// api.github.com and github.com use the same installation token
function gitHubAppToken(auth: Extract<Auth, { type: 'github-app' }>) {
	const { clientIdFile, installationIdFile, privateKeyFile, apiUrl } = auth;
	const key = JSON.stringify([
		clientIdFile,
		installationIdFile,
		privateKeyFile,
		apiUrl,
	]);
	const token =
		gitHubAppTokens.get(key) ?? cacheToken(() => fetchGitHubAppToken(auth));
	gitHubAppTokens.set(key, token);
	return token;
}

interface UnifiSession {
	cookie: string;
	csrfToken: string;
}

function createUnifiHandler(
	auth: Extract<Auth, { type: 'unifi' }>,
	insecureTls = false,
): Handler {
	let current: Promise<UnifiSession> | undefined;
	const getSession = (target: Target) => {
		current ??= logInToUnifi(auth, target, insecureTls).catch((error) => {
			current = undefined;
			throw error;
		});
		return current;
	};

	return async (request) => {
		let session = await getSession(request.target);
		const body = await request.readBody(MAX_UNIFI_BODY_BYTES);
		return {
			...withCredentials(toHeaders(session)),
			body: body.length > 0 ? body : undefined,
			renewHeaders: async () => {
				// Another request may have logged in again already
				if ((await current) === session) current = undefined;
				session = await getSession(request.target);
				return toHeaders(session);
			},
			onResponseHeaders: (headers) => {
				const updated = headers['x-updated-csrf-token'];
				if (typeof updated === 'string') session.csrfToken = updated;
			},
		};
	};
}

function toHeaders({ cookie, csrfToken }: UnifiSession) {
	return { cookie, 'x-csrf-token': csrfToken };
}

async function logInToUnifi(
	auth: Extract<Auth, { type: 'unifi' }>,
	{ host, port, secure }: Target,
	insecureTls: boolean,
): Promise<UnifiSession> {
	const { headers } = await postDirectly(
		`${secure ? 'https' : 'http'}://${host}:${port}/api/auth/login`,
		{
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				username: readSecret(auth.usernameFile),
				password: readSecret(auth.passwordFile),
			}),
			insecureTls,
		},
	);
	const cookie = headers['set-cookie']
		?.find((value) => value.startsWith('TOKEN='))
		?.split(';')[0];
	const csrfToken = headers['x-csrf-token'];
	if (!cookie || typeof csrfToken !== 'string') {
		throw new Error('UniFi login did not return a session');
	}
	return { cookie, csrfToken };
}
