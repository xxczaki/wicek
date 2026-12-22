import type { ChatInputCommandInteraction } from 'discord.js';
import { stopRunningJobs } from '../../cron/scheduler.ts';
import { stopAgent } from './ask.ts';

export async function handleStop(interaction: ChatInputCommandInteraction) {
	await interaction.reply({
		content: stopCurrentWork(),
		flags: ['Ephemeral'],
	});
}

function stopCurrentWork(): string {
	if (stopAgent()) return 'Stopped.';

	const jobs = stopRunningJobs();
	if (jobs.length === 0) return 'Nothing is running.';
	return `Stopped ${jobs.map((name) => `\`${name}\``).join(', ')}.`;
}
