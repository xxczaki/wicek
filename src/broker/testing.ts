import { mkdtempSync, writeFileSync } from 'node:fs';
import http, {
	type IncomingHttpHeaders,
	type RequestListener,
	type Server,
} from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { TestContext } from 'node:test';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { Authority } from './authority.ts';
import type { BrokerConfig, HostRule } from './config.ts';
import { Gateway } from './gateway.ts';
import { type Policy, type ProxyRequest, ProxyServer } from './proxy.ts';

const directory = mkdtempSync(join(tmpdir(), 'broker-test-'));
const upstreamAuthority = Authority.load(
	mkdtempSync(join(directory, 'upstream-')),
);

export interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

export function writeSecret(name: string, value: string): string {
	const path = join(directory, name);
	writeFileSync(path, `${value}\n`);
	return path;
}

export async function startUpstream(
	context: TestContext,
	listener: RequestListener,
	{ secure = false } = {},
): Promise<{ port: number; server: Server }> {
	const authority = await upstreamAuthority;
	const server = secure
		? https.createServer(
				{
					SNICallback: (host, done) =>
						authority
							.contextFor(host)
							.then((secureContext) => done(null, secureContext), done),
				},
				listener,
			)
		: http.createServer(listener);
	await new Promise<void>((resolve) => server.listen(0, resolve));
	context.after(() => {
		server.close();
		server.closeAllConnections();
	});
	return { port: (server.address() as AddressInfo).port, server };
}

/** Answers with what it received. */
export const echo: RequestListener = async (request, response) => {
	const body = await buffer(request);
	response.writeHead(200, {
		'set-cookie': 'session=secret',
		'x-csrf-token': 'secret',
	});
	response.end(
		JSON.stringify({
			method: request.method,
			path: request.url,
			headers: request.headers,
			rawHeaders: request.rawHeaders,
			body: body.toString(),
		}),
	);
};

export async function startProxy(context: TestContext, policy: Policy) {
	const authority = await Authority.load(mkdtempSync(join(directory, 'ca-')));
	const proxy = new ProxyServer(policy, authority);
	const port = await proxy.listen(0, '127.0.0.1');
	context.after(() => proxy.close());
	return { port, ca: authority.pem };
}

export function createGateway(
	hosts: HostRule[],
	options: Omit<BrokerConfig, 'hosts'> = {},
) {
	return new Gateway({ hosts, ...options }, 'CA PEM', () => {
		throw new Error('No logins in this test');
	});
}

export function openTunnel(
	proxyPort: number,
	authority: string,
): Promise<{ status: number; socket: Duplex }> {
	return new Promise((resolve, reject) => {
		http
			.request({
				host: '127.0.0.1',
				port: proxyPort,
				method: 'CONNECT',
				path: authority,
				agent: false,
			})
			.on('connect', ({ statusCode = 0 }, socket) => {
				socket.on('error', () => {});
				resolve({ status: statusCode, socket });
			})
			.on('error', reject)
			.end();
	});
}

export function secure(
	socket: Duplex,
	ca: string,
	protocols = ['http/1.1'],
	servername = 'localhost',
): Promise<TLSSocket> {
	return new Promise((resolve, reject) => {
		const secured = connectTls(
			{ socket, ca, servername, ALPNProtocols: protocols },
			() => resolve(secured),
		);
		secured.on('error', reject);
	});
}

/** Sends a request to the proxy, or over `socket` if given. */
export function send(
	url: string,
	{
		proxyPort,
		socket,
		method = 'GET',
		headers = {},
		body,
	}: {
		proxyPort?: number;
		socket?: Duplex;
		method?: string;
		headers?: Record<string, string> | string[];
		body?: string | Buffer;
	},
): Promise<Answer> {
	const { host, pathname, search } = new URL(url);
	const hostHeaders = Array.isArray(headers) ? headers : { host, ...headers };
	return new Promise((resolve, reject) => {
		const request = http.request({
			method,
			headers: hostHeaders,
			...(socket
				? {
						path: `${pathname}${search}`,
						createConnection: () => socket as TLSSocket,
					}
				: { host: '127.0.0.1', port: proxyPort, path: url, agent: false }),
		});
		request.on('error', reject);
		request.on('response', (response) => {
			buffer(response).then(
				(content) =>
					resolve({
						status: response.statusCode ?? 0,
						headers: response.headers,
						body: content.toString(),
					}),
				reject,
			);
		});
		request.end(body);
	});
}

export function createRequest(
	url: string,
	{
		method = 'GET',
		headers = {},
		body = '',
	}: {
		method?: string;
		headers?: IncomingHttpHeaders;
		body?: string | Buffer;
	} = {},
): ProxyRequest {
	const { protocol, hostname, port, pathname, search } = new URL(url);
	const isSecure = protocol === 'https:';
	return {
		method,
		path: `${pathname}${search}`,
		headers: body
			? { 'content-length': String(Buffer.byteLength(body)), ...headers }
			: headers,
		target: {
			host: hostname,
			port: Number(port || (isSecure ? 443 : 80)),
			secure: isSecure,
		},
		readBody: async () => Buffer.from(body),
	};
}
