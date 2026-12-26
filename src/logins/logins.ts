import type { Item } from '@1password/sdk';
import logger from '../utils/logger.ts';
import { HttpError } from './http-error.ts';
import { findLoginEmail, type Inbox } from './login-email.ts';
import type { Vault } from './vault.ts';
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
	/^WICEK_LOGIN_([a-z0-9]+)_(USERNAME@wicek\.invalid|PASSWORD)$/i;
const ITEM_ID = /^[a-z0-9]+$/;
const INVENTORY_TTL_MS = 10 * 60_000; // 10 minutes
const ITEM_TTL_MS = 30_000; // 30 seconds

interface Login {
	id: string;
	title: string;
	websites: SavedWebsite[];
}

/** The logins in the shared 1Password vault. The account allows 1,000 reads a day, so reads are cached. */
export class Logins {
	#vault: Vault;
	#openInbox: () => Promise<Inbox>;
	#inventory = new ExpiringSlot<Login[]>(INVENTORY_TTL_MS);
	#item = new ExpiringSlot<Item>(ITEM_TTL_MS);

	constructor(vault: Vault, openInbox: () => Promise<Inbox>) {
		this.#vault = vault;
		this.#openInbox = openInbox;
	}

	/** Never includes usernames or passwords, so agents may see it. */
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

	/** The real value for a placeholder, if 1Password would fill it on this page. */
	async valueFor(placeholder: string, pageUrl: string): Promise<string> {
		const match = PLACEHOLDER.exec(placeholder.trim());
		if (!match) throw new HttpError(400, 'Not a login placeholder');
		const page = parsePage(pageUrl);
		const id = match[1].toLowerCase();
		const field = match[2].split('@')[0].toLowerCase();

		const item = await this.#item.load(id, () => this.#vault.get(id));
		if (!canFill(parseWebsites(item), page.hostname, portOf(page))) {
			throw new HttpError(
				403,
				`This login isn't saved for ${page.hostname} in 1Password`,
			);
		}
		// Built-in fields have fixed IDs and, unlike custom ones, no section
		const value = item.fields.find(
			({ id, sectionId }) => id === field && !sectionId,
		)?.value;
		if (!value) throw new HttpError(404, `The login has no ${field}`);
		return value;
	}

	/** The key file for certificate logins. Only for pages at or below a saved login page. */
	async fileFor(pageUrl: string): Promise<{ name: string; data: string }> {
		const page = parsePage(pageUrl);
		for (const { id, websites } of await this.#loadInventory()) {
			if (!websites.some((website) => isLoginPage(website, page))) continue;
			const item = await this.#vault.get(id);
			if (item.files.length !== 1) continue;
			const data = await this.#vault.readFile(item);
			logger.info({ login: id, host: page.hostname }, 'Login file attached');
			return {
				name: item.files[0].attributes.name,
				data: Buffer.from(data).toString('base64'),
			};
		}
		throw new HttpError(404, 'No login file for this page');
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
			throw new HttpError(
				404,
				'The login has no authenticator app in 1Password',
			);
		}
		logger.info({ login: id }, 'One-time code handed out');
		return { code };
	}

	async loginEmail(id: string) {
		assertItemId(id);
		const login = (await this.#loadInventory()).find(
			(entry) => entry.id === id,
		);
		if (!login) throw new HttpError(404, 'Login not found');
		const sites = login.websites
			.filter(({ behavior }) => behavior !== 'Never')
			.map(({ url }) => siteOf(url.hostname));
		let inbox: Inbox | undefined;
		let email: Awaited<ReturnType<typeof findLoginEmail>>;
		try {
			inbox = await this.#openInbox();
			email = await findLoginEmail(inbox, sites);
		} catch (error) {
			throw new HttpError(502, `Reading mail failed: ${describe(error)}`);
		} finally {
			await inbox?.logout().catch(() => inbox?.close());
		}
		if (!email) {
			throw new HttpError(404, 'No email from this website in 10 minutes');
		}
		return email;
	}

	#loadInventory(): Promise<Login[]> {
		return this.#inventory.load('all', async () =>
			(await this.#vault.list())
				.filter(({ category }) => category === 'Login')
				.map((item) => ({
					id: item.id,
					title: item.title,
					websites: parseWebsites(item),
				})),
		);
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

function parseWebsites({ websites }: Pick<Item, 'websites'>): SavedWebsite[] {
	return websites.map(parseWebsite).filter((website) => website !== undefined);
}

function parsePage(url: string): URL {
	const page = URL.canParse(url) ? new URL(url) : undefined;
	if (page?.protocol !== 'https:') {
		throw new HttpError(403, 'Logins only work on HTTPS pages');
	}
	return page;
}

function assertItemId(id: string) {
	if (!ITEM_ID.test(id)) {
		throw new HttpError(400, 'item must be an id from list_logins');
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
