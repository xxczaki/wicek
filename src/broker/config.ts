import { readFileSync } from 'node:fs';

export interface MailAccount {
	server: string;
	usernameFile: string;
	passwordFile: string;
}

export interface GitHubAppAuth {
	type: 'github-app';
	clientIdFile: string;
	installationIdFile: string;
	privateKeyFile: string;
	apiUrl?: string;
	scheme?: 'basic';
}

export interface LoginsAuth {
	type: 'logins';
	vault: string;
	tokenFile: string;
	mailServer: string;
	mailUsernameFile: string;
	mailPasswordFile: string;
}

export type Auth =
	| { type: 'bearer' | 'claude' | 'home-assistant'; tokenFile: string }
	| {
			type: 'basic';
			username?: string;
			usernameFile?: string;
			passwordFile: string;
	  }
	| {
			type: 'enable-banking';
			applicationIdFile: string;
			privateKeyFile: string;
	  }
	| { type: 'google-service-account'; keyFile: string; scopes: string[] }
	| { type: 'unifi'; usernameFile: string; passwordFile: string }
	| ({ type: 'imap' } & MailAccount)
	| GitHubAppAuth
	| LoginsAuth;

export interface HostRule {
	host: string;
	auth: Auth;
	methods?: string[];
	paths?: string[];
	insecureTls?: boolean;
}

export interface BrokerConfig {
	hosts: HostRule[];
	blockUnlisted?: boolean;
}

export function loadConfig(path: string): BrokerConfig {
	return JSON.parse(readFileSync(path, 'utf8'));
}

// Read on every use, so a rotated secret works without a restart
export function readSecret(path: string): string {
	return readFileSync(path, 'utf8').trim();
}
