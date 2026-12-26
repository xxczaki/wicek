import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mock, type TestContext, test } from 'node:test';
import type { Item, ItemOverview } from '@1password/sdk';
import { FillReports } from './fill-reports.ts';
import type { Inbox } from './login-email.ts';
import { Logins } from './logins.ts';
import { createFillServer, createGateway } from './server.ts';
import type { Vault } from './vault.ts';

const EXTENSION = 'chrome-extension://eajfecbeimkiabplgnijkincnflnapmd';
const USERNAME = 'WICEK_LOGIN_abc123_USERNAME@wicek.invalid';
const PASSWORD = 'WICEK_LOGIN_abc123_PASSWORD';
const PAGE = 'https://www.check24.de/login';

const openNoInbox = () => Promise.reject(new Error('no inbox'));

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
	return { vault, calls, logins: new Logins(vault, openNoInbox) };
}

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
	assert.deepEqual(calls, ['get abc123', 'list']);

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
	const logins = new Logins({ ...vault, list }, openNoInbox);
	await assert.rejects(logins.list(), /down/);
	assert.equal((await logins.list()).length, 1);
	assert.deepEqual(calls, ['list']);
});

test('ignores custom fields that look like built-in ones', async () => {
	const fake = { id: 'password', sectionId: 's', value: 'custom' };
	const { logins } = createVault({ fields: [fake, ...FIELDS] });
	assert.equal(
		await logins.valueFor(PASSWORD, 'https://check24.de/'),
		'p&ss "w"',
	);
});

test('returns the newest email the website sent', async () => {
	const now = Date.now();
	const email = (uid: number, address: string, ageMs: number) => ({
		uid,
		envelope: { from: [{ address }], date: new Date(now - ageMs) },
	});
	const calls: unknown[] = [];
	const inbox = {
		mailboxOpen: async (...args: unknown[]) => calls.push(args),
		search: async () => [1, 2, 3, 4],
		fetchAll: async () => [
			email(1, 'login@mail.check24.de', 60_000),
			email(2, 'login@mail.check24.de', 30_000),
			email(3, 'login@evil.example', 10_000),
			email(4, 'login@check24.de', 20 * 60_000),
		],
		fetchOne: async (uid: string) => {
			calls.push(uid);
			return {
				source: Buffer.from(
					`Subject: Code\r\nContent-Type: text/html\r\n\r\n<style>a{color:#123456}</style><p>Your code: <b>K7F-29Q</b></p><a href="https://check24.de/in">Sign in</a>`,
				),
			};
		},
		logout: async () => calls.push('logout'),
	} as unknown as Inbox;
	const logins = new Logins(createVault().vault, async () => inbox);

	assert.deepEqual(await logins.loginEmail('abc123'), {
		subject: 'Code',
		text: 'Your code: K7F-29Q\n\nSign in [https://check24.de/in]',
		received: new Date(now - 30_000),
	});
	assert.deepEqual(calls, [['INBOX', { readOnly: true }], '2', 'logout']);
});

test('reports mail errors', async () => {
	const { logins } = createVault();
	await assert.rejects(logins.loginEmail('abc123'), {
		status: 502,
		message: 'Reading mail failed: no inbox',
	});
});

async function start(context: TestContext, vault = createVault()) {
	const servers = [
		createGateway(vault.logins),
		createFillServer(vault.logins, new FillReports(), 300),
	];
	const ports = await Promise.all(
		servers.map(async (server) => {
			await new Promise<void>((resolve) =>
				server.listen(0, '127.0.0.1', resolve),
			);
			context.after(() => server.close());
			return (server.address() as AddressInfo).port;
		}),
	);
	const ask = async (path: string, body: object, origin?: string) => {
		const response = await fetch(`http://127.0.0.1:${ports[1]}${path}`, {
			method: 'POST',
			headers: origin ? { origin } : {},
			body: JSON.stringify(body),
		});
		return [response.status, await response.json()];
	};
	return { gatewayPort: ports[0], ask };
}

test('gives values and files to the extension only', async (context) => {
	const { ask } = await start(
		context,
		createVault({ urls: [[PAGE]], files: ['key.pfx'] }),
	);
	const body = { placeholder: PASSWORD, url: PAGE };
	assert.deepEqual(await ask('/fill', body, EXTENSION), [
		200,
		{ value: 'p&ss "w"' },
	]);
	assert.deepEqual(await ask('/file', body, EXTENSION), [
		200,
		{ name: 'key.pfx', data: 'MIJwZng=' },
	]);
	for (const origin of ['https://www.check24.de', 'null', undefined]) {
		for (const path of ['/fill', '/file', '/filled']) {
			assert.equal((await ask(path, body, origin))[0], 403);
		}
	}
	assert.equal((await ask('/wait', body, 'https://check24.de'))[0], 403);
});

test('never gives values to Wicek', async (context) => {
	const { gatewayPort } = await start(context);
	const { getThroughProxy } = await import('../claude/mail.ts');
	const get = async (url: string) => {
		const { status, body } = await getThroughProxy(
			new URL(url),
			new URL(`http://127.0.0.1:${gatewayPort}`),
		);
		return { status, body: body.toString() };
	};
	const list = await get('http://logins.broker/list');
	assert.equal(list.status, 200);
	assert.deepEqual(JSON.parse(list.body).logins[0].placeholders, {
		username: USERNAME,
		password: PASSWORD,
	});
	assert.doesNotMatch(list.body, /me@example|p&ss/);
	assert.equal((await get('http://logins.broker/fill')).status, 404);
	assert.equal((await get('http://10.0.0.1/list')).status, 403);
});

test('waits until every placeholder is filled', async (context) => {
	const { ask } = await start(context);
	const since = Date.now();
	const wait = (placeholders: string[]) =>
		ask('/wait', { placeholders, since });
	const report = (placeholder: string, error?: string) =>
		ask('/filled', { placeholder, error, url: PAGE }, EXTENSION);

	const both = wait([USERNAME, PASSWORD]);
	await report(USERNAME);
	await report(PASSWORD);
	assert.deepEqual(await both, [200, {}]);

	assert.deepEqual(await wait([PASSWORD, PASSWORD]), [
		200,
		{ error: "The page's field never received the placeholder" },
	]);

	const failed = wait([USERNAME, USERNAME]);
	await report(USERNAME, 'The page removed the filled value');
	assert.deepEqual(await failed, [
		200,
		{ error: 'The page removed the filled value' },
	]);
});

test('ignores fills from before the typing', async () => {
	const reports = new FillReports();
	reports.add(PASSWORD);
	assert.match(
		(await reports.wait([PASSWORD], Date.now() + 1, 20)) ?? '',
		/never received/,
	);
});
