import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import type Connection from 'mqtt-connection'
import mqtt, { UniqueMessageIdProvider } from '../../src'
import type { IClientOptions, IPublishPacket } from '../../src'
import { MqttServer } from './server'

const TEST_TIMEOUT = 3000

/**
 * Starts a server that records what it receives, and a client for it.
 * `onPublish` answers a PUBLISH, by default with the acks of its QoS.
 */
async function start(
	t: TestContext,
	options: IClientOptions,
	onPublish = (peer: Connection, { qos, messageId }: IPublishPacket) => {
		if (qos === 1) peer.puback({ messageId })
		else peer.pubrec({ messageId })
	},
) {
	const received: string[] = []
	const server = new MqttServer((peer) => {
		peer.on('connect', () =>
			peer.connack({
				returnCode: 0,
				reasonCode: 0,
				sessionPresent: false,
			}),
		)
		peer.on('publish', (packet: IPublishPacket) => {
			received.push(packet.payload.toString())
			onPublish(peer, packet)
		})
		peer.on('pubrel', ({ messageId }) => peer.pubcomp({ messageId }))
		peer.on('disconnect', () => received.push('DISCONNECT'))
		peer.on('error', () => {})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const client = mqtt.connect({
		host: '127.0.0.1',
		port: (server.address() as AddressInfo).port,
		...options,
	})
	t.after(async () => {
		client.stream.destroy()
		for (const socket of server.connectionList) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	return { client, received }
}

describe('end() during the store replay', () => {
	for (const protocolVersion of [4, 5] as const) {
		for (const qos of [1, 2] as const) {
			it(
				`sends the QoS ${qos} publishes it waits for (MQTT ${protocolVersion})`,
				{ timeout: TEST_TIMEOUT },
				async (t) => {
					const { client, received } = await start(t, {
						protocolVersion,
					})
					const settled: string[] = []
					await new Promise<void>((resolve) => {
						// not connected yet: the publishes wait in the store
						for (const message of ['m1', 'm2', 'm3', 'm4']) {
							client.publish('t', message, { qos }, (err) => {
								settled.push(err ? err.message : message)
								if (message === 'm2') {
									client.end(() => resolve())
								}
							})
						}
					})
					assert.deepEqual(received, [
						'm1',
						'm2',
						'm3',
						'm4',
						'DISCONNECT',
					])
					assert.deepEqual(settled, ['m1', 'm2', 'm3', 'm4'])
				},
			)
		}
	}

	it(
		'leaves the messages of an earlier run in the store',
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const outgoingStore = new mqtt.Store({ clean: false })
			for (const messageId of [100, 101, 102]) {
				const packet: IPublishPacket = {
					cmd: 'publish',
					topic: 't',
					payload: `old ${messageId}`,
					qos: 1,
					dup: false,
					retain: false,
					messageId,
				}
				outgoingStore.put(packet, () => {})
			}
			const { client, received } = await start(t, {
				outgoingStore,
				messageIdProvider: new UniqueMessageIdProvider(),
			})
			client.publish('t', 'new', { qos: 1 })
			await new Promise<void>((resolve) => {
				client.on('packetsend', ({ messageId }) => {
					if (messageId === 100) client.end(() => resolve())
				})
			})
			assert.deepEqual(received, ['old 100', 'new', 'DISCONNECT'])
		},
	)

	it(
		'finishes when the publishes it waits for fail with a lost session',
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const { client, received } = await start(
				t,
				{
					protocolVersion: 5,
					clean: false,
					clientId: 'lost-session',
					reconnectPeriod: 10,
				},
				(peer, { payload }) => {
					// all sent, none acked
					if (payload.toString() === 'm3') peer.stream.destroy()
				},
			)
			await new Promise<void>((resolve) => {
				client.once('connect', () => resolve())
			})
			const errors: string[] = []
			await new Promise<void>((resolve) => {
				for (const message of ['m1', 'm2', 'm3']) {
					client.publish('t', message, { qos: 1 }, (err) => {
						errors.push(err.message)
						if (message === 'm1') client.end(() => resolve())
					})
				}
			})
			assert.lengthOf(errors, 3)
			for (const error of errors) assert.include(error, 'Session lost')
			assert.deepEqual(received, ['m1', 'm2', 'm3', 'DISCONNECT'])
		},
	)
})
