import type { Item } from '@1password/sdk';
import logger from '../utils/logger.ts';
import type { LoginsAuth } from './config.ts';
import type { openMailbox } from './mail.ts';
import { openVault, type Vault } from './one-password.ts';
import {
	jsonReply,
	type ProxyRequest,
	type Reply,
	ReplyError,
	type Target,
} from './proxy.ts';
import {
	canFill,
	domainsOf,
	isLoginPage,
	parseWebsite,
	portOf,
	type SavedWebsite,
	siteOf,
	sitesOf,
} from './websites.ts';

const PLACEHOLDER =
	/WICEK_LOGIN_([a-z0-9]+)_(USERNAME|PASSWORD)(?:(?:@|%40)wicek\.invalid)?/gi;
const FULL_PLACEHOLDER =
	/^WICEK_LOGIN_([a-z0-9]+)_(USERNAME@wicek\.invalid|PASSWORD)$/i;
const ITEM_ID = /^[a-z0-9]+$/;
const CODE = /(?<!\d)\d{4,8}(?!\d)/g;
const MAX_CODES = 5;
const CODE_MAX_AGE_MS = 10 * 60_000;
const CODE_SEARCH_LIMIT = 10;
const INVENTORY_TTL_MS = 10 * 60_000;
const ITEM_TTL_MS = 30_000;

type Purpose = 'username' | 'password';

interface Login {
	id: string;
	title: string;
	websites: SavedWebsite[];
}

export class Logins {
	#auth: LoginsAuth;
	#vault: Vault;
	#connectMailbox: typeof openMailbox | undefined;
	#inventory = new ExpiringSlot<Login[]>(INVENTORY_TTL_MS);
	#item = new ExpiringSlot<Item>(ITEM_TTL_MS);

	constructor(
		auth: LoginsAuth,
		vault: Vault = openVault(auth),
		connectMailbox?: typeof openMailbox,
	) {
		this.#auth = auth;
		this.#vault = vault;
		this.#connectMailbox = connectMailbox;
	}

	/** Never includes values, so agents may see it. */
	async list() {
		const logins = await this.#loadInventory();
		return logins.map(({ id, title, websites }) => ({
			item: id,
			title,
			domains: domainsOf(websites),
			sites: sitesOf(websites),
			placeholders: {
				username: `WICEK_LOGIN_${id}_USERNAME@wicek.invalid`,
				password: `WICEK_LOGIN_${id}_PASSWORD`,
			},
		}));
	}

	/** The value the extension puts in the page in place of a placeholder. */
	async valueFor(placeholder: string, pageUrl: string): Promise<string> {
		const match = FULL_PLACEHOLDER.exec(placeholder.trim());
		if (!match) throw new ReplyError(400, 'Not a login placeholder');
		const page = parsePage(pageUrl, 'Logins are only filled on HTTPS pages');

		const id = match[1].toLowerCase();
		const purpose = match[2].split('@')[0].toLowerCase() as Purpose;
		const websites = await this.#websitesOf(id);
		if (!canFill(websites, page.hostname, portOf(page))) {
			logger.warn(`login ${id} not filled in page on ${page.hostname}`);
			throw new ReplyError(403, "1Password doesn't fill this login here");
		}
		const value = fieldValue(await this.#loadItem(id), purpose);
		if (value === undefined) {
			throw new ReplyError(404, `The login has no ${purpose}`);
		}
		logger.info(`login ${id} ${purpose} filled in page on ${page.hostname}`);
		return value;
	}

	/** Fills the placeholders in a form on its way out. Others stay as they are. */
	async fillForm(
		body: Buffer,
		contentType: string,
		{ host, port }: Target,
	): Promise<Buffer> {
		// Latin-1 maps every byte to one character, so other bytes survive unchanged
		const text = body.toString('latin1');
		const values = new Map<string, string>();
		const ids = [...text.matchAll(PLACEHOLDER)].map(([, id]) =>
			id.toLowerCase(),
		);
		for (const id of new Set(ids)) {
			if (!canFill(await this.#websitesOf(id), host, port)) {
				logger.warn(`login ${id} not filled for ${host}`);
				continue;
			}
			const item = await this.#loadItem(id);
			for (const purpose of ['username', 'password'] as const) {
				const value = fieldValue(item, purpose);
				if (value === undefined) continue;
				const encoded = Buffer.from(encodeFor(contentType, value));
				values.set(`${id}/${purpose}`, encoded.toString('latin1'));
			}
			logger.info(`login ${id} filled for ${host}`);
		}
		const filled = text.replace(
			PLACEHOLDER,
			(match, id: string, purpose: string) =>
				values.get(`${id}/${purpose}`.toLowerCase()) ?? match,
		);
		return Buffer.from(filled, 'latin1');
	}

	/** The key file for certificate logins. Only for pages at or below a saved login page. */
	async fileFor(pageUrl: string): Promise<{ name: string; data: string }> {
		const page = parsePage(
			pageUrl,
			'Login files are only attached on HTTPS pages',
		);
		for (const { id, websites } of await this.#loadInventory()) {
			if (!websites.some((website) => isLoginPage(website, page))) continue;
			const item = await this.#vault.get(id);
			if (item.files.length !== 1) continue;
			const data = await this.#vault.readFile(item);
			logger.info(`login ${id} file attached in page on ${page.hostname}`);
			return {
				name: item.files[0].attributes.name,
				data: Buffer.from(data).toString('base64'),
			};
		}
		throw new ReplyError(404, 'No login file for this page');
	}

	/** The current code from the login's authenticator. Never cached, since it changes. */
	async oneTimeCode(id: string): Promise<{ code: string }> {
		assertItemId(id);
		const { fields } = await this.#vault.get(id);
		const code = fields
			.map(({ details }) =>
				details?.type === 'Otp' ? details.content.code : undefined,
			)
			.find(Boolean);
		if (!code) {
			throw new ReplyError(
				404,
				'The login has no authenticator app in 1Password',
			);
		}
		logger.info(`login ${id} one-time code handed out`);
		return { code };
	}

	/** Codes from the newest email one of the login's websites sent. */
	async emailedCodes(
		id: string,
	): Promise<{ codes: string[]; received?: string }> {
		assertItemId(id);
		const oldest = Date.now() - CODE_MAX_AGE_MS;
		const websites = (await this.#websitesOf(id)).filter(
			({ behavior }) => behavior !== 'Never',
		);
		const sites = new Set(websites.map(({ url }) => siteOf(url.hostname)));

		const mail = await import('./mail.ts');
		const connect = this.#connectMailbox ?? mail.openMailbox;
		await using mailbox = await connect({
			server: this.#auth.mailServer,
			usernameFile: this.#auth.mailUsernameFile,
			passwordFile: this.#auth.mailPasswordFile,
		});
		const { messages } = await mail.searchMessages(mailbox, {
			since: new Date(oldest).toISOString().slice(0, 10),
			limit: String(CODE_SEARCH_LIMIT),
		});
		const newest = messages.find(
			({ senderDomain, date }) =>
				sites.has(siteOf(senderDomain)) && Date.parse(date ?? '') >= oldest,
		);
		if (!newest) return { codes: [] };

		const { text } = await mail.readMessage(mailbox, {
			uid: String(newest.uid),
		});
		const year = String(new Date().getFullYear());
		const codes = `${newest.subject}\n${text}`.match(CODE) ?? [];
		return {
			codes: [...new Set(codes)]
				.filter((code) => code !== year)
				.slice(0, MAX_CODES),
			received: newest.date ?? undefined,
		};
	}

	async #websitesOf(id: string): Promise<SavedWebsite[]> {
		const logins = await this.#loadInventory();
		return logins.find((login) => login.id === id)?.websites ?? [];
	}

	#loadInventory(): Promise<Login[]> {
		return this.#inventory.load('all', async () =>
			(await this.#vault.list())
				.filter(({ category }) => category === 'Login')
				.map(({ id, title, websites }) => ({
					id,
					title,
					websites: websites
						.map(parseWebsite)
						.filter((website) => website !== undefined),
				})),
		);
	}

