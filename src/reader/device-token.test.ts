import assert from 'node:assert/strict';
import {
	generateKeyPairSync,
	type KeyObject,
	randomUUID,
	sign,
} from 'node:crypto';
import { test } from 'node:test';
import {
	bodyHash,
	deviceKeyId,
	parseDeviceKeys,
	ReplayGuard,
	verifyDeviceToken,
} from './device-token.ts';

const AUDIENCE = 'wicek-reader-health';
const NOW_SECONDS = 1_800_000_000;
const deviceKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const publicKeyDer = deviceKey.publicKey.export({
	format: 'der',
	type: 'spki',
});
const keys = parseDeviceKeys(publicKeyDer.toString('base64'));
const body = Buffer.from('{"samples":[],"deleted":[]}');

test('accepts a fresh token signed by a registered device', () => {
	const result = check(createToken());
	assert.deepEqual(result, { ok: true, keyId: deviceKeyId(publicKeyDer) });
});

test('rejects a replayed token', () => {
	const replayGuard = new ReplayGuard();
	const token = createToken();
	assert.equal(check(token, { replayGuard }).ok, true);
	assert.deepEqual(check(token, { replayGuard }), {
		ok: false,
		reason: 'replayed token',
	});
});

test('rejects a token whose body hash does not match', () => {
	const result = check(createToken(), { body: Buffer.from('{}') });
	assert.deepEqual(result, { ok: false, reason: 'body hash mismatch' });
});

test('rejects expired and long-lived tokens', () => {
	assert.deepEqual(
		check(
			createToken({
				overrides: { iat: NOW_SECONDS - 200, exp: NOW_SECONDS - 100 },
			}),
		),
		{
			ok: false,
			reason: 'expired',
		},
	);
	assert.deepEqual(
		check(createToken({ overrides: { exp: NOW_SECONDS + 3600 } })),
		{
			ok: false,
			reason: 'lifetime too long',
		},
	);
});

test('rejects tokens from unknown devices and tampered signatures', () => {
	const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	assert.deepEqual(
		check(createToken({ overrides: {}, privateKey: otherKey.privateKey })),
		{
			ok: false,
			reason: 'bad signature',
		},
	);

	const [header, , signature] = createToken().split('.');
	const tamperedClaims = Buffer.from(
		JSON.stringify({ ...claimsFor(), aud: 'elsewhere' }),
	).toString('base64url');
	assert.deepEqual(check([header, tamperedClaims, signature].join('.')), {
		ok: false,
		reason: 'bad signature',
	});

	assert.deepEqual(
		check(
			createToken({
				overrides: {},
				privateKey: deviceKey.privateKey,
				keyId: 'unknown',
			}),
		),
		{
			ok: false,
			reason: 'unknown device key',
		},
	);
});

test('rejects a token meant for another reader', () => {
	assert.deepEqual(
		check(createToken({ overrides: { aud: 'wicek-reader-bank' } })),
		{
			ok: false,
			reason: 'wrong audience',
		},
	);
});

test('rejects missing and non-bearer authorization', () => {
	assert.equal(check(undefined).ok, false);
	assert.equal(check(`Basic ${createToken()}`, { raw: true }).ok, false);
});

function check(
	token: string | undefined,
	options: { replayGuard?: ReplayGuard; body?: Buffer; raw?: boolean } = {},
) {
	return verifyDeviceToken({
		audience: AUDIENCE,
		authorization: token && !options.raw ? `Bearer ${token}` : token,
		body: options.body ?? body,
		keys,
		replayGuard: options.replayGuard ?? new ReplayGuard(),
		nowSeconds: NOW_SECONDS,
	});
}

function claimsFor(overrides: Record<string, unknown> = {}) {
	return {
		aud: AUDIENCE,
		iat: NOW_SECONDS,
		exp: NOW_SECONDS + 60,
		jti: randomUUID(),
		bh: bodyHash(body),
		...overrides,
	};
}

function createToken({
	overrides = {},
	privateKey = deviceKey.privateKey,
	keyId = deviceKeyId(publicKeyDer),
}: {
	overrides?: Record<string, unknown>;
	privateKey?: KeyObject;
	keyId?: string;
} = {}) {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString('base64url');
	const signingInput = `${encode({ alg: 'ES256', typ: 'JWT', kid: keyId })}.${encode(claimsFor(overrides))}`;
	const signature = sign('sha256', Buffer.from(signingInput), {
		key: privateKey,
		dsaEncoding: 'ieee-p1363',
	});
	return `${signingInput}.${signature.toString('base64url')}`;
}
