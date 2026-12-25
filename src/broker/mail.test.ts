import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { type TestContext, test } from 'node:test';
import type { ItemOverview } from '@1password/sdk';
import { Logins } from './logins.ts';
import { answerMail, openMailbox } from './mail.ts';
import { ReplyError } from './proxy.ts';
import { createRequest, writeSecret } from './testing.ts';

const READ_ONLY_COMMANDS = [
	'CAPABILITY',
	'NAMESPACE',
	'LOGIN',
	'EXAMINE',
	'LIST',
	'LSUB',
	'UID SEARCH',
	'UID FETCH',
	'LOGOUT',
];
const PDF_PART = `--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="Rechnung =?utf-8?q?f=C3=BCr?= 10.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjc=
--b--
`;

interface Message {
	flags: string;
	raw: string;
}

function createMessage(headers: string[], body: string, flags = ''): Message {
	const raw = [...headers, 'To: antoni@icloud.com', '', body].join('\n');
	return { flags, raw: raw.replaceAll('\n', '\r\n') };
}

const MESSAGES = new Map([
	[
		3,
		createMessage(
			[
				'From: Alice <alice@example.com>',
				'Subject: Lunch?',
				'Date: Mon, 05 Oct 2026 09:30:00 +0200',
			],
			'Noon at Fabrik.',
		),
	],
	[
		7,
		createMessage(
			[
				'From: Bank <noreply@c24.de>',
				'Subject: =?utf-8?q?Kontoauszug_f=C3=BCr_September?=',
				'Date: Mon, 05 Oct 2026 09:30:00 +0200',
				'MIME-Version: 1.0',
				'Content-Type: multipart/mixed; boundary=b',
			],
			`--b\nContent-Type: text/plain\n\nAttached.\n${PDF_PART}`,
			'\\Seen',
		),
	],
	[
		9,
		createMessage(
			[
				'From: Shop <shop@example.com>',
				'Subject: Your order',
				'Date: Mon, 05 Oct 2026 09:30:00 -0530',
				'MIME-Version: 1.0',
				'Content-Type: text/html',
			],
			'<html><head><style>p{}</style></head><body><p>Order&nbsp;#42 f&uuml;r dich</p><p>Track it</p></body></html>',
		),
	],
]);

