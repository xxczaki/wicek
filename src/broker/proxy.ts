import http, {
	type ClientRequest,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { type Duplex, pipeline } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import type { Authority } from './authority.ts';

const CONNECT_ESTABLISHED = 'HTTP/1.1 200 Connection established\r\n\r\n';
const TLS_HANDSHAKE_BYTE = 0x16;
const MAX_HEADER_BYTES = 128 * 1024;
const CLIENT_KEEP_ALIVE_MS = 75_000;
// Shorter than most servers keep idle connections, so requests rarely land on a closing one
const UPSTREAM_IDLE_MS = 4000;
const TCP_KEEP_ALIVE_MS = 60_000;
const CONNECTION_HEADERS = [
	'keep-alive',
	'proxy-authorization',
	'proxy-connection',
	'expect',
];

export interface Target {
	host: string;
	port: number;
	secure: boolean;
}

export interface ProxyRequest {
	method: string;
	/** Path and query, exactly as they will be sent on. */
	path: string;
	headers: IncomingHttpHeaders;
	target: Target;
	readBody(maxBytes: number): Promise<Buffer>;
}

/** Answer the client without contacting the target. */
export interface Reply {
	status: number;
	headers?: Record<string, string>;
	body: string | Uint8Array;
}

/** Send the request to the target, with these changes. */
export interface Forward {
	removedRequestHeaders?: string[];
	addedHeaders?: Record<string, string>;
	/** Replaces the client's body. Required if the body was read. */
	body?: string | Uint8Array;
	insecureTls?: boolean;
	/** Called after a 401. The request is sent once more with the returned headers. */
	renewHeaders?: () => Promise<Record<string, string>>;
	onResponseHeaders?: (headers: IncomingHttpHeaders) => void;
	removedResponseHeaders?: string[];
	/** Rewrites every text message the client sends over a WebSocket. */
	rewriteMessage?: (text: string) => string;
}

export interface Policy {
	route(host: string): 'intercept' | 'tunnel' | 'refuse';
	handle(request: ProxyRequest): Promise<Reply | Forward>;
	onAnswered(request: ProxyRequest, status: number): void;
	onFailed(request: ProxyRequest, error: unknown): void;
}

export class ReplyError extends Error {
	status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export function jsonReply(status: number, body: unknown): Reply {
	return {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' },
		body: JSON.stringify(body),
	};
}

/**
 * An HTTP proxy that opens up the connections its policy wants to see. Clients and servers
 * both get HTTP/1.1 only.
 */
export class ProxyServer {
	#policy: Policy;
	#authority: Authority;
	#server: http.Server;
	#webSockets = new WebSocketServer({ noServer: true });
	#tunnels = new WeakMap<Duplex, Target>();
	#agents = {
		plain: new http.Agent({ keepAlive: true, timeout: UPSTREAM_IDLE_MS }),
		secure: new https.Agent({ keepAlive: true, timeout: UPSTREAM_IDLE_MS }),
		insecure: new https.Agent({
			keepAlive: true,
			timeout: UPSTREAM_IDLE_MS,
			rejectUnauthorized: false,
		}),
	};

	constructor(policy: Policy, authority: Authority) {
		this.#policy = policy;
		this.#authority = authority;
		this.#server = http.createServer({
			maxHeaderSize: MAX_HEADER_BYTES,
			keepAliveTimeout: CLIENT_KEEP_ALIVE_MS,
			requestTimeout: 0,
			shouldUpgradeCallback: isWebSocket,
		});
		this.#server.on('connect', (request, socket, head) => {
			socket.on('error', () => socket.destroy());
			this.#connect(request, socket, head).catch(() => socket.destroy());
		});
		this.#server.on('request', (request, response) =>
			this.#request(request, response),
		);
		this.#server.on('upgrade', (request, socket, head) => {
			socket.on('error', () => socket.destroy());
			this.#upgrade(request, socket, head);
		});
	}

	listen(port: number, host: string): Promise<number> {
		return new Promise((resolve, reject) => {
			this.#server.once('error', reject);
			this.#server.listen(port, host, () =>
				resolve((this.#server.address() as net.AddressInfo).port),
			);
		});
	}

	close() {
		this.#server.close();
		this.#server.closeAllConnections();
		for (const agent of Object.values(this.#agents)) agent.destroy();
	}

	async #connect(request: IncomingMessage, socket: Duplex, head: Buffer) {
		const target = parseConnectTarget(request.url ?? '');
		if (!target) return void endWith(socket, 400);

		const route = this.#policy.route(target.host);
		if (route === 'refuse') return void endWith(socket, 403);
		if (route === 'tunnel') return void tunnel(target, socket, head);

		const secureContext = await this.#authority.contextFor(target.host);
		socket.write(CONNECT_ESTABLISHED);
		const firstBytes = head.length > 0 ? head : await readFirstBytes(socket);
		if (!firstBytes) return;
		socket.unshift(firstBytes);

		// Some clients also tunnel plain HTTP
		if (firstBytes[0] !== TLS_HANDSHAKE_BYTE) {
			this.#tunnels.set(socket, { ...target, secure: false });
			this.#server.emit('connection', socket);
			// The server doesn't start a paused socket, so it would never see the first bytes
			socket.resume();
			return;
		}
		const secured = new TLSSocket(socket as net.Socket, {
			isServer: true,
			secureContext,
			ALPNProtocols: ['http/1.1'],
		});
		secured.on('error', () => secured.destroy());
		this.#tunnels.set(secured, target);
		this.#server.emit('connection', secured);
	}

	async #request(incoming: IncomingMessage, response: ServerResponse) {
		response.sendDate = false;
		const request = this.#parse(incoming);
		if (!request) return writeReply(response, notAProxyRequest());

		try {
			const decision = await this.#decide(request);
			if ('status' in decision) {
				writeReply(response, decision);
				this.#policy.onAnswered(request, decision.status);
				return;
			}
			const answer = await this.#exchange(
				request,
				decision,
				incoming,
				response,
			);
			decision.onResponseHeaders?.(answer.headers);
			response.writeHead(
				answer.statusCode ?? 502,
				answer.statusMessage,
				withoutHeaders(answer.rawHeaders, [
					'connection',
					'keep-alive',
					'transfer-encoding',
					...(decision.removedResponseHeaders ?? []),
				]),
			);
			// Event streams can stay silent for a while, so send the headers now
			response.flushHeaders();
			pipeline(answer, response, () => {});
			this.#policy.onAnswered(request, answer.statusCode ?? 502);
		} catch (error) {
			if (!response.destroyed) this.#policy.onFailed(request, error);
			if (response.headersSent) response.destroy();
			else writeReply(response, brokerFailed());
		}
	}

	async #decide(request: ProxyRequest): Promise<Reply | Forward> {
		const { host } = request.target;
		if (this.#policy.route(host) === 'refuse') {
			return jsonReply(403, {
				error: `${host} is not reachable through this broker`,
			});
		}
		if (this.#policy.route(host) === 'tunnel') return {};
		try {
			return await this.#policy.handle(request);
		} catch (error) {
			if (!(error instanceof ReplyError)) throw error;
			return jsonReply(error.status, { error: error.message });
		}
	}

	async #exchange(
		request: ProxyRequest,
		forward: Forward,
		incoming: IncomingMessage,
		response: ServerResponse,
	): Promise<IncomingMessage> {
		const attempt = async (
			addedHeaders: Record<string, string> | undefined,
		): Promise<IncomingMessage> => {
			const outgoing = this.#open(
				request,
				{ ...forward, addedHeaders },
				incoming.rawHeaders,
			);
			const abort = () => outgoing.destroy();
			response.once('close', abort);
			const answered = waitForResponse(outgoing);
			if (forward.body !== undefined) outgoing.end(forward.body);
			else if (hasBody(request)) pipeline(incoming, outgoing, () => {});
			else outgoing.end();
			try {
				return await answered;
			} catch (error) {
				response.off('close', abort);
				const canRepeat =
					['GET', 'HEAD'].includes(request.method) && !hasBody(request);
				if (outgoing.reusedSocket && canRepeat && !response.destroyed) {
					return attempt(addedHeaders);
				}
				throw error;
			}
		};

		const answer = await attempt(forward.addedHeaders);
		if (answer.statusCode !== 401 || !forward.renewHeaders) return answer;
		answer.resume();
		return attempt(await forward.renewHeaders());
	}

	#upgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer) {
		const request = this.#parse(incoming);
		if (!request) return void endWith(socket, 400);

		const run = async () => {
			const decision = await this.#decide(request);
			if ('status' in decision) {
				endWith(socket, decision.status);
				this.#policy.onAnswered(request, decision.status);
				return;
			}
			if (decision.rewriteMessage) {
				await this.#bridge(request, decision, incoming, socket, head);
				this.#policy.onAnswered(request, 101);
				return;
			}
			const outgoing = this.#open(request, decision, incoming.rawHeaders);
			socket.once('close', () => outgoing.destroy());
			outgoing.end();
			const { answer, upstream } = await waitForUpgrade(outgoing);
			const headers = withoutHeaders(
				answer.rawHeaders,
				decision.removedResponseHeaders ?? [],
			);
			this.#policy.onAnswered(request, answer.statusCode ?? 502);
			if (!upstream) {
				socket.write(
					formatHead(answer, [
						...withoutHeaders(headers, ['connection', 'transfer-encoding']),
						'Connection',
						'close',
					]),
				);
				pipeline(answer, socket, () => {});
				return;
			}
			socket.write(formatHead(answer, headers));
			if (head.length > 0) upstream.write(head);
			splice(socket, upstream);
		};
		run().catch((error) => {
			this.#policy.onFailed(request, error);
			endWith(socket, 502);
		});
	}

	/** Ends the client's WebSocket here and opens a second one to the target. */
	async #bridge(
		request: ProxyRequest,
		forward: Forward,
		incoming: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	) {
		const { host, port, secure } = request.target;
		const upstream = new WebSocket(
			`${secure ? 'wss' : 'ws'}://${formatHost(host)}:${port}${request.path}`,
			{
				headers: forward.addedHeaders,
				rejectUnauthorized: !forward.insecureTls,
			},
		);
		socket.once('close', () => upstream.terminate());
		// Its first message can arrive before the client is connected
		upstream.once('open', () => upstream.pause());
		await new Promise((resolve, reject) => {
			upstream.once('open', resolve);
			upstream.on('error', reject);
		});
		this.#webSockets.handleUpgrade(incoming, socket, head, (client) => {
			client.on('message', (data, isBinary) => {
				const message = isBinary
					? data
					: (forward.rewriteMessage?.(data.toString()) ?? data.toString());
				upstream.send(message as Buffer | string, { binary: isBinary });
			});
			upstream.on('message', (data, isBinary) =>
				client.send(data, { binary: isBinary }),
			);
			client.on('close', () => upstream.close());
			upstream.on('close', () => client.close());
			client.on('error', () => upstream.terminate());
			upstream.on('error', () => client.terminate());
			upstream.resume();
		});
	}

	#open(
		{ method, path, target, headers }: ProxyRequest,
		forward: Forward,
		rawHeaders: string[],
	): ClientRequest {
		const { host, port, secure } = target;
		const isUpgrade = headers.upgrade?.toLowerCase() === 'websocket';
		const removed = [
			...CONNECTION_HEADERS,
			...(isUpgrade || headers.connection?.toLowerCase() === 'keep-alive'
				? []
				: ['connection']),
			...(forward.removedRequestHeaders ?? []),
			...Object.keys(forward.addedHeaders ?? {}),
			...(forward.body === undefined
				? []
				: ['content-length', 'transfer-encoding']),
		];
		// Bot checks look at the order and the case of a browser's headers, so keep both
		const sent = [
			...withHost(withoutHeaders(rawHeaders, removed), target),
			...Object.entries(forward.addedHeaders ?? {}).flat(),
		];
		if (forward.body !== undefined) {
			sent.push('Content-Length', String(Buffer.byteLength(forward.body)));
		} else if (
			['POST', 'PUT', 'PATCH'].includes(method) &&
			headers['content-length'] === undefined &&
			headers['transfer-encoding'] === undefined
		) {
			sent.push('Content-Length', '0');
		}
		const secureAgent = forward.insecureTls
			? this.#agents.insecure
			: this.#agents.secure;
		return (secure ? https : http).request({
			host,
			port,
			method,
			path,
			headers: sent,
			agent: secure ? secureAgent : this.#agents.plain,
			servername: net.isIP(host) ? '' : host,
			maxHeaderSize: MAX_HEADER_BYTES,
		});
	}

	// The target comes from the CONNECT or the request line, never from the Host header.
	// Otherwise a client could get one host's credentials sent to another.
	#parse(incoming: IncomingMessage): ProxyRequest | undefined {
		const { method = 'GET', url = '', headers } = incoming;
		const parsed = parseProxyUrl(url, this.#tunnels.get(incoming.socket));
		return (
			parsed && {
				method,
				headers,
				...parsed,
				readBody: (maxBytes) => readBody(incoming, maxBytes),
			}
		);
	}
}

