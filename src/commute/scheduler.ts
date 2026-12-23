import { join } from 'node:path';
import type { Client } from 'discord.js';
import { type ScheduledTask, schedule } from 'node-cron';
import { type StreamAgentOptions, streamAgent } from '../claude/agent.ts';
import { executeJob } from '../cron/scheduler.ts';
import { sendDirectMessage } from '../stream/discord.ts';
import { getEnvList } from '../utils/env.ts';
import logger from '../utils/logger.ts';
import { BVG_API_URL, bvgApi, type TransitApi } from './bvg.ts';
import { checkLeg, type LegReport } from './check.ts';
import {
	type CommuteConfig,
	type CommuteTrip,
	loadCommuteConfig,
} from './config.ts';

const tasks: ScheduledTask[] = [];

interface CommuteCheckOptions {
	trip: CommuteTrip;
	config: CommuteConfig;
	client: Client;
	ownerId: string;
	api?: TransitApi;
	agent?: typeof streamAgent;
	now?: () => Date;
}

export function initCommuteChecks(client: Client, configPath?: string) {
	const config = loadCommuteConfig(
		configPath || join(process.cwd(), 'commute.json'),
	);
	if (!config) return;

	const ownerId = getEnvList('ALLOWED_USER_IDS')[0];

	for (const trip of config.trips) {
		const task = schedule(
			trip.schedule,
			() => {
				runCommuteCheck({ trip, config, client, ownerId }).catch((error) => {
					logger.error({ error, trip: trip.name }, 'Commute check error');
				});
			},
			{ timezone: config.timezone },
		);
		tasks.push(task);
		logger.info(
			{ trip: trip.name, schedule: trip.schedule },
			'Scheduled commute check',
		);
	}
}

export function stopCommuteChecks() {
	for (const task of tasks) {
		task.stop();
	}
	tasks.length = 0;
}

export async function runCommuteCheck({
	trip,
	config,
	client,
	ownerId,
	api = bvgApi,
	agent = runWithoutMcp,
	now = () => new Date(),
}: CommuteCheckOptions) {
	const windowStart = now();
	let reports: LegReport[];
	try {
		reports = [];
		for (const leg of trip.legs) {
			reports.push(
				await checkLeg({
					api,
					leg,
					windowStart,
					windowMinutes: trip.departWithinMinutes,
				}),
			);
		}
	} catch (error) {
		logger.error({ error, trip: trip.name }, 'Commute check failed');
		await sendDirectMessage({
			client,
			userId: ownerId,
			text: `⚠️ Couldn't check the "${trip.name}" commute – the BVG API is unreachable.`,
		});
		return;
	}

	const affected = reports.filter((report) => report.affected);
	logger.info(
		{ trip: trip.name, legs: reports.length, affected: affected.length },
		'Commute check finished',
	);
	if (affected.length === 0) return;

	await executeJob({
		job: {
			name: `commute-${trip.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
			prompt: buildCommutePrompt({ trip, reports, config }),
			targetUserId: ownerId,
		},
		client,
		agent,
	});
}

export function buildCommutePrompt({
	trip,
	reports,
	config,
}: {
	trip: CommuteTrip;
	reports: LegReport[];
	config: CommuteConfig;
}): string {
	const formatTime = new Intl.DateTimeFormat('en-GB', {
		hour: '2-digit',
		minute: '2-digit',
		timeZone: config.timezone,
	});
	const first = reports[0];
	const last = reports[reports.length - 1];
	const journeyUrl = `${BVG_API_URL}/journeys?from=${first.leg.from}&to=${last.leg.to}&departure=<ISO time>&bus=false&results=4&remarks=true&language=en`;

	return [
		`The "${trip.name}" commute check found disruptions on today's route ${[first.from, ...reports.map((report) => report.to)].join(' → ')}, leaving between ${formatTime.format(first.windowStart)} and ${formatTime.format(first.windowEnd)}.`,
		'',
		...reports.map((report) => describeLeg(report)),
		'',
		`Find the best alternatives with the BVG API: ${journeyUrl}`,
		`- No buses. Walking is welcome – the user prefers walking over an extra transfer, and lives near ${config.home.name} (stop ${config.home.stopId}).`,
		'- If a train ends early, suggest walking on from where it ends only when that takes under 30 minutes. Otherwise leave walking out.',
		'- Only suggest departures inside the checked window.',
		'',
		'Reply for Discord, under 800 characters, no preamble: one line on what is broken, then up to 2 alternatives with departure times, transfers, and walking time.',
	].join('\n');
}

function describeLeg(report: LegReport): string {
	const header = `- ${report.leg.line} ${report.from} → ${report.to}`;
	if (!report.affected) return `${header}: running normally.`;

	const details = [
		report.planned === 0
			? `no ${report.leg.line} departures towards ${report.to} found`
			: `${report.usable} of ${report.planned} trains reach ${report.to}`,
		report.endsEarly > 0 &&
			`${report.endsEarly} end early${report.endStops.length > 0 ? ` (at ${report.endStops.join(', ')})` : ''}`,
		report.cancelled > 0 && `${report.cancelled} cancelled`,
		`longest wait ${report.maxGapMinutes} min (planned ${report.plannedMaxGapMinutes} min)`,
	].filter(Boolean);
	const notices = report.warnings.map((warning) => `  - Notice: ${warning}`);

	return [`${header}: AFFECTED – ${details.join(', ')}.`, ...notices].join(
		'\n',
	);
}

function runWithoutMcp(options: StreamAgentOptions) {
	return streamAgent({ ...options, withoutMcp: true });
}
