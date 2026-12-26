import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import mqtt, {
	Store,
	UniqueMessageIdProvider,
	type IPublishPacket,
	type Packet,
	type DoneCallback,
} from '../../src'
import { MqttServer } from './server'

const TEST_TIMEOUT = 5000

interface RecordedPublish {
	topic: string
	dup: boolean
	qos: number
	messageId?: number
	connection: number
}

async function startServer(
	t: TestContext,
	opts: {
		protocolVersion: 4 | 5
		sessionPresent?: (connection: number) => boolean
		onPublish?: (
			serverClient: any,
			packet: IPublishPacket,
			connection: number,
		) => void
	},
) {
	let connections = 0
	const received: RecordedPublish[] = []
	const server = new MqttServer((serverClient) => {
		const connection = ++connections
		serverClient.on('connect', () => {
			const sessionPresent = opts.sessionPresent
				? opts.sessionPresent(connection)
				: connection > 1
			if (opts.protocolVersion === 5) {
				serverClient.connack({ reasonCode: 0, sessionPresent })
			} else {
				serverClient.connack({ returnCode: 0, sessionPresent })
			}
		})
		serverClient.on('publish', (packet: IPublishPacket) => {
			received.push({
				topic: packet.topic.toString(),
				dup: Boolean(packet.dup),
				qos: packet.qos,
				messageId: packet.messageId,
				connection,
			})
			if (opts.onPublish) {
				opts.onPublish(serverClient, packet, connection)
				return
			}
			if (packet.qos === 1) {
				serverClient.puback({ messageId: packet.messageId })
			} else if (packet.qos === 2) {
				serverClient.pubrec({ messageId: packet.messageId })
			}
		})
		serverClient.on('pubrel', (packet) => {
			serverClient.pubcomp({ messageId: packet.messageId })
		})
		serverClient.on('disconnect', () => serverClient.stream.end())
		serverClient.on('error', () => {})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	t.after(async () => {
		for (const socket of server.connectionList) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	return {
		port: (server.address() as AddressInfo).port,
		received,
		connections: () => connections,
	}
}

describe('never-sent publish store put errors', () => {
	for (const protocolVersion of [4, 5] as const) {
		for (const qos of [1, 2] as const) {
			it(
				`fails and does not send an offline QoS ${qos} publish when marking DUP 1 fails (MQTT ${protocolVersion === 5 ? '5.0' : '3.1.1'})`,
				{ timeout: TEST_TIMEOUT },
				async (t) => {
					const { port, received } = await startServer(t, {
						protocolVersion,
					})
					const outgoingStore = new Store({ clean: false })
					const origPut = outgoingStore.put.bind(outgoingStore)
					outgoingStore.put = function put(
						packet: Packet,
						cb: DoneCallback,
					) {
						if (
							packet.cmd === 'publish' &&
							packet.topic === 'fail-dup' &&
							packet.dup
						) {
							cb(new Error('disk full'))
							return this
						}
						return origPut(packet, cb)
					}

					const messageIdProvider = new UniqueMessageIdProvider()
					const client = mqtt.connect({
						host: '127.0.0.1',
						port,
						protocolVersion,
						clean: false,
						clientId: `dup-put-fail-v${protocolVersion}-q${qos}`,
						reconnectPeriod: 0,
						manualConnect: true,
						outgoingStore,
						messageIdProvider,
					})
					t.after(async () => {
						await client.endAsync(true)
					})

					const failedPublish = client.publishAsync(
						'fail-dup',
						'm1',
						{ qos },
					)
					const failedId = client.getLastMessageId()
					const okPublish = client.publishAsync('ok', 'm2', { qos })

					const connected = once(client, 'connect')
					client.connect()

					let caught: Error | undefined
					try {
						await failedPublish
					} catch (err) {
						caught = err as Error
					}
					await okPublish
					await connected

					assert.equal(caught?.message, 'disk full')
					assert.deepEqual(
						received.map(({ topic, dup, qos: q }) => ({
							topic,
							dup,
							qos: q,
						})),
						[{ topic: 'ok', dup: false, qos }],
						'the refused publish must never be sent on the wire',
					)

					const storedAfter = await new Promise<Packet | null>(
						(resolve) => {
							outgoingStore.get(
								{ messageId: failedId },
								(err, packet) => {
									resolve(err ? null : packet)
								},
							)
						},
					)
					assert.isNull(
						storedAfter,
						'the failed publish must be removed from outgoingStore',
					)
					assert.isTrue(
						messageIdProvider.register(failedId),
						'the failed publish messageId must be deallocated',
					)
					messageIdProvider.deallocate(failedId)

					// A later reconnect must not resend the refused publish with DUP 0
					const reconnected = once(client, 'connect')
					client.reconnect({ outgoingStore })
					await reconnected
					assert.lengthOf(
						received,
						1,
						'no duplicate or DUP 0 publish on reconnect',
					)
				},
			)
		}
	}

	for (const sessionPresent of [true, false]) {
		it(
			`does not send or resend with DUP 0 after reconnect when marking DUP 1 failed (MQTT 5.0, sessionPresent=${sessionPresent})`,
			{ timeout: TEST_TIMEOUT },
			async (t) => {
				let failDupPut = true
				const { port, received } = await startServer(t, {
					protocolVersion: 5,
					sessionPresent: (connection) =>
						connection > 1 && sessionPresent,
					onPublish: (serverClient, packet, connection) => {
						if (connection === 1) {
							serverClient.destroy()
							return
						}
						serverClient.puback({ messageId: packet.messageId })
					},
				})

				const outgoingStore = new Store({ clean: false })
				const origPut = outgoingStore.put.bind(outgoingStore)
				outgoingStore.put = function put(
					packet: Packet,
					cb: DoneCallback,
				) {
					if (
						failDupPut &&
						packet.cmd === 'publish' &&
						packet.topic === 'fail-dup' &&
						packet.dup
					) {
						cb(new Error('disk full'))
						return this
					}
					return origPut(packet, cb)
				}

				const client = mqtt.connect({
					host: '127.0.0.1',
					port,
					protocolVersion: 5,
					clean: false,
					clientId: `dup-put-fail-sp-${sessionPresent}`,
					reconnectPeriod: 20,
					manualConnect: true,
					outgoingStore,
				})
				t.after(async () => {
					await client.endAsync(true)
				})

				const failedPublish = client.publishAsync('fail-dup', 'm1', {
					qos: 1,
				})
				const firstConnect = once(client, 'connect')
				client.connect()

				let caught: Error | undefined
				try {
					await failedPublish
				} catch (err) {
					caught = err as Error
				}
				await firstConnect

				// If the store failed cleanly on connection 1, recover it and
				// trigger a reconnect to confirm nothing is resent on connection 2
				if (received.length === 0) {
					failDupPut = false
					const secondConnect = once(client, 'connect')
					client.stream.destroy()
					await secondConnect
				}

				assert.equal(caught?.message, 'disk full')
				assert.deepEqual(
					received,
					[],
					'the publish must not be sent on either connection',
				)
			},
		)
	}

	it(
		'finishes a graceful end() when an async DUP 1 put fails',
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const { port, received } = await startServer(t, {
				protocolVersion: 5,
			})
			const outgoingStore = new Store({ clean: false })
			const origPut = outgoingStore.put.bind(outgoingStore)

			let releasePutError: () => void
			let notifyPutStarted: () => void
			const putStarted = new Promise<void>((resolve) => {
				notifyPutStarted = resolve
			})
			outgoingStore.put = function put(packet: Packet, cb: DoneCallback) {
				if (
					packet.cmd === 'publish' &&
					packet.topic === 'async-fail' &&
					packet.dup
				) {
					releasePutError = () => cb(new Error('disk full'))
					notifyPutStarted()
					return this
				}
				return origPut(packet, cb)
			}

			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				protocolVersion: 5,
				clean: false,
				clientId: 'dup-put-fail-end',
				reconnectPeriod: 0,
				manualConnect: true,
				outgoingStore,
			})
			t.after(async () => {
				await client.endAsync(true)
			})

			const failedPublish = client.publishAsync('async-fail', 'm1', {
				qos: 1,
			})
			client.connect()
			await putStarted

			const ended = client.endAsync()
			releasePutError()

			let caught: Error | undefined
			try {
				await failedPublish
			} catch (err) {
				caught = err as Error
			}
			await ended

			assert.equal(caught?.message, 'disk full')
			assert.deepEqual(received, [])
		},
	)

	it(
		'ignores a stale DUP 1 put error after the connection has been replaced',
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			let ackSecondPublish: () => void
			let notifySecondPublish: () => void
			const secondPublishArrived = new Promise<void>((resolve) => {
				notifySecondPublish = resolve
			})
			const { port, received } = await startServer(t, {
				protocolVersion: 5,
				sessionPresent: () => false,
				onPublish: (serverClient, packet) => {
					ackSecondPublish = () => {
						serverClient.puback({ messageId: packet.messageId })
					}
					notifySecondPublish()
				},
			})

			const outgoingStore = new Store({ clean: false })
			const origPut = outgoingStore.put.bind(outgoingStore)
			let dupPutCalls = 0
			let failFirstPut: () => void
			let notifyFirstPutStarted: () => void
			const firstPutStarted = new Promise<void>((resolve) => {
				notifyFirstPutStarted = resolve
			})
			outgoingStore.put = function put(packet: Packet, cb: DoneCallback) {
				if (
					packet.cmd === 'publish' &&
					packet.topic === 'retry-after-drop' &&
					packet.dup
				) {
					dupPutCalls++
					if (dupPutCalls === 1) {
						failFirstPut = () => cb(new Error('stale store error'))
						notifyFirstPutStarted()
						return this
					}
				}
				return origPut(packet, cb)
			}

			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				protocolVersion: 5,
				clean: false,
				clientId: 'dup-put-stale-error',
				reconnectPeriod: 20,
				manualConnect: true,
				outgoingStore,
			})
			t.after(async () => {
				await client.endAsync(true)
			})

			const publishDone = client.publishAsync('retry-after-drop', 'm1', {
				qos: 1,
			})
			client.connect()
			await firstPutStarted

			// Drop connection 1 while its DUP 1 put is still pending
			client.stream.destroy()
			await secondPublishArrived

			// Connection 1's stale put now errors while connection 2 waits for PUBACK
			failFirstPut()
			ackSecondPublish()

			await publishDone
			assert.deepEqual(
				received.map(({ topic, dup, connection }) => ({
					topic,
					dup,
					connection,
				})),
				[{ topic: 'retry-after-drop', dup: false, connection: 2 }],
			)
		},
	)

	it(
		'completes replay when a pre-populated store refuses DUP 1 and no publish callback exists',
		{ timeout: TEST_TIMEOUT },
		async (t) => {
			const { port, received } = await startServer(t, {
				protocolVersion: 5,
			})
			const outgoingStore = new Store({ clean: false })
			outgoingStore.put(
				{
					cmd: 'publish',
					topic: 'orphan',
					payload: Buffer.from('x'),
					qos: 1,
					retain: false,
					dup: false,
					messageId: 7,
				},
				() => {},
			)
			outgoingStore.put(
				{
					cmd: 'publish',
					topic: 'after',
					payload: Buffer.from('y'),
					qos: 1,
					retain: false,
					dup: false,
					messageId: 8,
				},
				() => {},
			)

			const origPut = outgoingStore.put.bind(outgoingStore)
			outgoingStore.put = function put(packet: Packet, cb: DoneCallback) {
				if (
					packet.cmd === 'publish' &&
					packet.topic === 'orphan' &&
					packet.dup
				) {
					cb(new Error('disk full'))
					return this
				}
				return origPut(packet, cb)
			}

			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				protocolVersion: 5,
				clean: false,
				clientId: 'dup-put-orphan',
				reconnectPeriod: 0,
				outgoingStore,
			})
			t.after(async () => {
				await client.endAsync(true)
			})

			await once(client, 'connect')

			assert.deepEqual(
				received.map(({ topic, dup }) => ({ topic, dup })),
				[{ topic: 'after', dup: false }],
			)
			const orphanAfter = await new Promise<Packet | null>((resolve) => {
				outgoingStore.get({ messageId: 7 }, (err, packet) => {
					resolve(err ? null : packet)
				})
			})
			assert.isNull(orphanAfter)
		},
	)
})