function parseConnectTarget(authority: string): Target | undefined {
	const url = parseUrl(`https://${authority}`);
	return url && { ...parseHost(url, 443), secure: true };
}

function parseProxyUrl(url: string, tunnelTarget: Target | undefined) {
	if (tunnelTarget) {
		return url.startsWith('/') || url === '*'
			? { target: tunnelTarget, path: url }
			: undefined;
	}
	const parsed = /^https?:\/\//i.test(url) ? parseUrl(url) : undefined;
	if (!parsed) return undefined;
	const secure = parsed.protocol === 'https:';
	return {
		target: { ...parseHost(parsed, secure ? 443 : 80), secure },
		path: `${parsed.pathname}${parsed.search}`,
	};
}

function parseUrl(url: string): URL | undefined {
	return URL.canParse(url) ? new URL(url) : undefined;
}

function parseHost({ hostname, port }: URL, defaultPort: number) {
	return {
		host: hostname.replace(/^\[|\]$/g, ''),
		port: Number(port || defaultPort),
	};
}

function formatHost(host: string): string {
	return net.isIPv6(host) ? `[${host}]` : host;
}

function tunnel({ host, port }: Target, socket: Duplex, head: Buffer) {
	const upstream = net.connect({ host, port, allowHalfOpen: true });
	upstream.once('connect', () => {
		upstream.off('error', refuse);
		socket.write(CONNECT_ESTABLISHED);
		if (head.length > 0) upstream.write(head);
		splice(socket, upstream);
	});
	const refuse = () => endWith(socket, 502);
	upstream.once('error', refuse);
	socket.once('close', () => upstream.destroy());
}

