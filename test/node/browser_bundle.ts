import { describe, it } from 'node:test'
import { assert } from 'chai'
// tsconfig baseUrl would resolve plain 'esbuild' to the repo's esbuild.js
import { build } from 'esbuild/lib/main'
import { runInNewContext } from 'node:vm'
import path from 'node:path'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const esbuildConfig = require('../../esbuild.js')
const { options, iifeOptions, minOptions, esmOptions } = esbuildConfig

const PINGREQ = [0xc0, 0]

describe('browser bundle', () => {
	it('flushes mqtt-packet writes while timers are suspended (#2053)', async () => {
		const result = await build({
			...options,
			// build the probe below in memory instead of the real entry
			entryPoints: undefined,
			format: 'iife',
			write: false,
			globalName: 'probe',
			stdin: {
				resolveDir: path.join(__dirname, '../..'),
				contents: `
					import { writeToStream } from 'mqtt-packet'
					import { PassThrough } from 'readable-stream'
					export function ping() {
						const chunks = []
						const stream = new PassThrough()
						stream.on('data', (chunk) => chunks.push(...chunk))
						writeToStream({ cmd: 'pingreq' }, stream)
						return chunks
					}
				`,
			},
		})

		// React Native in the background: timers never fire
		let setTimeoutCalls = 0
		const context: Record<string, any> = {
			AbortController,
			AbortSignal,
			queueMicrotask,
			setTimeout: () => {
				setTimeoutCalls++
				return 0
			},
			clearTimeout: () => {},
		}
		runInNewContext(result.outputFiles[0].text, context)

		const chunks = context.probe.ping()
		await new Promise<void>((resolve) => {
			setImmediate(resolve)
		})
		// chunks lives in the vm realm; copy it so chai can compare
		assert.deepEqual(
			Array.from(chunks),
			PINGREQ,
			'packet not flushed: bundled process.nextTick is not the shim',
		)
		assert.equal(
			setTimeoutCalls,
			0,
			'bundle scheduled a timer: some process import bypassed the shim',
		)
	})

	it('builds the IIFE bundles from src with the ESM default export as their global (#2156)', async () => {
		const esm = await build({
			...esmOptions,
			write: false,
			metafile: true,
		})
		const expectedExports = esm.metafile.outputs[
			esmOptions.outfile
		].exports.filter((name) => name !== 'default')
		const bundles = [iifeOptions, minOptions]

		for (const bundleOptions of bundles) {
			const { metafile, outputFiles } = await build({
				...bundleOptions,
				write: false,
				metafile: true,
			})
			const inputs = Object.keys(metafile.inputs)
			assert.include(inputs, 'src/index.ts')
			assert.notOk(
				inputs.some((input) => input.startsWith('build/')),
				`${bundleOptions.outfile} pulls in build/: it must be built from src`,
			)

			// The IIFE only needs browser globals that its module initializers read.
			const context: Record<string, any> = {
				AbortController,
				AbortSignal,
				queueMicrotask,
				setTimeout,
				clearTimeout,
				setInterval,
				clearInterval,
				navigator: { language: 'en-US' },
			}
			// Append an IIFE to verify the bundle ends cleanly when concatenated.
			runInNewContext(
				`${outputFiles[0].text}\n(function () {})()`,
				context,
			)

			assert.sameMembers(
				Object.getOwnPropertyNames(context.mqtt),
				expectedExports,
				`${bundleOptions.outfile} exports differ from the ESM default export`,
			)
			assert.isFunction(context.mqtt.connect)
			assert.notProperty(context.mqtt, 'default')
			assert.notProperty(context.mqtt, '__esModule')
			assert.throws(() => {
				'use strict'
				context.mqtt.connect = () => {}
			}, TypeError)
		}
	})

	it('builds the ESM bundle from src with the same exports as build/index.js (#2074)', async () => {
		const { metafile } = await build({
			...esmOptions,
			write: false,
			metafile: true,
		})

		const bundleExports = metafile.outputs[esmOptions.outfile].exports
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const cjsExports = Object.keys(require('../../build'))
		assert.sameMembers(
			bundleExports,
			cjsExports,
			'ESM bundle exports differ from build/index.js: named imports like { connect } break',
		)
		// a wrapper around build/ exports the same names, but copies instead of bindings
		const inputs = Object.keys(metafile.inputs)
		assert.include(inputs, 'src/index.ts')
		assert.notOk(
			inputs.some((input) => input.startsWith('build/')),
			'ESM bundle pulls in build/: it must be built from src',
		)
	})
})
