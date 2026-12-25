import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { Item, ItemOverview } from '@1password/sdk';
import logger from '../utils/logger.ts';
import { BrowserTraffic } from './browser-traffic.ts';
import type { LoginsAuth } from './config.ts';
import { answerLogins, Logins } from './logins.ts';
import { openVault, type Vault } from './one-password.ts';
import type { Forward, Reply } from './proxy.ts';
import { createRequest, writeSecret } from './testing.ts';

const AUTH: LoginsAuth = {
	type: 'logins',
	vault: 'Wicek Logins',
	tokenFile: writeSecret('logins-token', 'not-a-token'),
	mailServer: 'imap.example.com',
	mailUsernameFile: '/unused',
	mailPasswordFile: '/unused',
};
const EXTENSION = 'chrome-extension://eajfecbeimkiabplgnijkincnflnapmd';
const USERNAME = 'WICEK_LOGIN_abc123_USERNAME@wicek.invalid';
const PASSWORD = 'WICEK_LOGIN_abc123_PASSWORD';

type SavedUrl = [url: string, behavior?: string];

const FIELDS = [
	{ id: 'username', fieldType: 'Text', value: 'me@example.com' },
	{ id: 'password', fieldType: 'Concealed', value: 'p&ss "w"' },
	{
		id: 'TOTP_1',
		sectionId: 'add more',
		fieldType: 'Totp',
		value: 'otpauth://totp/Check24?secret=JBSWY3DPEHPK3PXP',
		details: { type: 'Otp', content: { code: '042137' } },
	},
];

function createVault({
	id = 'abc123',
	title = 'Check24',
	urls = [['https://www.check24.de/login'], ['check24.com']],
	fields = FIELDS,
	files = [],
}: {
	id?: string;
	title?: string;
	urls?: SavedUrl[];
	fields?: object[];
	files?: string[];
} = {}) {
	const websites = urls.map(([url, behavior = 'AnywhereOnWebsite']) => ({
		url,
		label: 'website',
		autofillBehavior: behavior,
	}));
	const item = {
		id,
		title,
		category: 'Login',
		websites,
		fields,
		files: files.map((name) => ({ attributes: { name, id: name, size: 5 } })),
	};
	const calls: string[] = [];
	const vault: Vault = {
		list: async () => {
			calls.push('list');
			const card = { ...item, id: 'card', category: 'CreditCard' };
			return [item, card] as unknown as ItemOverview[];
		},
		get: async (itemId) => {
			calls.push(`get ${itemId}`);
			return item as unknown as Item;
		},
		readFile: async () => Buffer.from('\x30\x82pfx', 'latin1'),
	};
	return { vault, calls, logins: new Logins(AUTH, vault) };
}

test('fills forms on the login’s websites', async () => {
	const { logins } = createVault();
	const target = { host: 'accounts.check24.com', port: 443, secure: true };

	const form = await logins.fillForm(
		Buffer.from(
			'u=WICEK_LOGIN_abc123_USERNAME%40wicek.invalid&p=WICEK_LOGIN_abc123_PASSWORD',
		),
		'application/x-www-form-urlencoded',
		target,
	);
	assert.equal(form.toString(), 'u=me%40example.com&p=p%26ss+%22w%22');

	const json = await logins.fillForm(
		Buffer.from(
			JSON.stringify({
				u: USERNAME.toLowerCase(),
				p: PASSWORD,
				name: 'Kępiński',
			}),
		),
		'application/json',
		target,
	);
	assert.deepEqual(JSON.parse(json.toString()), {
		u: 'me@example.com',
		p: 'p&ss "w"',
		name: 'Kępiński',
	});
});

test('keeps placeholders for other websites, without reading the login', async () => {
	const { logins, calls } = createVault();
	const body = Buffer.from(`p=${PASSWORD}`);
	const filled = await logins.fillForm(body, 'text/plain', {
		host: 'check24.de.evil.example',
		port: 443,
		secure: true,
	});
	assert.deepEqual(filled, body);
	assert.deepEqual(calls, ['list']);
});

