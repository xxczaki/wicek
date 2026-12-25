import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Authority } from './authority.ts';

test('keeps its CA across restarts and publishes only the certificate', async () => {
	const stateDirectory = mkdtempSync(join(tmpdir(), 'broker-state-'));
	const caDirectory = mkdtempSync(join(tmpdir(), 'broker-ca-'));
	const first = await Authority.load(stateDirectory);
	const second = await Authority.load(stateDirectory);
	assert.equal(second.pem, first.pem);

	second.publish(caDirectory);
	const read = (name: string) => readFileSync(join(caDirectory, name), 'utf8');
	assert.equal(read('ca.pem'), first.pem);
	assert.ok(read('bundle.pem').includes(first.pem.trim()));
	assert.doesNotMatch(read('bundle.pem'), /PRIVATE KEY/);

	const { publicKey } = new X509Certificate(first.pem);
	const key = publicKey.export({ type: 'spki', format: 'der' });
	const hash = createHash('sha256').update(key).digest('base64');
	assert.equal(read('spki').trim(), hash);

	const keyMode = statSync(join(stateDirectory, 'ca-key.pem')).mode;
	assert.equal(keyMode & 0o077, 0);
});
