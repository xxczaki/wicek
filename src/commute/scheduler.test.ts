import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Client, User } from 'discord.js';
import type { StreamAgentOptions } from '../claude/agent.ts';
import type { AgentEvent } from '../claude/events.ts';
import type { Departure, Stop, TransitApi } from './bvg.ts';
import type { CommuteConfig } from './config.ts';
import { runCommuteCheck } from './scheduler.ts';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'wicek-commute-'));

const FROM: Stop = {
	id: 'a',
	name: 'U Alpha',
	location: { latitude: 52.5, longitude: 13.4 },
};
const MIDDLE: Stop = {
	id: 'b',
	name: 'U Beta',
	location: { latitude: 52.5, longitude: 13.35 },
};
const TO: Stop = {
	id: 'c',
	name: 'U Gamma',
	location: { latitude: 52.5, longitude: 13.3 },
};

const CONFIG: CommuteConfig = {
	timezone: 'Europe/Berlin',
	home: { name: 'U Gamma', stopId: 'c' },
	trips: [
		{
			name: 'Home',
			schedule: '0 17 * * 1-5',
			departWithinMinutes: 30,
			legs: [{ line: 'U2', from: 'a', to: 'c' }],
		},
	],
};
const NOW = new Date('2026-10-08T15:00:00Z');

test('stays silent when the route is running normally', async () => {
	const { client, sent } = createClient();
	const prompts: string[] = [];

	await runCommuteCheck({
		trip: CONFIG.trips[0],
		config: CONFIG,
		client,
		ownerId: 'user-1',
		api: apiWith([FROM, MIDDLE, TO]),
		agent: agentRecording(prompts),
		now: () => NOW,
	});

	assert.deepEqual(sent, []);
	assert.deepEqual(prompts, []);
});

test('treats ring trips that end their lap before the target as continuing', async () => {
	const { client, sent } = createClient();
	const prompts: string[] = [];

	await runCommuteCheck({
		trip: CONFIG.trips[0],
		config: CONFIG,
		client,
		ownerId: 'user-1',
		api: apiWith([MIDDLE, TO, FROM, MIDDLE]),
		agent: agentRecording(prompts),
		now: () => NOW,
	});

	assert.deepEqual(sent, []);
	assert.deepEqual(prompts, []);
});

test('asks the agent for alternatives when a leg is affected', async () => {
	const { client, sent } = createClient();
	const prompts: string[] = [];

	await runCommuteCheck({
		trip: CONFIG.trips[0],
		config: CONFIG,
		client,
		ownerId: 'user-1',
		api: apiWith([FROM, MIDDLE]),
		agent: agentRecording(prompts),
		now: () => NOW,
	});

	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /"Home" commute check/);
	assert.match(
		prompts[0],
		/U Alpha → U Gamma, leaving between 17:00 and 17:30/,
	);
	assert.match(
		prompts[0],
		/AFFECTED – 0 of 6 trains reach U Gamma, 6 end early \(at U Beta\)/,
	);
	assert.match(prompts[0], /from=a&to=c/);
	assert.match(prompts[0], /No buses/);
	assert.deepEqual(sent, ['Take the S-Bahn']);
});

test('tells the user when the BVG API is unreachable', async () => {
	const { client, sent } = createClient();
	const api = apiWith([FROM, MIDDLE, TO]);
	api.departures = () => Promise.reject(new Error('503'));

	await runCommuteCheck({
		trip: CONFIG.trips[0],
		config: CONFIG,
		client,
		ownerId: 'user-1',
		api,
		agent: agentRecording([]),
		now: () => NOW,
	});

	assert.deepEqual(sent, [
		'⚠️ Couldn\'t check the "Home" commute – the BVG API is unreachable.',
	]);
});

function apiWith(route: Stop[]): TransitApi {
	const departures: Departure[] = Array.from({ length: 6 }, (_, index) => ({
		tripId: `trip-${index}`,
		stop: FROM,
		when: new Date(NOW.getTime() + index * 5 * 60_000).toISOString(),
		plannedWhen: new Date(NOW.getTime() + index * 5 * 60_000).toISOString(),
		delay: 0,
		direction: route[route.length - 1].name,
		line: { name: 'U2' },
	}));
	return {
		stop: async (stopId) =>
			[FROM, MIDDLE, TO].find((stop) => stop.id === stopId) ?? FROM,
		departures: async () => departures,
		trip: async (tripId) => ({
			id: tripId,
			stopovers: route.map((stop) => ({ stop })),
		}),
	};
}

function agentRecording(prompts: string[]) {
	return async function* (
		options: StreamAgentOptions,
	): AsyncGenerator<AgentEvent> {
		prompts.push(options.prompt);
		yield {
			type: 'result',
			sessionId: 'session',
			cost: 0,
			turns: 1,
			text: 'Take the S-Bahn',
		};
	};
}

function createClient() {
	const sent: string[] = [];
	const user = {
		send: async (payload: { content: string }) => {
			sent.push(payload.content);
		},
	} as unknown as User;
	const client = { users: { fetch: async () => user } } as unknown as Client;
	return { client, sent };
}
