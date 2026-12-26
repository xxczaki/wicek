import { readFileSync } from 'node:fs';

export interface LoginsConfig {
	vault: string;
	tokenFile: string;
	mailServer: string;
	mailUsernameFile: string;
	mailPasswordFile: string;
}

export function readSecret(path: string): string {
	return readFileSync(path, 'utf8').trim();
}