const behaviorCases: [SavedUrl[], string, boolean][] = [
	[[['https://app.canny.io']], 'canny.io', true],
	[[['https://app.canny.io']], 'auth.canny.io', true],
	[[['canny.io']], 'APP.canny.io', true],
	[[['shop.example.co.uk']], 'example.co.uk', true],
	[[['example.co.uk']], 'other.co.uk', false],
	[[['canny.io']], 'canny.io.evil.example', false],
	[[['canny.io']], 'evilcanny.io', false],
	[[['me.github.io']], 'other.github.io', false],
	[[['github.io']], 'other.github.io', false],
	[[['10.10.10.10']], '10.10.10.10', true],
	[[['10.10.10.10']], '9.9.10.10', false],
	[[['https://app.canny.io/login', 'ExactDomain']], 'app.canny.io', true],
	[[['app.canny.io', 'ExactDomain']], 'canny.io', false],
	[[['canny.io', 'ExactDomain']], 'app.canny.io', false],
	[[['canny.io', 'ExactDomain']], 'canny.io:8443', false],
	[[['canny.io:8443', 'ExactDomain']], 'canny.io:8443', true],
	[[['canny.io', 'Never']], 'canny.io', false],
	[[['canny.io'], ['admin.canny.io', 'Never']], 'admin.canny.io', false],
	[[['canny.io'], ['admin.canny.io', 'Never']], 'app.canny.io', true],
	[[['canny.io', 'SomethingNew']], 'canny.io', false],
	[[['https://canny.io:bad']], 'canny.io', false],
	[[], 'canny.io', false],
];
for (const [urls, page, isAllowed] of behaviorCases) {
	const saved = urls.map((url) => url.join(' ')).join(', ') || 'nothing';
	test(`${isAllowed ? 'fills' : "doesn't fill"} ${page} with ${saved} saved`, async () => {
		const { logins } = createVault({ urls });
		const value = logins.valueFor(USERNAME, `https://${page}/`);
		if (isAllowed) assert.equal(await value, 'me@example.com');
		else await assert.rejects(value, { status: 403 });
	});
}

test('lists logins without values', async () => {
	const { logins } = createVault();
	const answer = await answerLogins(
		createRequest('http://logins.broker/list'),
		logins,
	);
	assert.deepEqual(JSON.parse(String(answer.body)), {
		logins: [
			{
				item: 'abc123',
				title: 'Check24',
				domains: ['check24.com', 'check24.de'],
				sites: ['check24.com', 'check24.de'],
				placeholders: { username: USERNAME, password: PASSWORD },
			},
		],
	});
});

test('lists where a login can be used', async () => {
	const { logins } = createVault({
		urls: [
			['https://app.canny.io/login'],
			['https://my.example.com', 'ExactDomain'],
			['https://old.example.org', 'Never'],
		],
	});
	const [login] = await logins.list();
	assert.deepEqual(login.domains, ['app.canny.io', 'my.example.com']);
	assert.deepEqual(login.sites, ['canny.io', 'my.example.com']);
});

test('returns the current authenticator code', async () => {
	const { logins } = createVault();
	assert.deepEqual(await logins.oneTimeCode('abc123'), { code: '042137' });
	await assert.rejects(logins.oneTimeCode('../list'), { status: 400 });
	const without = createVault({ fields: FIELDS.slice(0, 2) });
	await assert.rejects(without.logins.oneTimeCode('abc123'), { status: 404 });
});

test('refuses writes and unknown endpoints', async () => {
	const { logins } = createVault();
	const status = async (path: string, method = 'GET') =>
		(
			await answerLogins(
				createRequest(`http://logins.broker${path}`, { method }),
				logins,
			)
		).status;
	assert.equal(await status('/list', 'POST'), 405);
	assert.equal(await status('/quota'), 404);
});

test('attaches the login file at or below its login page only', async () => {
	const { logins } = createVault({
		id: 'elster1',
		urls: [['https://www.elster.de/eportal/login/softpse']],
		files: ['elster.pfx'],
	});
	for (const path of ['login/softpse', 'login/softpse/step?x=1']) {
		assert.deepEqual(
			await logins.fileFor(`https://www.elster.de/eportal/${path}`),
			{
				name: 'elster.pfx',
				data: 'MIJwZng=',
			},
		);
	}
	for (const url of [
		'https://www.elster.de/eportal/belegnachreichung',
		'https://www.elster.de/eportal/login/softpsex',
		'https://evil.example/eportal/login/softpse',
		'http://www.elster.de/eportal/login/softpse',
	]) {
		await assert.rejects(logins.fileFor(url), url);
	}
});

test('never attaches files by domain alone', async () => {
	const { logins } = createVault({
		urls: [['https://www.elster.de']],
		files: ['elster.pfx'],
	});
	await assert.rejects(
		logins.fileFor('https://www.elster.de/eportal/login/softpse'),
		{ status: 404 },
	);
});

test('reads 1Password as little as possible', async (context) => {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	const { logins, calls } = createVault();
	const page = 'https://check24.de/';

	await Promise.all([logins.valueFor(USERNAME, page), logins.list()]);
	await logins.valueFor(PASSWORD, page);
	await assert.rejects(logins.valueFor(PASSWORD, 'https://evil.example/'));
	assert.deepEqual(calls, ['list', 'get abc123']);

	await logins.oneTimeCode('abc123');
	assert.equal(calls.length, 3);

	context.mock.timers.tick(31_000);
	await logins.valueFor(PASSWORD, page);
	assert.deepEqual(calls.slice(3), ['get abc123']);

	context.mock.timers.tick(600_000);
	await logins.list();
	assert.deepEqual(calls.slice(4), ['list']);
});

