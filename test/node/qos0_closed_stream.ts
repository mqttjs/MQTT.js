import { it, type TestContext } from 'node:test'
import { once } from 'node:events'
import { setImmediate as immediate } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import mqtt from '../../src'
import type { IPublishPacket } from '../../src'
import { MqttServer } from './server'

const TEST_TIMEOUT = 3000
// larger than the socket buffer, so the write waits for `drain`
const BIG_PAYLOAD = Buffer.alloc(4 * 1024 * 1024)

// a client that is still connecting, so publishes go to the offline queue
async function connectingClient(t: TestContext) {
	const server = new MqttServer((peer) => {
		peer.on('connect', () =>
			peer.connack({ returnCode: 0, sessionPresent: false }),
		)
		peer.on('error', () => {})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const client = mqtt.connect({
		host: '127.0.0.1',
		port: (server.address() as AddressInfo).port,
		reconnectPeriod: 0,
	})
	t.after(async () => {
		await client.endAsync(true)
		for (const socket of server.connectionList) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	return client
}

async function connectedClient(t: TestContext) {
	const client = await connectingClient(t)
	await new Promise<void>((resolve) =>
		client.once('connect', () => resolve()),
	)
	return client
}

for (const waitsForDrain of [false, true]) {
	it(
		`fails a QoS 0 publish when the stream is destroyed ${waitsForDrain ? 'while waiting for drain' : 'before publish'}`,
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const client = await connectedClient(t)
			const closed = new Promise<void>((resolve) =>
				client.once('close', () => resolve()),
			)
			// a settled publish must leave no `drain` wait behind
			const drainListenersBefore = client.stream.listenerCount('drain')
			if (!waitsForDrain) client.stream.destroy()
			assert.isTrue(client.connected, 'the client has not seen close yet')
			let calls = 0
			let error: Error | undefined
			const payload = waitsForDrain ? BIG_PAYLOAD : 'hello'
			client.publish('test/topic', payload, { qos: 0 }, (err) => {
				calls++
				error = err
			})
			if (waitsForDrain) {
				assert.equal(calls, 0, 'the write must wait for drain')
				client.stream.destroy()
			}
			await closed
			// the publish's `close` listener runs after the client's own one
			await immediate()
			assert.equal(calls, 1, 'the publish must settle exactly once')
			assert.equal(error?.message, 'Connection closed')
			assert.equal(
				client.stream.listenerCount('drain'),
				drainListenersBefore,
				'no drain listener left behind',
			)
		},
	)
}

it(
	'completes a QoS 0 publish that waits for drain',
	{ timeout: TEST_TIMEOUT },
	async (t) => {
		const client = await connectedClient(t)
		const closeListenersBefore = client.stream.listenerCount('close')
		const drainListenersBefore = client.stream.listenerCount('drain')
		const sent = client.publishAsync('test/topic', BIG_PAYLOAD, { qos: 0 })
		const waited =
			client.stream.listenerCount('drain') > drainListenersBefore
		await sent
		assert.isTrue(waited, 'the write must wait for drain')
		// the drain path must drop the `close` listener it added
		assert.equal(client.stream.listenerCount('close'), closeListenersBefore)
	},
)

it(
	'keeps a QoS 1 publish in outgoing when the stream is destroyed',
	{ timeout: TEST_TIMEOUT },
	async (t) => {
		const client = await connectedClient(t)
		const closed = new Promise<void>((resolve) =>
			client.once('close', () => resolve()),
		)
		let messageId: number | undefined
		client.once('packetsend', (packet) => {
			messageId = (packet as IPublishPacket).messageId
		})
		client.stream.destroy()
		let calls = 0
		client.publish('test/topic', 'hello', { qos: 1 }, () => {
			calls++
		})
		await closed
		// give a wrongly settled callback a turn to run
		await immediate()
		assert.equal(calls, 0, 'a QoS 1 publish waits for its PUBACK')
		assert.isDefined(messageId)
		assert.property(client.outgoing, String(messageId))
	},
)

it(
	'keeps the rest of the offline queue in order when the stream closes mid-flush',
	{ timeout: TEST_TIMEOUT },
	async (t) => {
		const client = await connectingClient(t)
		const errors: (Error | undefined)[] = []
		for (const topic of ['first', 'second', 'third']) {
			client.publish(topic, 'hello', { qos: 0 }, (err) =>
				errors.push(err),
			)
		}
		client.once('packetsend', () => client.stream.destroy())
		await once(client, 'close')
		await immediate()
		assert.equal(errors.length, 1, 'only the first entry was sent')
		assert.equal(errors[0]?.message, 'Connection closed')
		assert.deepEqual(
			client.queue.map(({ packet }) => (packet as IPublishPacket).topic),
			['second', 'third'],
		)
	},
)

it(
	'flushes a long offline queue without overflowing the stack',
	{ timeout: 20000 },
	async (t) => {
		const client = await connectingClient(t)
		const count = 50000
		let sent = 0
		const flushed = new Promise<void>((resolve, reject) => {
			for (let i = 0; i < count; i++) {
				client.publish('test/topic', 'hello', { qos: 0 }, (err) => {
					if (err) reject(err)
					else if (++sent === count) resolve()
				})
			}
		})
		await flushed
	},
)

for (const outcome of ['drain', 'close']) {
	it(
		`settles all QoS 0 publishes that wait for drain on ${outcome}, with one listener`,
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const client = await connectedClient(t)
			const { stream } = client
			const count = (event: string) => stream.listenerCount(event)
			const before = [count('drain'), count('close')]
			const settled: string[] = []
			const all = new Promise<void>((resolve) => {
				for (const id of ['1', '2', '3']) {
					client.publish('test/topic', BIG_PAYLOAD, (err) => {
						settled.push(`${id} ${err?.message}`)
						if (id === '3') resolve()
					})
				}
			})
			assert.deepEqual(settled, [], 'the writes must wait for drain')
			assert.deepEqual(
				[count('drain'), count('close')],
				[before[0] + 1, before[1] + 1],
			)
			if (outcome === 'close') stream.destroy()
			await all
			const message =
				outcome === 'close' ? 'Connection closed' : undefined
			assert.deepEqual(
				settled,
				['1', '2', '3'].map((id) => `${id} ${message}`),
			)
			assert.equal(count('drain'), before[0])
		},
	)
}
