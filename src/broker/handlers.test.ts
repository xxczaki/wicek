import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import logger from '../utils/logger.ts';
import type { Auth, HostRule } from './config.ts';
import type { Forward, Reply } from './proxy.ts';
import {
	createGateway,
	createRequest,
	send,
	startProxy,
	startUpstream,
	writeSecret,
} from './testing.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
	modulusLength: 2048,
});
const PKCS8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PKCS1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const TOKEN: Auth = {
	type: 'bearer',
	tokenFile: writeSecret('bearer', 'real'),
};

test('rejects methods and paths outside the allowlists', async () => {
	const gateway = createGateway([
		{ host: '10.10.10.1', methods: ['GET', 'POST'], auth: TOKEN },
		{
			host: 'sheets.googleapis.com',
			paths: ['/v4/id', '/v4/id/*', '/v4/id:*'],
			auth: TOKEN,
		},
	]);
	const status = async (url: string, method = 'GET') => {
		const decision = await gateway.handle(createRequest(url, { method }));
		return 'status' in decision ? decision.status : 'forwarded';
	};

	assert.equal(await status('https://10.10.10.1/x', 'POST'), 'forwarded');
	assert.equal(await status('https://10.10.10.1/x', 'PUT'), 405);
	const sheets = 'https://sheets.googleapis.com/v4';
	assert.equal(await status(`${sheets}/id/values/A1?x=1`), 'forwarded');
	assert.equal(await status(`${sheets}/id:batchUpdate`), 'forwarded');
	assert.equal(await status(`${sheets}/other`), 403);

	for (const path of [
		'/v4/id/../other',
		'/v4/id/%2e%2e/other',
		'/other/../v4/id',
	]) {
		const request = { ...createRequest(`${sheets}/id`), path };
		const decision = await gateway.handle(request);
		assert.equal((decision as Reply).status, 403, path);
	}
});

test('matches wildcard hosts and adds basic auth', async () => {
	const gateway = createGateway([
		{
			host: '*.icloud.com',
			auth: {
				type: 'basic',
				usernameFile: writeSecret('apple-id', 'me@example.com'),
				passwordFile: writeSecret('apple-password', 'app-pass'),
			},
		},
	]);
	assert.equal(gateway.route('P42-caldav.icloud.com'), 'intercept');
	assert.equal(gateway.route('icloud.com.evil.example'), 'tunnel');
	assert.equal(gateway.route('p42-caldav.icloudxcom'), 'tunnel');

	const decision = (await gateway.handle(
		createRequest('https://p42-caldav.icloud.com/', { method: 'PROPFIND' }),
	)) as Forward;
	assert.equal(
		decision.addedHeaders?.authorization,
		`Basic ${btoa('me@example.com:app-pass')}`,
	);
});

for (const [name, pem] of [
	['PEM', PKCS8],
	['PEM flattened by 1Password', PKCS8.replaceAll('\n', ' ')],
]) {
	test(`signs Enable Banking tokens with a ${name}`, async () => {
		const authorization = await authorizationFor({
			host: 'api.enablebanking.com',
			auth: {
				type: 'enable-banking',
				applicationIdFile: writeSecret('application-id', 'app-123'),
				privateKeyFile: writeSecret('banking-key', pem),
			},
		});
		const { header, claims } = readJwt(authorization.replace('Bearer ', ''));
		assert.equal(header.kid, 'app-123');
		assert.equal(claims.aud, 'api.enablebanking.com');
		assert.equal(claims.exp - claims.iat, 3600);
	});
}

test('exchanges one signed token for a Google access token', async (context) => {
	const assertions: string[] = [];
	const { port } = await startUpstream(context, async (request, response) => {
		const form = new URLSearchParams((await buffer(request)).toString());
		assertions.push(form.get('assertion') ?? '');
		response.end(
			JSON.stringify({
				access_token: `ya29.token-${assertions.length}`,
				expires_in: 3599,
			}),
		);
	});
	const tokenUrl = `http://127.0.0.1:${port}/token`;
	const gateway = createGateway([
		{
			host: 'sheets.googleapis.com',
			auth: {
				type: 'google-service-account',
				scopes: ['https://www.googleapis.com/auth/spreadsheets'],
				keyFile: writeSecret(
					'google-key',
					JSON.stringify({
						private_key_id: 'key-123',
						private_key: PKCS8,
						client_email: 'wicek@project.iam.gserviceaccount.com',
						token_uri: tokenUrl,
					}),
				),
			},
		},
	]);

	const request = createRequest('https://sheets.googleapis.com/v4/id');
	const decisions = [
		...(await Promise.all([gateway.handle(request), gateway.handle(request)])),
		await gateway.handle(request),
	] as Forward[];

	assert.equal(assertions.length, 1);
	for (const { addedHeaders } of decisions) {
		assert.equal(addedHeaders?.authorization, 'Bearer ya29.token-1');
	}
	const { header, claims } = readJwt(assertions[0]);
	assert.equal(header.kid, 'key-123');
	assert.equal(claims.iss, 'wicek@project.iam.gserviceaccount.com');
	assert.equal(claims.aud, tokenUrl);
	assert.equal(claims.scope, 'https://www.googleapis.com/auth/spreadsheets');
});

