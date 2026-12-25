import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { type TestContext, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import type { Policy } from './proxy.ts';
import {
	createGateway,
	echo,
	openTunnel,
	secure,
	send,
	startProxy,
	startUpstream,
	writeSecret,
} from './testing.ts';

const bearer = {
	type: 'bearer' as const,
	tokenFile: writeSecret('token', 'real'),
};
const homeAssistant = {
	type: 'home-assistant' as const,
	tokenFile: writeSecret('ha', 'ha-real'),
};
const interceptAll: Policy = {
	route: () => 'intercept',
	handle: async () => ({ insecureTls: true }),
	onAnswered: () => {},
	onFailed: () => {},
};

async function startSecureEcho(context: TestContext, insecureTls: boolean) {
	const { port } = await startUpstream(context, echo, { secure: true });
	const proxy = await startProxy(
		context,
		createGateway([{ host: 'localhost', auth: bearer, insecureTls }]),
	);
	const { socket } = await openTunnel(proxy.port, `localhost:${port}`);
	return { url: `https://localhost:${port}`, proxy, socket };
}

test('adds credentials inside a TLS tunnel and hides them from the client', async (context) => {
	const { url, proxy, socket } = await startSecureEcho(context, true);

	const answer = await send(`${url}/a?b=c`, {
		socket: await secure(socket, proxy.ca),
		headers: { authorization: 'Bearer placeholder', cookie: 'a=b' },
	});

	const seen = JSON.parse(answer.body);
	assert.equal(seen.path, '/a?b=c');
	assert.equal(seen.headers.authorization, 'Bearer real');
	assert.equal(seen.headers.cookie, undefined);
	assert.equal(answer.headers['set-cookie'], undefined);
	assert.equal(answer.headers['x-csrf-token'], undefined);
});

test('refuses upstreams with an untrusted certificate', async (context) => {
	const { url, proxy, socket } = await startSecureEcho(context, false);
	const answer = await send(url, { socket: await secure(socket, proxy.ca) });
	assert.equal(answer.status, 502);
});

test('offers clients HTTP/1.1 only', async (context) => {
	const { proxy, socket } = await startSecureEcho(context, true);
	const secured = await secure(socket, proxy.ca, ['h2', 'http/1.1']);
	assert.equal(secured.alpnProtocol, 'http/1.1');
	secured.destroy();
});

test('intercepts plain HTTP inside a tunnel', async (context) => {
	const { port } = await startUpstream(context, echo);
	const proxy = await startProxy(
		context,
		createGateway([{ host: 'localhost', auth: bearer }]),
	);
	const { socket } = await openTunnel(proxy.port, `localhost:${port}`);

	const body = 'x'.repeat(1_000_000);
	const answer = await send(`http://localhost:${port}/`, {
		socket,
		method: 'POST',
		headers: { 'content-length': String(body.length) },
		body,
	});

	const seen = JSON.parse(answer.body);
	assert.equal(seen.headers.authorization, 'Bearer real');
	assert.equal(seen.body.length, body.length);
});

test('takes the rule and the destination from the request, not the Host header', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(
		context,
		createGateway([{ host: 'api.github.com', auth: bearer }]),
	);

	const { body } = await send(`http://localhost:${port}/`, {
		proxyPort,
		headers: { host: 'api.github.com' },
	});

	const { headers } = JSON.parse(body);
	assert.equal(headers.authorization, undefined);
	assert.equal(headers.host, `localhost:${port}`);
});

test("doesn't let the Host header send credentials to another website", async (context) => {
	const { proxy, url, socket } = await startSecureEcho(context, true);

	const { body } = await send(url, {
		socket: await secure(socket, proxy.ca),
		headers: { host: 'attacker.example' },
	});

	const { headers } = JSON.parse(body);
	assert.equal(headers.authorization, 'Bearer real');
	assert.equal(headers.host, new URL(url).host);
});

