import { copyFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const esbuildPluginPino = require('esbuild-plugin-pino');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
	entryPoints: ['src/index.ts', 'src/reader.ts', 'src/browser.ts'],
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
	],
	plugins: [esbuildPluginPino({ transports: [] })],
	outdir: 'dist',
	minify: true,
	sourcemap: true,
};

// Everything is bundled, so the broker image needs no node_modules. Splitting keeps the large
// 1Password and mail code in files of their own that load on first use.
/** @type {import('esbuild').BuildOptions} */
const brokerOptions = {
	entryPoints: ['src/broker.ts'],
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node24',
	splitting: true,
	outdir: 'dist-broker',
	outExtension: { '.js': '.mjs' },
	minifySyntax: true,
	minifyWhitespace: true,
	banner: {
		js: "import { createRequire as createBundleRequire } from 'node:module'; const require = createBundleRequire(import.meta.url); const __dirname = import.meta.dirname;",
	},
};

await rm('dist-broker', { recursive: true, force: true });
await Promise.all([
	esbuild.build(buildOptions),
	esbuild.build(brokerOptions),
]);
const requireFromSdk = createRequire(require.resolve('@1password/sdk'));
await copyFile(
	requireFromSdk.resolve('@1password/sdk-core/nodejs/core_bg.wasm'),
	'dist-broker/core_bg.wasm',
);