function splice(left: Duplex, right: Duplex) {
	for (const [from, to] of [
		[left, right],
		[right, left],
	]) {
		if (from instanceof net.Socket) from.setKeepAlive(true, TCP_KEEP_ALIVE_MS);
		from.on('error', () => to.destroy());
		from.on('close', () => to.destroy());
		from.pipe(to);
	}
}

function readFirstBytes(socket: Duplex): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		const finish = (chunk?: Buffer) => {
			socket.pause();
			socket.off('data', finish);
			socket.off('close', onClose);
			resolve(chunk);
		};
		const onClose = () => finish();
		socket.once('data', finish);
		socket.once('close', onClose);
	});
}

async function readBody(
	incoming: IncomingMessage,
	maxBytes: number,
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of incoming) {
		size += chunk.length;
		if (size > maxBytes) throw new ReplyError(413, 'The body is too large');
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function hasBody({ headers }: ProxyRequest): boolean {
	return (
		headers['transfer-encoding'] !== undefined ||
		Number(headers['content-length'] ?? 0) > 0
	);
}

function waitForResponse(outgoing: ClientRequest): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		outgoing.once('response', resolve);
		outgoing.on('error', reject);
	});
}

function waitForUpgrade(
	outgoing: ClientRequest,
): Promise<{ answer: IncomingMessage; upstream?: Duplex }> {
	return new Promise((resolve, reject) => {
		outgoing.once('upgrade', (answer, upstream, head) => {
			upstream.unshift(head);
			resolve({ answer, upstream });
		});
		outgoing.once('response', (answer) => resolve({ answer }));
		outgoing.on('error', reject);
	});
}