test('refuses unlisted hosts when they are blocked', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(
		context,
		createGateway([{ host: 'listed.example', auth: bearer }], {
			blockUnlisted: true,
		}),
	);

	const tunnel = await openTunnel(proxyPort, `localhost:${port}`);
	assert.equal(tunnel.status, 403);
	const plain = await send(`http://localhost:${port}/`, { proxyPort });
	assert.equal(plain.status, 403);
	const ca = await send('http://ca.broker/ca.pem', { proxyPort });
	assert.deepEqual([ca.status, ca.body], [200, 'CA PEM']);
});

test('refuses unlisted WebSockets when they are blocked', async (context) => {
	const { port: proxyPort } = await startProxy(
		context,
		createGateway([], { blockUnlisted: true }),
	);
	const client = new WebSocket('ws://attacker.example/', {
		agent: proxyAgent(proxyPort),
	});
	const [error] = await once(client, 'error');
	assert.match(error.message, /403/);
});

test('leaves unlisted hosts alone', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(context, createGateway([]));

	const plain = await send(`http://localhost:${port}/`, {
		proxyPort,
		headers: { authorization: 'Bearer mine' },
	});
	assert.equal(JSON.parse(plain.body).headers.authorization, 'Bearer mine');

	const { socket } = await openTunnel(proxyPort, `localhost:${port}`);
	const tunneled = await send(`http://localhost:${port}/`, {
		socket,
		headers: { authorization: 'Bearer mine' },
	});
	assert.equal(JSON.parse(tunneled.body).headers.authorization, 'Bearer mine');
});

test('answers 502 when the target is down, and keeps running', async (context) => {
	const { port, server } = await startUpstream(context, echo);
	server.close();
	await once(server, 'close');
	const proxy = await startProxy(
		context,
		createGateway([{ host: '127.0.0.1', auth: bearer }]),
	);

	const tunnel = await openTunnel(proxy.port, `localhost:${port}`);
	assert.equal(tunnel.status, 502);
	const plain = await send(`http://127.0.0.1:${port}/`, {
		proxyPort: proxy.port,
	});
	assert.equal(plain.status, 502);
	const direct = await fetch(`http://127.0.0.1:${proxy.port}/`);
	assert.equal(direct.status, 400);
});

test('keeps the order and the case of headers', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(context, interceptAll);
	const headers = [
		['Host', `localhost:${port}`],
		['Connection', 'keep-alive'],
		['sec-ch-ua-mobile', '?0'],
		['User-Agent', 'Chrome'],
		['Accept', '*/*'],
	].flat();

	const { body } = await send(`http://localhost:${port}/`, {
		proxyPort,
		headers,
	});

	assert.deepEqual(JSON.parse(body).rawHeaders, headers);
});

test('passes bodies through unchanged, with or without a length', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(context, interceptAll);
	const url = `http://localhost:${port}/`;
	const body = 'x'.repeat(1_000_000);

	for (const method of ['POST', 'DELETE', 'GET']) {
		for (const [name, value] of [
			['content-length', String(body.length)],
			['transfer-encoding', 'chunked'],
		]) {
			const headers = { [name]: value };
			const answer = await send(url, { proxyPort, method, headers, body });
			assert.equal(JSON.parse(answer.body).body.length, body.length, method);
		}
	}
	const empty = await send(url, {
		proxyPort,
		method: 'POST',
		headers: { 'content-length': '0' },
	});
	assert.equal(JSON.parse(empty.body).headers['content-length'], '0');
});

test('sends a replaced body with its own length', async (context) => {
	const { port } = await startUpstream(context, echo);
	const { port: proxyPort } = await startProxy(context, {
		...interceptAll,
		handle: async (request) => ({
			body: `${await request.readBody(100)} für dich`,
		}),
	});

	const { body } = await send(`http://localhost:${port}/`, {
		proxyPort,
		method: 'POST',
		headers: { 'transfer-encoding': 'chunked' },
		body: 'Kaffee',
	});

	const seen = JSON.parse(body);
	assert.equal(seen.body, 'Kaffee für dich');
	assert.equal(seen.headers['content-length'], '16');
	assert.equal(seen.headers['transfer-encoding'], undefined);
});

