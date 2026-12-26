import {
	type Client,
	createClient,
	type Item,
	type ItemOverview,
} from '@1password/sdk';
import { type LoginsConfig, readSecret } from './config.ts';
import { HttpError } from './http-error.ts';

const REQUEST_TIMEOUT_MS = 20_000; // 20 seconds

export interface Vault {
	list(): Promise<ItemOverview[]>;
	get(itemId: string): Promise<Item>;
	readFile(item: Item): Promise<Uint8Array>;
}

/**
 * Reads one 1Password vault. The account shares 1,000 requests a day, so the client and the
 * vault's ID are looked up once.
 */
export function openVault({ vault, tokenFile }: LoginsConfig): Vault {
	let connectedToken: string | undefined;
	let connection: Promise<{ client: Client; vaultId: string }>;

	const use = async <Result>(
		read: (client: Client, vaultId: string) => Promise<Result>,
	): Promise<Result> => {
		const token = readSecret(tokenFile);
		if (token !== connectedToken) {
			connectedToken = token;
			connection = connect(vault, token);
			connection.catch(() => {
				connectedToken = undefined;
			});
		}
		try {
			return await withTimeout(
				connection.then(({ client, vaultId }) => read(client, vaultId)),
			);
		} catch (error) {
			throw toHttpError(error);
		}
	};

	return {
		list: () => use((client, vaultId) => client.items.list(vaultId)),
		get: (itemId) =>
			use((client, vaultId) => client.items.get(vaultId, itemId)),
		readFile: (item) =>
			use((client, vaultId) =>
				client.items.files.read(vaultId, item.id, item.files[0].attributes),
			),
	};
}

async function connect(vault: string, token: string) {
	const client = await createClient({
		auth: token,
		integrationName: 'Wicek',
		integrationVersion: '1.0.0',
	});
	const vaults = await client.vaults.list();
	const match = vaults.find(({ id, title }) => [id, title].includes(vault));
	if (!match) throw new Error(`no vault named ${vault}`);
	return { client, vaultId: match.id };
}

function withTimeout<Result>(work: Promise<Result>): Promise<Result> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error('timed out')),
		REQUEST_TIMEOUT_MS,
	);
	return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

function toHttpError(error: unknown): HttpError {
	const reason = error instanceof Error ? error.message : String(error);
	return new HttpError(502, `1Password: ${reason}`);
}
