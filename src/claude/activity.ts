interface Maintenance {
	conversation: string;
	controller: AbortController;
	finished: Promise<void>;
}

const activeConversations = new Set<string>();
let maintenance: Maintenance | null = null;

// Two queries on one session would fork its history, so a new message stops
// a memory pass or compaction on the same conversation and waits for it
export async function beginConversation(conversation: string) {
	activeConversations.add(conversation);
	if (maintenance?.conversation !== conversation) return;
	maintenance.controller.abort();
	await maintenance.finished;
}

export function endConversation(conversation: string) {
	activeConversations.delete(conversation);
}

export function isConversationActive(conversation: string): boolean {
	return activeConversations.has(conversation);
}

export async function runMaintenance(
	conversation: string,
	task: (controller: AbortController) => Promise<void>,
) {
	if (activeConversations.has(conversation)) return;

	const controller = new AbortController();
	const { promise: finished, resolve } = Promise.withResolvers<void>();
	maintenance = { conversation, controller, finished };
	try {
		await task(controller);
	} finally {
		maintenance = null;
		resolve();
	}
}
