import { rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { getOptionalEnv } from '../utils/env.ts';
import logger from '../utils/logger.ts';
import {
	parseDeviceKeys,
	ReplayGuard,
	verifyDeviceToken,
} from './device-token.ts';

// Built into the iPhone app
const AUDIENCE = 'wicek-reader-health';

const replayGuard = new ReplayGuard();

/** Replaces the Apple Health snapshot, if a registered iPhone signed this exact body. */
export async function storeHealthSnapshot(
	request: Pick<IncomingMessage, 'headers'>,
	body: Buffer,
): Promise<number> {
	const keys = parseDeviceKeys(getOptionalEnv('HEALTH_DEVICE_KEYS'));
	if (keys.size === 0) return 404;

	const check = verifyDeviceToken({
		audience: AUDIENCE,
		authorization: request.headers.authorization,
		body,
		keys,
		replayGuard,
	});
	if (!check.ok) {
		logger.warn({ reason: check.reason }, 'Rejected health snapshot');
		return 401;
	}

	try {
		JSON.parse(body.toString('utf8'));
	} catch {
		return 400;
	}

	const path = join(getOptionalEnv('DATA_DIR') || '/data', 'health.json');
	await writeFile(`${path}.tmp`, body);
	await rename(`${path}.tmp`, path);
	logger.info(
		{ device: check.keyId, bytes: body.length },
		'Stored health snapshot',
	);
	return 204;
}
