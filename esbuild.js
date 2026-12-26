import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const esbuildPluginPino = require('esbuild-plugin-pino');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
	entryPoints: [
		'src/index.ts',
		'src/reader.ts',
		'src/browser.ts',
		'src/logins.ts',
	],
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node24',
	external: [
		'discord.js',
		'@anthropic-ai/claude-agent-sdk',
		'@modelcontextprotocol/sdk',
		'pino',
		'node-cron',
		'@1password/sdk',
		'imapflow',
	],
	plugins: [esbuildPluginPino({ transports: [] })],
	outdir: 'dist',
	minify: true,
	sourcemap: true,
};

await esbuild.build(buildOptions);