async function startImapServer(context: TestContext, messages = MESSAGES) {
	const commands: string[] = [];
	const reply = (socket: Socket, tag: string, name: string, rest: string) => {
		const say = (line: string) => socket.write(`${line}\r\n`);
		switch (name) {
			case 'CAPABILITY':
				say('* CAPABILITY IMAP4rev1');
				break;
			case 'LOGIN':
				if (!rest.includes('app-password')) {
					return say(`${tag} NO [AUTHENTICATIONFAILED] Authentication failed`);
				}
				break;
			case 'EXAMINE':
				if (!/^"?INBOX"?$/.test(rest)) {
					return say(`${tag} NO Mailbox does not exist`);
				}
				say(`* ${messages.size} EXISTS`);
				return say(`${tag} OK [READ-ONLY] EXAMINE completed`);
			case 'LSUB':
				break;
			case 'LIST':
				if (rest === '"" ""') {
					say('* LIST (\\Noselect) "/" ""');
					break;
				}
				say('* LIST (\\HasNoChildren) "/" "INBOX"');
				say('* LIST (\\HasNoChildren \\Sent) "/" "Sent Messages"');
				say('* LIST (\\Noselect \\HasChildren) "/" "Archive"');
				break;
			case 'UID SEARCH': {
				const uids = [...messages.keys()].filter(
					(uid) => !rest.includes('alice') || uid === 3,
				);
				say(`* SEARCH ${uids.join(' ')}`);
				break;
			}
			case 'UID FETCH':
				for (const uid of rest.split(' ')[0].split(',').map(Number)) {
					const message = messages.get(uid);
					if (!message) continue;
					const isSummary = rest.includes('HEADER.FIELDS');
					const content = isSummary
						? `${message.raw.split('\r\n\r\n')[0]}\r\n\r\n`
						: message.raw;
					const section = isSummary ? 'BODY[HEADER.FIELDS (FROM)]' : 'BODY[]';
					say(
						`* 1 FETCH (UID ${uid} FLAGS (${message.flags}) ${section} {${Buffer.byteLength(content)}}\r\n${content})`,
					);
				}
				break;
			case 'LOGOUT':
				say('* BYE');
				break;
			default:
				return say(`${tag} BAD Unsupported`);
		}
		return say(`${tag} OK done`);
	};
	const server = createServer((socket) => {
		let unfinished = '';
		socket.on('error', () => {});
		socket.write('* OK fake IMAP ready\r\n');
		createInterface({ input: socket }).on('line', (line) => {
			if (/\{\d+\}$/.test(line)) {
				unfinished += `${line} `;
				socket.write('+ go on\r\n');
				return;
			}
			const [, tag, name, rest = ''] =
				/^(\S+) ((?:UID )?\S+) ?(.*)$/.exec(unfinished + line) ?? [];
			unfinished = '';
			commands.push(`${name.toUpperCase()} ${rest}`.trim());
			reply(socket, tag, name.toUpperCase(), rest);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, resolve));
	context.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	return { port, commands };
}

async function start(context: TestContext, password = 'app-password') {
	const { port, commands } = await startImapServer(context);
	const account = {
		server: 'imap.mail.me.com',
		usernameFile: writeSecret('mail-username', 'antoni@icloud.com'),
		passwordFile: writeSecret(`mail-${password}`, password),
	};
	const call = async (path: string, method = 'GET') => {
		try {
			const { status, headers, body } = await answerMail(
				createRequest(`http://imap.broker${path}`, { method }),
				account,
				(login) =>
					openMailbox(login, { host: '127.0.0.1', port, secure: false }),
			);
			return { status, headers, body: Buffer.from(body).toString() };
		} catch (error) {
			assert.ok(error instanceof ReplyError);
			return { status: error.status, headers: {}, body: error.message };
		} finally {
			assertReadOnly(commands);
		}
	};
	return { call, commands };
}

function assertReadOnly(commands: string[]) {
	for (const command of commands) {
		assert.ok(
			READ_ONLY_COMMANDS.some((name) => command.startsWith(name)),
			command,
		);
		if (command.startsWith('UID FETCH')) assert.match(command, /BODY\.PEEK\[/);
	}
}

test('lists selectable folders with their roles', async (context) => {
	const { call } = await start(context);
	const { status, body } = await call('/folders');
	assert.equal(status, 200);
	assert.deepEqual(JSON.parse(body), {
		folders: [
			{ name: 'INBOX', role: null },
			{ name: 'Sent Messages', role: 'sent' },
		],
	});
});

test('searches newest first with decoded headers', async (context) => {
	const { call } = await start(context);
	const { body } = await call('/search?limit=2');
	const { total, messages } = JSON.parse(body);
	assert.equal(total, 3);
	assert.deepEqual(messages, [
		{
			uid: 9,
			date: '2026-10-05T09:30:00-05:30',
			from: 'Shop <shop@example.com>',
			senderDomain: 'example.com',
			to: 'antoni@icloud.com',
			cc: '',
			subject: 'Your order',
			seen: false,
		},
		{
			uid: 7,
			date: '2026-10-05T09:30:00+02:00',
			from: 'Bank <noreply@c24.de>',
			senderDomain: 'c24.de',
			to: 'antoni@icloud.com',
			cc: '',
			subject: 'Kontoauszug für September',
			seen: true,
		},
	]);
});

test('translates filters into IMAP criteria', async (context) => {
	const { call, commands } = await start(context);
	const { body } = await call(
		'/search?from=alice&since=2026-09-01&unseen=true',
	);
	assert.deepEqual(
		JSON.parse(body).messages.map(({ uid }: { uid: number }) => uid),
		[3],
	);
	const search = commands.find((command) => command.startsWith('UID SEARCH'));
	assert.match(search ?? '', /FROM "?alice"?/);
	assert.match(search ?? '', /SINCE "?0?1-Sep-2026"?/);
	assert.match(search ?? '', /UNSEEN/);
});

test('searches for words outside ASCII', async (context) => {
	const { call, commands } = await start(context);
	const { status } = await call('/search?subject=Bestätigung');
	assert.equal(status, 200);
	const search = commands.find((command) => command.startsWith('UID SEARCH'));
	assert.match(search ?? '', /CHARSET UTF-8 .*SUBJECT .*Bestätigung/);
});

test('reads a message with its attachments', async (context) => {
	const { call } = await start(context);
	const { body } = await call('/message?uid=7');
	const message = JSON.parse(body);
	assert.equal(message.text, 'Attached.');
	assert.equal(message.truncated, false);
	assert.deepEqual(message.attachments, [
		{
			filename: 'Rechnung für 10.pdf',
			contentType: 'application/pdf',
			bytes: 8,
		},
	]);
});

test('converts HTML-only messages to text', async (context) => {
	const { call } = await start(context);
	const { body } = await call('/message?uid=9');
	assert.equal(JSON.parse(body).text, 'Order\xa0#42 für dich\nTrack it');
});

test('downloads an attachment', async (context) => {
	const { call } = await start(context);
	const { status, headers, body } = await call('/attachment?uid=7&index=0');
	assert.equal(status, 200);
	assert.equal(body, '%PDF-1.7');
	assert.equal(headers?.['content-type'], 'application/pdf');
	assert.equal(headers?.['x-filename'], 'Rechnung%20f%C3%BCr%2010.pdf');
});

test('rejects command injection before connecting', async (context) => {
	const { call, commands } = await start(context);
	for (const path of [
		'/search?folder=INBOX%22%0D%0AA1%20STORE%201%20%2BFLAGS%20(%5CDeleted)',
		'/search?subject=x%0D%0AA1%20EXPUNGE',
	]) {
		assert.equal((await call(path)).status, 400);
	}
	assert.deepEqual(commands, []);
	assert.equal((await call('/message?uid=1%20%2BFLAGS')).status, 400);
	assert.equal((await call('/search?from=%22%20DELETED%20%22')).status, 200);
});

test('rejects writes and unknown endpoints', async (context) => {
	const { call, commands } = await start(context);
	assert.equal((await call('/message?uid=7', 'DELETE')).status, 405);
	assert.equal((await call('/expunge')).status, 404);
	assert.deepEqual(commands, []);
});

const errorCases: [string, number][] = [
	['/search?folder=Nope', 404],
	['/message?uid=99', 404],
	['/search?limit=0', 400],
	['/search?limit=101', 400],
	['/search?since=2026-02-30', 400],
	['/search?since=yesterday', 400],
	['/attachment?uid=7&index=1', 404],
	['/attachment?uid=7&index=-1', 400],
	['/attachment?uid=3&index=0', 404],
];
test('reports what is missing or invalid', async (context) => {
	const { call } = await start(context);
	for (const [path, status] of errorCases) {
		assert.equal((await call(path)).status, status, path);
	}
});

test('reports login failures as a bad gateway', async (context) => {
	const { call } = await start(context, 'wrong');
	const { status, body } = await call('/folders');
	assert.equal(status, 502);
	assert.match(body, /Authentication failed/);
});

test('finds login codes in recent mail from the login’s website', async (context) => {
	const minutesAgo = (minutes: number) =>
		`Date: ${new Date(Date.now() - minutes * 60_000).toUTCString()}`;
	const year = new Date().getFullYear();
	const { port } = await startImapServer(
		context,
		new Map([
			[
				1,
				createMessage(
					['From: noreply@check24.de', 'Subject: Code 999999', minutesAgo(40)],
					'',
				),
			],
			[
				2,
				createMessage(
					[
						'From: CHECK24 <noreply@mail.check24.de>',
						'Subject: Code',
						minutesAgo(2),
					],
					`Your code: 482913\n(c) ${year} CHECK24, Tel. 089 1234`,
				),
			],
			[
				3,
				createMessage(
					['From: x@evil.example', 'Subject: Code 111111', minutesAgo(0)],
					'',
				),
			],
		]),
	);
	const auth = {
		type: 'logins' as const,
		vault: 'Wicek Logins',
		tokenFile: '/unused',
		mailServer: 'imap.example.com',
		mailUsernameFile: writeSecret('code-username', 'me'),
		mailPasswordFile: writeSecret('code-password', 'app-password'),
	};
	const logins = (url: string) => {
		const websites = [{ url, label: '', autofillBehavior: 'ExactDomain' }];
		const item = { id: 'abc123', title: '', category: 'Login', websites };
		const vault = {
			list: async () => [item] as unknown as ItemOverview[],
			get: () => Promise.reject(new Error('Not needed')),
			readFile: () => Promise.reject(new Error('Not needed')),
		};
		return new Logins(auth, vault, (account) =>
			openMailbox(account, { host: '127.0.0.1', port, secure: false }),
		);
	};

	const { codes } = await logins('check24.de').emailedCodes('abc123');
	assert.deepEqual(codes, ['482913', '1234']);
	const other = await logins('other.example').emailedCodes('abc123');
	assert.deepEqual(other, { codes: [] });
	await assert.rejects(logins('check24.de').emailedCodes('../vault'), {
		status: 400,
	});
});
