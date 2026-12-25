import logger from '../utils/logger.ts';
import type { BrokerConfig, HostRule } from './config.ts';
import { createHandler, type Handler } from './handlers.ts';
import type { Logins } from './logins.ts';
import {
	type Forward,
	jsonReply,
	type Policy,
	type ProxyRequest,
	type Reply,
} from './proxy.ts';

/** Readers run in their own VM, so they fetch the CA from here. */
const CA_HOST = 'ca.broker';

interface Entry {
	rule: HostRule;
	host: RegExp;
	paths?: RegExp[];
	handler: Handler;
}

/** Adds credentials for the listed hosts. Other hosts are tunneled or refused. */
export class Gateway implements Policy {
	#entries: Entry[];
	#blockUnlisted: boolean;
	#caPem: string;

	constructor(
		{ hosts, blockUnlisted = false }: BrokerConfig,
		caPem: string,
		logins: () => Promise<Logins>,
	) {
		this.#entries = hosts.map((rule) => ({
			rule,
			host: globToRegExp(rule.host.toLowerCase()),
			paths: rule.paths?.map(globToRegExp),
			handler: createHandler(rule, logins),
		}));
		this.#blockUnlisted = blockUnlisted;
		this.#caPem = caPem;
	}

	route(host: string) {
		if (host === CA_HOST || this.#find(host)) return 'intercept';
		return this.#blockUnlisted ? 'refuse' : 'tunnel';
	}

	async handle(request: ProxyRequest): Promise<Reply | Forward> {
		const { method, target, path } = request;
		if (target.host === CA_HOST) return { status: 200, body: this.#caPem };

		const entry = this.#find(target.host);
		if (!entry) throw new Error(`No rule for ${target.host}`);
		const { rule, paths, handler } = entry;
		if (rule.methods && !rule.methods.includes(method)) {
			return jsonReply(405, {
				error: `${method} is not allowed on ${rule.host}`,
			});
		}
		if (paths && !isAllowed(path, paths)) {
			return jsonReply(403, {
				error: `This path is not allowed on ${rule.host}`,
			});
		}
		const decision = await handler(request);
		return 'status' in decision
			? decision
			: { ...decision, insecureTls: rule.insecureTls };
	}

	onAnswered({ method, target, path }: ProxyRequest, status: number) {
		if (this.route(target.host) !== 'intercept') return;
		logger.info(
			`broker ${target.host} ${method} ${path.split('?')[0]} ${status}`,
		);
	}

	onFailed({ target }: ProxyRequest, error: unknown) {
		logger.warn(`broker ${target.host} failed: ${describe(error)}`);
	}

	#find(host: string): Entry | undefined {
		return this.#entries.find((entry) => entry.host.test(host.toLowerCase()));
	}
}

// Also checks the path with ".." resolved, so /allowed/../other can't pass as /allowed/*
function isAllowed(path: string, patterns: RegExp[]): boolean {
	return [path.split('?')[0], new URL(`http://host${path}`).pathname].every(
		(candidate) => patterns.some((pattern) => pattern.test(candidate)),
	);
}

// JSON errors quote the input, which can be a key file
function describe(error: unknown): string {
	if (error instanceof SyntaxError) return 'invalid JSON';
	return error instanceof Error ? error.message : 'unknown error';
}

function globToRegExp(pattern: string): RegExp {
	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replaceAll('*', '.*')
		.replaceAll('?', '.');
	return new RegExp(`^${source}$`, 's');
}
