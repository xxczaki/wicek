import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { getOptionalEnv } from '../utils/env.ts';
import logger from '../utils/logger.ts';
import { parseDeviceKeys, ReplayGuard, verifyDeviceToken } from './auth.ts';
import { HealthStore, parseHealthBatch } from './store.ts';

export function createHealthHandler():
	| ((request: IncomingMessage, body: Buffer) => number)
	| undefined {
	const keys = parseDeviceKeys(getOptionalEnv('HEALTH_DEVICE_KEYS'));
	if (keys.size === 0) return undefined;

	const store = new HealthStore(
		join(getOptionalEnv('DATA_DIR') || '/data', 'health.db'),
	);
	const replayGuard = new ReplayGuard();

	return (request, body) => {
		const check = verifyDeviceToken({
			authorization: request.headers.authorization,
			body,
			keys,
			replayGuard,
		});
		if (!check.ok) {
			logger.warn({ reason: check.reason }, 'Rejected health upload');
			return 401;
		}

		const batch = parseHealthBatch(parseJson(body));
		if (!batch) return 400;

		store.apply(batch);
		logger.info(
			{
				device: check.keyId,
				samples: batch.samples.length,
				deleted: batch.deleted.length,
			},
			'Stored health upload',
		);
		return 204;
	};
}

function parseJson(body: Buffer): unknown {
	try {
		return JSON.parse(body.toString('utf-8'));
	} catch {
		return undefined;
	}
}
