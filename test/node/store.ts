import { describe, it } from 'node:test'
import { assert } from 'chai'
import Store from '../../src/lib/store'
import abstractTest from './abstract_store'

describe('in-memory store', () => {
	abstractTest(function test(done) {
		done(null, new Store())
	})
})

describe('in-memory store close', () => {
	it('is closed after close() and usable again after open()', (t, done) => {
		const store = new Store()
		assert.isFalse(store.closed)
		store.close(() => {
			assert.isTrue(store.closed)
			store.open()
			assert.isFalse(store.closed)
			store.put({ cmd: 'publish', messageId: 1 } as any, done)
		})
	})

	it('keeps a clean: false store open after close()', (t, done) => {
		const store = new Store({ clean: false })
		store.close(() => {
			assert.isFalse(store.closed)
			done()
		})
	})
})
