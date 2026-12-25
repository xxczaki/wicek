import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { Authority } from './broker/authority.ts';
import { BrowserTraffic } from './broker/browser-traffic.ts';
import {
	type BrokerConfig,
	type LoginsAuth,
	loadConfig,
} from './broker/config.ts';
import { Gateway } from './broker/gateway.ts';
import type { Logins } from './broker/logins.ts';
import { ProxyServer } from './broker/proxy.ts';
import logger from './utils/logger.ts';

const LOCALHOST = '127.0.0.1';
const BROKER_CONFIG = process.env.BROKER_CONFIG ?? '/etc/broker/config.json';
const BROKER_STATE_DIR = process.env.BROKER_STATE_DIR ?? '/run/broker-state';
const BROKER_CA_DIR = process.env.BROKER_CA_DIR ?? '/run/broker-ca';
const BROKER_LISTEN_HOST = process.env.BROKER_LISTEN_HOST ?? LOCALHOST;
const BROKER_PORT = Number(process.env.BROKER_PORT ?? 3128);
const BROKER_BROWSER_PORT = Number(process.env.BROKER_BROWSER_PORT ?? 0);
const { SSH_AUTH_SOCK, SSH_KEY_FILES = '' } = process.env;

// As PID 1, the process would otherwise ignore these
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => process.exit(0));
}

const config = loadConfig(BROKER_CONFIG);
const authority = await Authority.load(BROKER_STATE_DIR);
const logins = shareLogins(config);

if (SSH_AUTH_SOCK) startSshAgent(SSH_AUTH_SOCK, SSH_KEY_FILES);

// Chromium starts once the CA files are there and must find its proxy
if (BROKER_BROWSER_PORT) {
	const browserProxy = new ProxyServer(new BrowserTraffic(logins), authority);
	await browserProxy.listen(BROKER_BROWSER_PORT, LOCALHOST);
}
authority.publish(BROKER_CA_DIR);
const gateway = new Gateway(config, authority.pem, logins);
await new ProxyServer(gateway, authority).listen(
	BROKER_PORT,
	BROKER_LISTEN_HOST,
);
logger.info(`Broker listening on ${BROKER_LISTEN_HOST}:${BROKER_PORT}`);

/** Both proxies share one cache. The code behind it is large, so it loads on first use. */
function shareLogins({ hosts }: BrokerConfig): () => Promise<Logins> {
	const auth = hosts
		.map((rule) => rule.auth)
		.find((entry): entry is LoginsAuth => entry.type === 'logins');
	let shared: Promise<Logins> | undefined;
	return () => {
		if (!auth) throw new Error('No logins are configured');
		shared ??= import('./broker/logins.ts').then(
			(module) => new module.Logins(auth),
		);
		return shared;
	};
}

function startSshAgent(socketPath: string, keyFiles: string) {
	rmSync(socketPath, { force: true });
	execFileSync('ssh-agent', ['-a', socketPath], { stdio: 'ignore' });
	for (const keyFile of keyFiles.split(' ').filter(Boolean)) {
		execFileSync('ssh-add', ['-q', '-'], { input: readFileSync(keyFile) });
	}
}
