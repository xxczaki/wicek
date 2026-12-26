import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { bodyHash, deviceKeyId } from './device-token.ts';
import { storeHealthSnapshot } from './health.ts';

const device = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const publicKey = device.publicKey.export({ format: 'der', type: 'spki' });
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'health-'));
	process.env.DATA_DIR = directory;
	process.env.HEALTH_DEVICE_KEYS = publicKey.toString('base64');
});

test('keeps only the latest snapshot', async () => {
	assert.equal(await upload('{"days":1}'), 204);
	assert.equal(await upload('{"days":2}'), 204);

	assert.deepEqual(await readdir(directory), ['health.json']);
	assert.equal(
		await readFile(join(directory, 'health.json'), 'utf8'),
		'{"days":2}',
	);
});

test('stores nothing unless a registered device signed this body', async () => {
	const body = Buffer.from('{"days":1}');
	const authorization = signedBy(Buffer.from('{"days":2}'));

	assert.equal(await storeHealthSnapshot({ headers: {} }, body), 401);
	assert.equal(
		await storeHealthSnapshot({ headers: { authorization } }, body),
		401,
	);
	assert.equal(await upload('not json'), 400);
	assert.deepEqual(await readdir(directory), []);
});

test('is off without device keys', async () => {
	delete process.env.HEALTH_DEVICE_KEYS;
	assert.equal(await upload('{"days":1}'), 404);
});

function upload(text: string) {
	const body = Buffer.from(text);
	return storeHealthSnapshot(
		{ headers: { authorization: signedBy(body) } },
		body,
	);
}

function signedBy(body: Buffer): string {
	const now = Math.floor(Date.now() / 1000);
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString('base64url');
	const input = `${encode({ alg: 'ES256', kid: deviceKeyId(publicKey) })}.${encode(
		{
			aud: 'wicek-reader-health',
			iat: now,
			exp: now + 60,
			jti: randomUUID(),
			bh: bodyHash(body),
		},
	)}`;
	const signature = sign('sha256', Buffer.from(input), {
		key: device.privateKey,
		dsaEncoding: 'ieee-p1363',
	});
	return `Bearer ${input}.${signature.toString('base64url')}`;
}