test('streams events as they arrive', async (context) => {
	const events = Promise.withResolvers<void>();
	const { port } = await startUpstream(context, async (_, response) => {
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		response.write('data: first\n\n');
		await events.promise;
		response.end('data: last\n\n');
	});
	const { port: proxyPort } = await startProxy(context, interceptAll);

	const [response] = await once(
		http.get({ port: proxyPort, path: `http://localhost:${port}/` }),
		'response',
	);
	const [first] = await once(response, 'data');
	assert.equal(first.toString(), 'data: first\n\n');
	events.resolve();
	const [last] = await once(response, 'data');
	assert.equal(last.toString(), 'data: last\n\n');
});

test('ends the upstream request when the client leaves', async (context) => {
	const closed = Promise.withResolvers<void>();
	const { port } = await startUpstream(context, (_, response) => {
		response.writeHead(200).write('partial');
		response.on('close', closed.resolve);
	});
	const { port: proxyPort } = await startProxy(context, interceptAll);

	const request = http.get({
		port: proxyPort,
		path: `http://localhost:${port}/`,
	});
	await once(request, 'response');
	request.destroy();
	await closed.promise;
});

test('passes WebSockets through with their sub-protocol', async (context) => {
	const { port, server } = await startUpstream(context, echo);
	const sockets = new WebSocketServer({ server });
	sockets.on('connection', (socket) =>
		socket.on('message', (data) => socket.send(`echo ${data}`)),
	);
	const { port: proxyPort } = await startProxy(context, interceptAll);

	const client = new WebSocket(`ws://localhost:${port}/`, ['chat'], {
		agent: proxyAgent(proxyPort),
	});
	await once(client, 'open');
	client.send('hello');
	const [message] = await once(client, 'message');

	assert.equal(message.toString(), 'echo hello');
	assert.equal(client.protocol, 'chat');
	client.terminate();
});

test('replaces the token in the Home Assistant WebSocket', async (context) => {
	const { port, server } = await startUpstream(context, echo);
	new WebSocketServer({ server }).on('connection', (socket) => {
		socket.send('{"type":"auth_required"}');
		socket.on('message', (data) => socket.send(data.toString()));
	});
	const { port: proxyPort } = await startProxy(
		context,
		createGateway([{ host: 'localhost', auth: homeAssistant }]),
	);

	const client = new WebSocket(`ws://localhost:${port}/api/websocket`, {
		agent: proxyAgent(proxyPort),
	});
	const messages: string[] = [];
	client.on('message', (data) => messages.push(data.toString()));
	await once(client, 'message');
	client.send('{"type":"auth","access_token":"placeholder"}');
	await once(client, 'message');
	client.send('{"type":"ping","access_token":"mine"}');
	await once(client, 'message');

	assert.deepEqual(messages, [
		'{"type":"auth_required"}',
		'{"type":"auth","access_token":"ha-real"}',
		'{"type":"ping","access_token":"mine"}',
	]);
	client.terminate();
});

/** Sends the full URL to the proxy, like a client with a plain-HTTP proxy does. */
function proxyAgent(proxyPort: number) {
	const agent = new http.Agent();
	const { addRequest } = agent as unknown as {
		addRequest: (request: http.ClientRequest, options: object) => void;
	};
	return Object.assign(agent, {
		addRequest(request: http.ClientRequest, options: { port: number }) {
			request.path = `http://${request.getHeader('host')}${request.path}`;
			addRequest.call(agent, request, {
				...options,
				host: '127.0.0.1',
				port: proxyPort,
			});
		},
	});
}
