import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type * as Source from '../../src'
import type abstractTestType from './abstract_store'
import 'esbuild-register'

const load = createRequire(
	typeof __filename === 'string'
		? __filename
		: `${process.cwd()}/test/node/longmemory.ts`,
)

const { LongMemoryStore } = load('../../src') as typeof Source
const abstractTest: typeof abstractTestType = load('./abstract_store').default

describe('longmemory store', () => {
	abstractTest((done) => {
		done(null, new LongMemoryStore({ user_id: 'alice' }))
	})
})

describe('longmemory opt-in integration', () => {
	it('ingests and recalls packets with the installed longmemory package', async () => {
		const store = new LongMemoryStore({ user_id: 'alice' })

		await new Promise<void>((resolve, reject) => {
			store.put(
				{
					cmd: 'publish',
					topic: 'preferences',
					payload: 'I prefer TypeScript',
					qos: 1,
					messageId: 7,
					dup: false,
					retain: false,
				},
				(err) => (err ? reject(err) : resolve()),
			)
		})

		const result = await store.recall({
			text: 'What language?',
			mode: 'strict',
		})

		assert.ok(result && typeof result === 'object')

		await new Promise<void>((resolve, reject) => {
			store.close((err) => (err ? reject(err) : resolve()))
		})
	})

	it('requires a user_id for tenant isolation', () => {
		assert.throws(
			() => new LongMemoryStore({} as never),
			/LongMemoryStore requires a user_id/,
		)
	})
})
