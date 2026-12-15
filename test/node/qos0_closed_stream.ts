import { it, type TestContext } from 'node:test'
import { once } from 'node:events'
import { setImmediate as immediate } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import mqtt from '../../src'
import type { IPublishPacket } from '../../src'
import { MqttServer } from './server'

const TEST_TIMEOUT = 3000

async function connectedClient(t: TestContext) {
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
	await new Promise<void>((resolve) =>
		client.once('connect', () => resolve()),
	)
	return client
}

type DestroyTime =
	| 'before publish'
	| 'by packetsend'
	| 'while waiting for drain'

for (const when of [
	'before publish',
	'by packetsend',
	'while waiting for drain',
] as DestroyTime[]) {
	it(
		`fails a QoS 0 publish when the stream is destroyed ${when}`,
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const client = await connectedClient(t)
			const closed = new Promise<void>((resolve) =>
				client.once('close', () => resolve()),
			)
			// a settled publish must leave no `drain` wait behind
			const drainListenersBefore = client.stream.listenerCount('drain')
			if (when === 'before publish') client.stream.destroy()
			if (when === 'by packetsend')
				client.once('packetsend', () => client.stream.destroy())
			assert.isTrue(
				client.connected,
				'the stream must be destroyed before the client sees close',
			)
			let calls = 0
			let error: Error | undefined
			// larger than the socket buffer, so the write waits for `drain`
			const payload =
				when === 'while waiting for drain'
					? Buffer.alloc(4 * 1024 * 1024)
					: 'hello'
			client.publish('test/topic', payload, { qos: 0 }, (err) => {
				calls++
				error = err
			})
			if (when === 'while waiting for drain') {
				assert.equal(calls, 0, 'the write must wait for drain')
				client.stream.destroy()
			}
			await closed
			// let `close` listeners registered after the client's own run
			await immediate()
			assert.equal(calls, 1, 'the publish must settle exactly once')
			assert.equal(error?.message, 'Connection closed')
			assert.equal(
				client.stream.listenerCount('drain'),
				drainListenersBefore,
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
		let waited = false
		const sent = new Promise<void>((resolve, reject) => {
			client.publish(
				'test/topic',
				Buffer.alloc(4 * 1024 * 1024),
				{ qos: 0 },
				(err) => (err ? reject(err) : resolve()),
			)
			waited = client.stream.listenerCount('drain') > drainListenersBefore
		})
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
		await immediate()
		assert.equal(calls, 0, 'a QoS 1 publish waits for its PUBACK')
		assert.isDefined(messageId)
		assert.property(client.outgoing, String(messageId))
	},
)