function isWebSocket({ headers }: IncomingMessage): boolean {
	return headers.upgrade?.toLowerCase() === 'websocket';
}

/** `rawHeaders` alternates names and values. */
function withoutHeaders(rawHeaders: string[], names: string[]): string[] {
	const removed = new Set(names.map((name) => name.toLowerCase()));
	return rawHeaders.filter(
		(_, index) => !removed.has(rawHeaders[index - (index % 2)].toLowerCase()),
	);
}

// Shared servers pick the website by this header, so it must not name another one
function withHost(rawHeaders: string[], { host, port, secure }: Target) {
	const isDefaultPort = port === (secure ? 443 : 80);
	const value = isDefaultPort
		? formatHost(host)
		: `${formatHost(host)}:${port}`;
	const index = rawHeaders.findIndex(
		(name, position) => position % 2 === 0 && name.toLowerCase() === 'host',
	);
	return index < 0
		? ['Host', value, ...rawHeaders]
		: rawHeaders.with(index + 1, value);
}

function formatHead(answer: IncomingMessage, rawHeaders: string[]): string {
	let head = `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n`;
	for (let index = 0; index < rawHeaders.length; index += 2) {
		head += `${rawHeaders[index]}: ${rawHeaders[index + 1]}\r\n`;
	}
	return `${head}\r\n`;
}

function endWith(socket: Duplex, status: number) {
	if (!socket.writable) return void socket.destroy();
	socket.end(
		`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
	);
}

function writeReply(response: ServerResponse, reply: Reply) {
	response
		.writeHead(reply.status, {
			...reply.headers,
			'content-length': Buffer.byteLength(reply.body),
		})
		.end(reply.body);
}

function notAProxyRequest(): Reply {
	return jsonReply(400, { error: 'This is a proxy' });
}

function brokerFailed(): Reply {
	return jsonReply(502, {
		error: 'The broker could not complete this request',
	});
}
