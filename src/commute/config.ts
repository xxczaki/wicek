import { readFileSync } from 'node:fs';
import { validate } from 'node-cron';
import { z } from 'zod';
import logger from '../utils/logger.ts';

const LegSchema = z.object({
	line: z.string().min(1),
	from: z.string().min(1),
	to: z.string().min(1),
});

const TripSchema = z.object({
	name: z.string().min(1),
	schedule: z.string().refine(validate, 'Invalid cron schedule'),
	departWithinMinutes: z.number().int().positive(),
	legs: z.array(LegSchema).min(1),
});

const CommuteConfigSchema = z.object({
	timezone: z.string().default('Europe/Berlin'),
	home: z.object({ name: z.string().min(1), stopId: z.string().min(1) }),
	trips: z.array(TripSchema),
});

export type CommuteLeg = z.infer<typeof LegSchema>;
export type CommuteTrip = z.infer<typeof TripSchema>;
export type CommuteConfig = z.infer<typeof CommuteConfigSchema>;

export function loadCommuteConfig(path: string): CommuteConfig | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, 'utf-8');
	} catch {
		logger.info({ path }, 'No commute config');
		return undefined;
	}

	try {
		return CommuteConfigSchema.parse(JSON.parse(raw));
	} catch (error) {
		logger.error({ error, path }, 'Invalid commute config');
		return undefined;
	}
}
