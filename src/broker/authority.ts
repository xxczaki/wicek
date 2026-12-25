import 'reflect-metadata';
import {
	createHash,
	randomBytes,
	webcrypto,
	X509Certificate,
} from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';
import * as x509 from '@peculiar/x509';

const KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const DAY_MS = 24 * 60 * 60_000;
const CA_LIFETIME_MS = 3650 * DAY_MS;
const LEAF_LIFETIME_MS = 90 * DAY_MS;
const LEAF_REUSE_MS = 30 * DAY_MS;
const MAX_CACHED_LEAVES = 500;
const SYSTEM_CA_BUNDLE_PATH = '/etc/ssl/certs/ca-certificates.crt';

x509.cryptoProvider.set(webcrypto as Crypto);

type CryptoKeyPair = webcrypto.CryptoKeyPair;

/** The pod's own CA, which signs a certificate for every host the broker intercepts. */
export class Authority {
	#certificate: x509.X509Certificate;
	#signingKey: CryptoKey;
	#leafKeys: CryptoKeyPair;
	#leafKeyPem: string;
	#leaves = new Map<
		string,
		{ context: Promise<SecureContext>; issuedAt: number }
	>();

	private constructor(
		certificate: x509.X509Certificate,
		signingKey: CryptoKey,
		leafKeys: CryptoKeyPair,
		leafKeyPem: string,
	) {
		this.#certificate = certificate;
		this.#signingKey = signingKey;
		this.#leafKeys = leafKeys;
		this.#leafKeyPem = leafKeyPem;
	}

	/** Reuses the CA in `stateDirectory`, or creates it on the first start. */
	static async load(stateDirectory: string): Promise<Authority> {
		const certificatePath = join(stateDirectory, 'ca.pem');
		const keyPath = join(stateDirectory, 'ca-key.pem');
		if (!existsSync(certificatePath)) {
			const keys = await generateKeys();
			const certificate = await createCaCertificate(keys);
			writeFileSync(keyPath, await exportKey(keys.privateKey), { mode: 0o600 });
			replaceFile(certificatePath, toPem(certificate));
		}
		const leafKeys = await generateKeys();
		return new Authority(
			new x509.X509Certificate(readFileSync(certificatePath, 'utf8')),
			await importKey(readFileSync(keyPath, 'utf8')),
			leafKeys,
			await exportKey(leafKeys.privateKey),
		);
	}

	get pem(): string {
		return toPem(this.#certificate);
	}

	/** Writes what the clients need to trust the CA. The key stays in the state directory. */
	publish(directory: string) {
		const publicKey = new X509Certificate(this.pem).publicKey.export({
			type: 'spki',
			format: 'der',
		});
		const spkiHash = createHash('sha256').update(publicKey).digest('base64');
		const systemCas = readFileSync(SYSTEM_CA_BUNDLE_PATH, 'utf8');
		replaceFile(join(directory, 'bundle.pem'), `${systemCas}\n${this.pem}`);
		replaceFile(join(directory, 'spki'), `${spkiHash}\n`);
		replaceFile(join(directory, 'ca.pem'), this.pem);
	}

	contextFor(host: string): Promise<SecureContext> {
		const cached = this.#leaves.get(host);
		if (cached && Date.now() - cached.issuedAt < LEAF_REUSE_MS) {
			return cached.context;
		}
		if (this.#leaves.size >= MAX_CACHED_LEAVES) this.#leaves.clear();
		const context = this.#issue(host);
		context.catch(() => this.#leaves.delete(host));
		this.#leaves.set(host, { context, issuedAt: Date.now() });
		return context;
	}

	async #issue(host: string): Promise<SecureContext> {
		const leaf = await x509.X509CertificateGenerator.create({
			serialNumber: createSerialNumber(),
			subject: 'CN=Wicek broker leaf',
			issuer: this.#certificate.subject,
			notBefore: new Date(Date.now() - DAY_MS),
			notAfter: new Date(Date.now() + LEAF_LIFETIME_MS),
			signingAlgorithm: KEY_ALGORITHM,
			publicKey: this.#leafKeys.publicKey,
			signingKey: this.#signingKey,
			extensions: [
				new x509.SubjectAlternativeNameExtension([
					{ type: isIP(host) ? 'ip' : 'dns', value: host },
				]),
				new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
				new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
				await x509.AuthorityKeyIdentifierExtension.create(this.#certificate),
			],
		});
		// Chromium looks for the trusted SPKI hash in the chain, so send the CA too
		return createSecureContext({
			key: this.#leafKeyPem,
			cert: `${toPem(leaf)}${this.pem}`,
		});
	}
}

async function createCaCertificate(keys: CryptoKeyPair) {
	return x509.X509CertificateGenerator.createSelfSigned({
		serialNumber: createSerialNumber(),
		name: 'CN=Wicek broker CA',
		notBefore: new Date(Date.now() - DAY_MS),
		notAfter: new Date(Date.now() + CA_LIFETIME_MS),
		signingAlgorithm: KEY_ALGORITHM,
		keys,
		extensions: [
			new x509.BasicConstraintsExtension(true, 0, true),
			new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true),
			await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
		],
	});
}

function createSerialNumber(): string {
	return `01${randomBytes(15).toString('hex')}`;
}

async function generateKeys(): Promise<CryptoKeyPair> {
	return webcrypto.subtle.generateKey(KEY_ALGORITHM, true, [
		'sign',
		'verify',
	]) as Promise<CryptoKeyPair>;
}

async function exportKey(key: CryptoKey): Promise<string> {
	const der = await webcrypto.subtle.exportKey('pkcs8', key);
	return x509.PemConverter.encode(der, 'PRIVATE KEY');
}

async function importKey(pem: string): Promise<CryptoKey> {
	const [der] = x509.PemConverter.decode(pem);
	return webcrypto.subtle.importKey('pkcs8', der, KEY_ALGORITHM, false, [
		'sign',
	]) as Promise<CryptoKey>;
}

function toPem(certificate: x509.X509Certificate): string {
	return `${certificate.toString('pem')}\n`;
}

// The clients wait for these files, so they must never see a half-written one
function replaceFile(path: string, content: string) {
	writeFileSync(`${path}.tmp`, content);
	renameSync(`${path}.tmp`, path);
}
