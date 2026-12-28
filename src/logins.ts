import type { LoginsConfig } from './logins/config.ts';
import { FillReports } from './logins/fill-reports.ts';
import { Logins } from './logins/logins.ts';
import { Mail, openInbox } from './logins/mail.ts';
import { createFillServer, createGateway } from './logins/server.ts';
import { openVault } from './logins/vault.ts';
import logger from './utils/logger.ts';

const GATEWAY_PORT = Number(process.env.LOGINS_GATEWAY_PORT ?? 3128);
// Also set in chromium/extension/background.js
const FILL_PORT = 3129;

const config: LoginsConfig = JSON.parse(process.env.LOGINS_CONFIG ?? '{}');
const logins = new Logins(openVault(config));
const mail = new Mail(() => openInbox(config));

createFillServer(logins, new FillReports()).listen(FILL_PORT, '127.0.0.1');
createGateway(logins, mail).listen(GATEWAY_PORT, () => {
	logger.info({ port: GATEWAY_PORT }, 'Login service listening');
});