	#loadItem(id: string): Promise<Item> {
		return this.#item.load(id, () => this.#vault.get(id));
	}
}

/** Answers the read-only endpoints Wicek's login tools use. */
export async function answerLogins(
	{ method, path }: ProxyRequest,
	logins: Logins,
): Promise<Reply> {
	if (method !== 'GET') {
		return jsonReply(405, { error: 'The login gateway is read-only' });
	}
	const { pathname, searchParams } = new URL(path, 'http://logins.broker');
	const item = searchParams.get('item') ?? '';
	switch (pathname) {
		case '/list':
			return jsonReply(200, { logins: await logins.list() });
		case '/code':
			return jsonReply(200, await logins.emailedCodes(item));
		case '/otp':
			return jsonReply(200, await logins.oneTimeCode(item));
		default:
			return jsonReply(404, { error: `Unknown endpoint ${pathname}` });
	}
}

/** Keeps the last loaded value and drops it from memory when its time is up. */
class ExpiringSlot<Value> {
	#ttlMs: number;
	#entry: { key: string; value: Promise<Value> } | undefined;

	constructor(ttlMs: number) {
		this.#ttlMs = ttlMs;
	}

	load(key: string, load: () => Promise<Value>): Promise<Value> {
		if (this.#entry?.key === key) return this.#entry.value;
		const entry = { key, value: load() };
		const drop = () => {
			if (this.#entry === entry) this.#entry = undefined;
		};
		this.#entry = entry;
		entry.value.then(() => setTimeout(drop, this.#ttlMs).unref(), drop);
		return entry.value;
	}
}

function fieldValue({ fields }: Item, purpose: Purpose): string | undefined {
	// Built-in fields have fixed IDs and, unlike custom ones, no section
	const field = fields.find(
		({ id, sectionId }) => id === purpose && !sectionId,
	);
	return field?.value || undefined;
}

function parsePage(url: string, message: string): URL {
	const page = URL.canParse(url) ? new URL(url) : undefined;
	if (page?.protocol !== 'https:') throw new ReplyError(403, message);
	return page;
}

function assertItemId(id: string) {
	if (!ITEM_ID.test(id)) {
		throw new ReplyError(400, 'item must be an id from /list');
	}
}

function encodeFor(contentType: string, value: string): string {
	if (contentType.startsWith('application/x-www-form-urlencoded')) {
		return new URLSearchParams([['', value]]).toString().slice(1);
	}
	return contentType.includes('json')
		? JSON.stringify(value).slice(1, -1)
		: value;
}
