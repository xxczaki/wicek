import { createPrivateKey, sign } from 'node:crypto';
import { type GitHubAppAuth, readSecret } from './config.ts';
import { postDirectly } from './request.ts';

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const ENABLE_BANKING_LIFETIME_SECONDS = 3600;
const GOOGLE_LIFETIME_SECONDS = 3600;
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GITHUB_API_URL = 'https://api.github.com';
// GitHub allows at most 10 minutes and refuses tokens from the future
const GITHUB_JWT_LIFETIME_SECONDS = 540;
const GITHUB_CLOCK_SKEW_SECONDS = 60;

interface Token {
	value: string;
	expiresAt: number;
}

/** Keeps a token until shortly before it expires. Concurrent callers share one request. */
export function cacheToken(
	fetchToken: () => Promise<Token>,
): () => Promise<string> {
	let token: Token | undefined;
	let pending: Promise<Token> | undefined;
	return async () => {
		if (!token || token.expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS) {
			pending ??= fetchToken().finally(() => {
				pending = undefined;
			});
			token = await pending;
		}
		return token.value;
	};
}

export function createEnableBankingToken(
	applicationId: string,
	privateKey: string,
): string {
	const issuedAt = nowInSeconds();
	return signJwt(
		{ typ: 'JWT', alg: 'RS256', kid: applicationId },
		{
			iss: 'enablebanking.com',
			aud: 'api.enablebanking.com',
			iat: issuedAt,
			exp: issuedAt + ENABLE_BANKING_LIFETIME_SECONDS,
		},
		privateKey,
	);
}

export async function fetchGoogleToken(
	keyFile: string,
	scopes: string[],
): Promise<Token> {
	const key = JSON.parse(readSecret(keyFile));
	const tokenUrl = key.token_uri ?? GOOGLE_TOKEN_URL;
	const issuedAt = nowInSeconds();
	const assertion = signJwt(
		{ typ: 'JWT', alg: 'RS256', kid: key.private_key_id },
		{
			iss: key.client_email,
			scope: scopes.join(' '),
			aud: tokenUrl,
			iat: issuedAt,
			exp: issuedAt + GOOGLE_LIFETIME_SECONDS,
		},
		key.private_key,
	);
	const response = await postDirectly(tokenUrl, {
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
			assertion,
		}).toString(),
	});
	const { access_token, expires_in = GOOGLE_LIFETIME_SECONDS } = JSON.parse(
		response.body.toString(),
	);
	return { value: access_token, expiresAt: (issuedAt + expires_in) * 1000 };
}

export async function fetchGitHubAppToken(auth: GitHubAppAuth): Promise<Token> {
	const issuedAt = nowInSeconds() - GITHUB_CLOCK_SKEW_SECONDS;
	const jwt = signJwt(
		{ typ: 'JWT', alg: 'RS256' },
		{
			iss: readSecret(auth.clientIdFile),
			iat: issuedAt,
			exp: issuedAt + GITHUB_JWT_LIFETIME_SECONDS,
		},
		readSecret(auth.privateKeyFile),
	);
	const installationId = readSecret(auth.installationIdFile);
	const response = await postDirectly(
		`${auth.apiUrl ?? GITHUB_API_URL}/app/installations/${installationId}/access_tokens`,
		{
			headers: {
				accept: 'application/vnd.github+json',
				authorization: `Bearer ${jwt}`,
				'user-agent': 'wicek-broker',
				'x-github-api-version': '2022-11-28',
			},
			body: '',
		},
	);
	const { token, expires_at } = JSON.parse(response.body.toString());
	return { value: token, expiresAt: Date.parse(expires_at) };
}

function signJwt(header: object, claims: object, privateKey: string): string {
	const unsigned = `${encodeJson(header)}.${encodeJson(claims)}`;
	const signature = sign('sha256', Buffer.from(unsigned), parseKey(privateKey));
	return `${unsigned}.${signature.toString('base64url')}`;
}

// 1Password fields can flatten the PEM onto one line, so decode the body directly
function parseKey(pem: string) {
	return createPrivateKey({
		key: Buffer.from(pem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64'),
		format: 'der',
		type: pem.includes('BEGIN RSA PRIVATE KEY') ? 'pkcs1' : 'pkcs8',
	});
}

function encodeJson(value: object): string {
	return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function nowInSeconds(): number {
	return Math.floor(Date.now() / 1000);
}
