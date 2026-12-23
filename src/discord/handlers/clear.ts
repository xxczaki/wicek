import type { ChatInputCommandInteraction } from 'discord.js';
import { isConversationActive } from '../../claude/activity.ts';
import { dropNotices } from '../../claude/notices.ts';
import { clearSession } from '../../claude/sessions.ts';
import { contextKey } from './ask.ts';

export async function handleClear(interaction: ChatInputCommandInteraction) {
	const channel = interaction.channel;
	if (!channel) {
		await interaction.reply({
			content: 'Could not resolve channel.',
			flags: ['Ephemeral'],
		});
		return;
	}

	const key = contextKey(channel, interaction.user.id);
	if (isConversationActive(key)) {
		await interaction.reply({
			content: "I'm still working here. Use /stop first, then /clear.",
			flags: ['Ephemeral'],
		});
		return;
	}

	clearSession(key);
	dropNotices(key);

	await interaction.reply({
		content: 'Context cleared. Next message starts a fresh conversation.',
		flags: ['Ephemeral'],
	});
}