test('tries again after a failed read', async () => {
	const { vault, calls } = createVault();
	const list = mock.fn(vault.list);
	list.mock.mockImplementationOnce(() => Promise.reject(new Error('down')));
	const logins = new Logins(AUTH, { ...vault, list });
	await assert.rejects(logins.list(), /down/);
	assert.equal((await logins.list()).length, 1);
	assert.deepEqual(calls, ['list']);
});

test('reports 1Password errors as a bad gateway', async () => {
	await assert.rejects(openVault(AUTH).list(), {
		status: 502,
		message: /^1Password: /,
	});
});

async function askToFill(
	body: object,
	{
		origin = EXTENSION as string | undefined,
		method = 'POST',
		path = '/fill',
		vault = createVault(),
	} = {},
): Promise<[number, unknown]> {
	const traffic = new BrowserTraffic(async () => vault.logins);
	const request = createRequest(`http://logins.broker${path}`, {
		method,
		headers: { origin },
		body: JSON.stringify(body),
	});
	try {
		const { status, body: answer } = (await traffic.handle(request)) as Reply;
		return [status, JSON.parse(String(answer))];
	} catch (error) {
		const { status, message } = error as Error & { status: number };
		return [status, message];
	}
}

test('hands values to the extension', async () => {
	const url = 'https://www.check24.de/login';
	assert.deepEqual(await askToFill({ placeholder: PASSWORD, url }), [
		200,
		{ value: 'p&ss "w"' },
	]);
	const file = createVault({ urls: [[url]], files: ['key.pfx'] });
	assert.deepEqual(await askToFill({ url }, { path: '/file', vault: file }), [
		200,
		{ name: 'key.pfx', data: 'MIJwZng=' },
	]);
});

test('refuses everyone but the extension', async () => {
	const body = { placeholder: PASSWORD, url: 'https://check24.de/' };
	for (const origin of ['https://www.check24.de', 'null', undefined]) {
		const headers = { origin };
		for (const path of ['/fill', '/file']) {
			const traffic = new BrowserTraffic(async () => createVault().logins);
			const answer = (await traffic.handle(
				createRequest(`http://logins.broker${path}`, {
					method: 'POST',
					headers,
					body: JSON.stringify(body),
				}),
			)) as Reply;
			assert.equal(answer.status, 403);
		}
	}
});

test('refuses unsafe pages and incomplete placeholders', async () => {
	const url = 'https://check24.de/';
	const status = async (body: object, options = {}) =>
		(await askToFill(body, options))[0];
	for (const page of [
		'http://check24.de/',
		'chrome://x',
		'https://evil.example',
	]) {
		assert.equal(await status({ placeholder: PASSWORD, url: page }), 403);
	}
	for (const placeholder of [
		'WICEK_LOGIN_abc123_USERNAME',
		'WICEK_LOGIN_abc123_OTP',
		'',
	]) {
		assert.equal(await status({ placeholder, url }), 400);
	}
	assert.equal(await status({}, { method: 'GET' }), 404);
	const vault = createVault({ fields: FIELDS.slice(0, 1) });
	assert.deepEqual(await askToFill({ placeholder: PASSWORD, url }, { vault }), [
		404,
		'The login has no password',
	]);
});

test('ignores custom fields that look like built-in ones', async () => {
	const fake = { id: 'password', sectionId: 's', value: 'custom' };
	const { logins } = createVault({ fields: [fake, ...FIELDS] });
	assert.equal(
		await logins.valueFor(PASSWORD, 'https://check24.de/'),
		'p&ss "w"',
	);
});

test('holds only small forms in memory', async () => {
	const { logins } = createVault();
	const traffic = new BrowserTraffic(async () => logins);
	const url = 'https://check24.de/session';
	const submit = async (headers: Record<string, string> = {}) =>
		(await traffic.handle(
			createRequest(url, { method: 'POST', headers, body: `p=${PASSWORD}` }),
		)) as Forward;

	assert.equal(String((await submit()).body), 'p=p&ss "w"');
	const large = await submit({ 'content-length': String(6 * 1024 * 1024) });
	assert.equal(large.body, undefined);
	const encoded = await submit({ 'content-encoding': 'gzip' });
	assert.equal(encoded.body, undefined);
});

test('logs only the host and the status of browser requests', (context) => {
	const info = context.mock.method(logger, 'info', () => {});
	const warn = context.mock.method(logger, 'warn', () => {});
	const traffic = new BrowserTraffic(async () => createVault().logins);
	const request = createRequest('https://shop.example/private?token=secret');
	traffic.onAnswered(request, 200);
	traffic.onAnswered(request, 403);
	traffic.onFailed(request);
	assert.deepEqual(
		[...info.mock.calls, ...warn.mock.calls].map((call) => call.arguments),
		[
			['browser shop.example HTTP 403'],
			['browser shop.example transport error'],
		],
	);
});
