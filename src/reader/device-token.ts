import {
	createHash,
	createPublicKey,
	type KeyObject,
	verify,
} from 'node:crypto';

const MAX_TOKEN_LIFETIME_S = 120;
const CLOCK_SKEW_S = 30;
const ES256_SIGNATURE_BYTES = 64;

export type DeviceKeys = Map<string, KeyObject>;

export type TokenCheck =
	| { ok: true; keyId: string }
	| { ok: false; reason: string };

type TokenHeader = { alg?: unknown; kid?: unknown };
type TokenClaims = {
	aud?: unknown;
	iat?: unknown;
	exp?: unknown;
	jti?: unknown;
	bh?: unknown;
};

export function parseDeviceKeys(value: string | undefined): DeviceKeys {
	const keys: DeviceKeys = new Map();
	for (const encoded of (value ?? '').split(',')) {
		const trimmed = encoded.trim();
		if (!trimmed) continue;
		const der = Buffer.from(trimmed, 'base64');
		keys.set(
			deviceKeyId(der),
			createPublicKey({ key: der, format: 'der', type: 'spki' }),
		);
	}
	return keys;
}

export function deviceKeyId(publicKeyDer: Buffer): string {
	return createHash('sha256')
		.update(publicKeyDer)
		.digest('base64url')
		.slice(0, 16);
}

export class ReplayGuard {
	#expiryByTokenId = new Map<string, number>();

	claim({
		tokenId,
		expiresAtSeconds,
		nowSeconds,
	}: {
		tokenId: string;
		expiresAtSeconds: number;
		nowSeconds: number;
	}) {
		for (const [seenId, expiry] of this.#expiryByTokenId) {
			if (expiry + CLOCK_SKEW_S < nowSeconds) {
				this.#expiryByTokenId.delete(seenId);
			}
		}
		if (this.#expiryByTokenId.has(tokenId)) return false;
		this.#expiryByTokenId.set(tokenId, expiresAtSeconds);
		return true;
	}
}

export function verifyDeviceToken(options: {
	audience: string;
	authorization: string | undefined;
	body: Buffer;
	keys: DeviceKeys;
	replayGuard: ReplayGuard;
	nowSeconds?: number;
}): TokenCheck {
	const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
	const token = options.authorization?.match(/^Bearer (\S+)$/)?.[1];
	const parts = token?.split('.');
	if (parts?.length !== 3) return reject('malformed token');

	const [encodedHeader, encodedClaims, encodedSignature] = parts;
	const header = decodeSegment<TokenHeader>(encodedHeader);
	const claims = decodeSegment<TokenClaims>(encodedClaims);
	if (!header || !claims) return reject('malformed token');
	if (header.alg !== 'ES256') return reject('unsupported algorithm');

	const key = typeof header.kid === 'string' && options.keys.get(header.kid);
	if (!key) return reject('unknown device key');

	const signature = Buffer.from(encodedSignature, 'base64url');
	const signatureValid =
		signature.length === ES256_SIGNATURE_BYTES &&
		verify(
			'sha256',
			Buffer.from(`${encodedHeader}.${encodedClaims}`),
			{ key, dsaEncoding: 'ieee-p1363' },
			signature,
		);
	if (!signatureValid) return reject('bad signature');

	const { aud, iat, exp, jti, bh } = claims;
	if (aud !== options.audience) return reject('wrong audience');
	if (typeof iat !== 'number' || typeof exp !== 'number') {
		return reject('missing timestamps');
	}
	if (exp - iat > MAX_TOKEN_LIFETIME_S || exp <= iat) {
		return reject('lifetime too long');
	}
	if (iat > nowSeconds + CLOCK_SKEW_S) return reject('issued in the future');
	if (exp + CLOCK_SKEW_S < nowSeconds) return reject('expired');
	if (bh !== bodyHash(options.body)) return reject('body hash mismatch');
	if (typeof jti !== 'string' || jti.length < 16 || jti.length > 128) {
		return reject('bad token id');
	}
	if (
		!options.replayGuard.claim({
			tokenId: jti,
			expiresAtSeconds: exp,
			nowSeconds,
		})
	) {
		return reject('replayed token');
	}

	return { ok: true, keyId: header.kid as string };
}

export function bodyHash(body: Buffer): string {
	return createHash('sha256').update(body).digest('base64url');
}

function decodeSegment<T>(segment: string): T | undefined {
	try {
		const value = JSON.parse(
			Buffer.from(segment, 'base64url').toString('utf-8'),
		);
		return value && typeof value === 'object' ? (value as T) : undefined;
	} catch {
		return undefined;
	}
}

function reject(reason: string): TokenCheck {
	return { ok: false, reason };
}