test('shares one GitHub installation token between hosts', async (context) => {
	const requests: { url?: string; authorization?: string }[] = [];
	const { port } = await startUpstream(context, (request, response) => {
		const { authorization } = request.headers;
		requests.push({ url: request.url, authorization });
		response.writeHead(201).end(
			JSON.stringify({
				token: `ghs_token-${requests.length}`,
				expires_at: '2999-01-01T00:00:00Z',
			}),
		);
	});
	const auth: Auth = {
		type: 'github-app',
		clientIdFile: writeSecret('client-id', 'Iv23liExample'),
		installationIdFile: writeSecret('installation-id', '4242'),
		privateKeyFile: writeSecret('github-key', PKCS1),
		apiUrl: `http://127.0.0.1:${port}`,
	};

	const [api, git] = await Promise.all([
		authorizationFor({ host: 'api.github.com', auth }),
		authorizationFor({
			host: 'github.com',
			auth: { ...auth, scheme: 'basic' },
		}),
	]);

	assert.equal(api, 'Bearer ghs_token-1');
	assert.equal(git, `Basic ${btoa('x-access-token:ghs_token-1')}`);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, '/app/installations/4242/access_tokens');
	const jwt = requests[0].authorization?.replace('Bearer ', '') ?? '';
	const { claims } = readJwt(jwt);
	assert.equal(claims.iss, 'Iv23liExample');
	assert.ok(claims.exp - claims.iat <= 600);
});

test('asks for a new token after a failed attempt', async (context) => {
	let attempts = 0;
	const { port } = await startUpstream(context, (_, response) => {
		attempts += 1;
		response
			.writeHead(attempts === 1 ? 500 : 201)
			.end(
				JSON.stringify({ token: 'ghs', expires_at: '2999-01-01T00:00:00Z' }),
			);
	});
	const gateway = createGateway([
		{
			host: 'api.github.com',
			auth: {
				type: 'github-app',
				clientIdFile: writeSecret('client-id-2', 'id'),
				installationIdFile: writeSecret('installation-id-2', '1'),
				privateKeyFile: writeSecret('github-key-2', PKCS1),
				apiUrl: `http://127.0.0.1:${port}`,
			},
		},
	]);
	const request = createRequest('https://api.github.com/');
	await assert.rejects(gateway.handle(request), /answered 500/);
	const { addedHeaders } = (await gateway.handle(request)) as Forward;
	assert.equal(addedHeaders?.authorization, 'Bearer ghs');
});

test('logs in to UniFi once, and again after a 401', async (context) => {
	const sessions: string[] = [];
	const seen: unknown[] = [];
	let expired = '';
	const { port } = await startUpstream(context, async (request, response) => {
		const body = (await buffer(request)).toString();
		if (request.url === '/api/auth/login') {
			assert.deepEqual(JSON.parse(body), {
				username: 'wicek',
				password: 'hunter22',
			});
			sessions.push(`TOKEN=session-${sessions.length + 1}`);
			response.writeHead(200, {
				'set-cookie': `${sessions.at(-1)}; Path=/; HttpOnly`,
				'x-csrf-token': `csrf-${sessions.length}`,
			});
			response.end();
			return;
		}
		const { cookie } = request.headers;
		if (cookie === expired) return void response.writeHead(401).end();
		seen.push([cookie, request.headers['x-csrf-token'], body]);
		response.writeHead(200, { 'x-updated-csrf-token': 'rotated' }).end('ok');
	});
	const { port: proxyPort } = await startProxy(
		context,
		createGateway([
			{
				host: '127.0.0.1',
				auth: {
					type: 'unifi',
					usernameFile: writeSecret('unifi-username', 'wicek'),
					passwordFile: writeSecret('unifi-password', 'hunter22'),
				},
			},
		]),
	);
	const post = (body: string) =>
		send(`http://127.0.0.1:${port}/api`, { proxyPort, method: 'POST', body });

	const first = await post('1');
	await post('2');
	expired = 'TOKEN=session-1';
	const afterExpiry = await Promise.all([post('3'), post('3')]);
	const after = await send(`http://127.0.0.1:${port}/api`, { proxyPort });

	assert.equal(first.headers['x-updated-csrf-token'], undefined);
	assert.deepEqual(
		[...afterExpiry, after].map(({ status }) => status),
		[200, 200, 200],
	);
	assert.equal(sessions.length, 2);
	assert.deepEqual(seen.slice(0, 2), [
		['TOKEN=session-1', 'csrf-1', '1'],
		['TOKEN=session-1', 'rotated', '2'],
	]);
	assert.deepEqual(seen.at(-1), ['TOKEN=session-2', 'rotated', '']);
});

test('keeps secrets out of the log', (context) => {
	const warn = context.mock.method(logger, 'warn', () => {});
	const gateway = createGateway([]);
	const request = createRequest('https://sheets.googleapis.com/?token=secret');
	try {
		JSON.parse('-----BEGIN secret');
	} catch (error) {
		gateway.onFailed(request, error);
	}
	assert.deepEqual(warn.mock.calls[0].arguments, [
		'broker sheets.googleapis.com failed: invalid JSON',
	]);
});

test('refuses to start with an unknown auth type', () => {
	const auth = { type: 'magic' } as unknown as Auth;
	assert.throws(() => createGateway([{ host: 'x', auth }]), /magic/);
});

async function authorizationFor(rule: HostRule): Promise<string> {
	const decision = (await createGateway([rule]).handle(
		createRequest(`https://${rule.host}/`),
	)) as Forward;
	return decision.addedHeaders?.authorization ?? '';
}

function readJwt(token: string) {
	const [header, claims, signature] = token.split('.');
	const isValid = verify(
		'sha256',
		Buffer.from(`${header}.${claims}`),
		publicKey,
		Buffer.from(signature, 'base64url'),
	);
	assert.ok(isValid);
	return { header: decode(header), claims: decode(claims) };
}

function decode(part: string) {
	return JSON.parse(Buffer.from(part, 'base64url').toString());
}
