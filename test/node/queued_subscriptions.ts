import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import { rejects } from 'node:assert/strict'
import net, { type AddressInfo } from 'node:net'
import { setImmediate as immediate } from 'node:timers/promises'
import mqttPacket from 'mqtt-packet'
import { assert } from 'chai'
import {
	MqttClient,
	DefaultMessageIdProvider,
	type IClientOptions,
} from '../../src'

async function fixture(
	t: TestContext,
	version: 4 | 5,
	resubscribe: boolean,
	failReconnect: boolean,
) {
	const sockets: net.Socket[] = []
	const subscriptions: { connection: number; topic: string }[] = []
	const unsubscriptions: string[] = []
	const server = net.createServer((socket) => {
		sockets.push(socket)
		const connection = sockets.length
		socket.on('error', () => {})
		if (failReconnect && connection === 2) {
			socket.destroy()
			return
		}
		const parser = mqttPacket.parser({ protocolVersion: version })
		socket.on('data', (data) => parser.parse(data))
		parser.on('packet', (packet) => {
			if (packet.cmd === 'connect') {
				socket.write(
					mqttPacket.generate(
						{
							cmd: 'connack',
							returnCode: 0,
							reasonCode: 0,
							sessionPresent: false,
						},
						{ protocolVersion: version },
					),
				)
			} else if (packet.cmd === 'subscribe') {
				for (const sub of packet.subscriptions)
					subscriptions.push({ connection, topic: sub.topic })
				if (
					packet.subscriptions.some(
						(sub) => sub.topic === 'unacknowledged',
					)
				) {
					socket.destroy()
					return
				}
				socket.write(
					mqttPacket.generate(
						{
							cmd: 'suback',
							messageId: packet.messageId,
							granted: packet.subscriptions.map((sub) => sub.qos),
						},
						{ protocolVersion: version },
					),
				)
			} else if (packet.cmd === 'unsubscribe') {
				unsubscriptions.push(...packet.unsubscriptions)
				socket.write(
					mqttPacket.generate(
						{
							cmd: 'unsuback',
							messageId: packet.messageId,
							granted: packet.unsubscriptions.map(() => 0),
						},
						{ protocolVersion: version },
					),
				)
			}
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const client = new MqttClient(
		() => net.connect((server.address() as AddressInfo).port, '127.0.0.1'),
		{
			protocolVersion: version,
			resubscribe,
			// Advance retries explicitly; no timing races with a background interval.
			reconnectPeriod: 60_000,
		},
	)
	client.on('error', () => {})
	t.after(async () => {
		await client.endAsync(true)
		for (const socket of sockets) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	await once(client, 'connect')
	return { client, sockets, subscriptions, unsubscriptions }
}

/** Starts a broker that answers MQTT 3.1.1 packets with `onPacket`, and a client on it. */
async function rawBroker(
	t: TestContext,
	onPacket: (socket: net.Socket, packet: mqttPacket.Packet) => void,
	options: IClientOptions = {},
) {
	const server = net.createServer((socket) => {
		socket.on('error', () => {})
		const parser = mqttPacket.parser({ protocolVersion: 4 })
		socket.on('data', (data) => parser.parse(data))
		parser.on('packet', (packet) => onPacket(socket, packet))
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const client = new MqttClient(
		() => net.connect((server.address() as AddressInfo).port, '127.0.0.1'),
		options,
	)
	client.on('error', () => {})
	t.after(async () => {
		await client.endAsync(true)
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	return client
}

describe('subscriptions queued while offline', () => {
	it(
		'fails a queued subscription when no reconnect will follow',
		{ timeout: 5000 },
		async (t) => {
			const client = await rawBroker(t, (socket) => socket.destroy(), {
				reconnectPeriod: 0,
			})
			await rejects(client.subscribeAsync('queued'), /Connection closed/)
		},
	)
	it(
		'fails a queued subscription when the broker refuses the connection',
		{ timeout: 5000 },
		async (t) => {
			const client = await rawBroker(t, (socket, packet) => {
				if (packet.cmd === 'connect') {
					// 5: not authorized, which suppresses the automatic reconnect
					socket.write(
						mqttPacket.generate({
							cmd: 'connack',
							returnCode: 5,
							sessionPresent: false,
						}),
					)
				}
			})
			await rejects(client.subscribeAsync('queued'), /Connection closed/)
		},
	)
	it(
		'ends when the retry open at end() fails without a CONNACK',
		{ timeout: 5000 },
		async (t) => {
			let connects = 0
			const client = await rawBroker(
				t,
				(socket, packet) => {
					if (packet.cmd !== 'connect') return
					connects++
					if (connects === 1) {
						socket.write(
							mqttPacket.generate({
								cmd: 'connack',
								returnCode: 0,
								sessionPresent: false,
							}),
						)
					} else if (connects === 2) {
						socket.destroy()
					} else {
						setTimeout(() => socket.destroy(), 50)
					}
				},
				{ reconnectPeriod: 60_000 },
			)
			await once(client, 'connect')
			client.stream.destroy()
			await once(client, 'close')
			const queued = client.subscribeAsync('queued')
			const failed = once(client, 'close')
			client.reconnect()
			await failed
			client.reconnect()
			const rejected = rejects(queued, /Connection closed/)
			await client.endAsync()
			await rejected
		},
	)
	it(
		'fails a queued subscription whose message id is refused on delivery',
		{ timeout: 5000 },
		async (t) => {
			class RefusingProvider extends DefaultMessageIdProvider {
				register() {
					return false
				}
			}
			const client = await rawBroker(
				t,
				(socket, packet) => {
					if (packet.cmd === 'connect') {
						socket.write(
							mqttPacket.generate({
								cmd: 'connack',
								returnCode: 0,
								sessionPresent: false,
							}),
						)
					}
				},
				{
					reconnectPeriod: 60_000,
					resubscribe: false,
					messageIdProvider: new RefusingProvider(),
				},
			)
			await once(client, 'connect')
			client.stream.destroy()
			await once(client, 'close')
			const queued = client.subscribeAsync('queued')
			const rejected = rejects(queued, /already in use/)
			client.reconnect()
			await rejected
			assert.deepEqual(client.outgoing, {})
		},
	)
	it(
		'does not send queued requests on a reconnect() after end()',
		{ timeout: 5000 },
		async (t) => {
			const requested: string[] = []
			const client = await rawBroker(
				t,
				(socket, packet) => {
					if (packet.cmd === 'connect') {
						socket.write(
							mqttPacket.generate({
								cmd: 'connack',
								returnCode: 0,
								sessionPresent: false,
							}),
						)
					} else if (packet.cmd === 'subscribe') {
						requested.push(
							...packet.subscriptions.map((sub) => sub.topic),
						)
						socket.write(
							mqttPacket.generate({
								cmd: 'suback',
								messageId: packet.messageId,
								granted: packet.subscriptions.map(() => 0),
							}),
						)
					} else if (packet.cmd === 'unsubscribe') {
						requested.push(...packet.unsubscriptions)
					}
				},
				{ reconnectPeriod: 60_000, resubscribe: false },
			)
			await once(client, 'connect')
			client.stream.destroy()
			await once(client, 'close')
			const queued = Promise.allSettled([
				client.subscribeAsync('queued'),
				client.unsubscribeAsync('removed'),
			])
			await client.endAsync()
			const results = await queued
			assert.deepEqual(
				results.map((r) => r.status),
				['rejected', 'rejected'],
			)
			const connected = once(client, 'connect')
			client.reconnect()
			await connected
			await client.subscribeAsync('barrier')
			assert.deepEqual(requested, ['barrier'])
		},
	)
	it(
		'does not send queued requests after end() during an unanswered retry',
		{ timeout: 5000 },
		async (t) => {
			let connects = 0
			let unanswered: () => void
			const retrying = new Promise<void>((resolve) => {
				unanswered = resolve
			})
			const requested: string[] = []
			const client = await rawBroker(
				t,
				(socket, packet) => {
					if (packet.cmd === 'connect') {
						connects++
						// the second connection never gets a CONNACK
						if (connects === 2) {
							unanswered()
						} else {
							socket.write(
								mqttPacket.generate({
									cmd: 'connack',
									returnCode: 0,
									sessionPresent: false,
								}),
							)
						}
					} else if (packet.cmd === 'subscribe') {
						requested.push(
							...packet.subscriptions.map((sub) => sub.topic),
						)
						socket.write(
							mqttPacket.generate({
								cmd: 'suback',
								messageId: packet.messageId,
								granted: packet.subscriptions.map(() => 0),
							}),
						)
					}
				},
				{ reconnectPeriod: 60_000, resubscribe: false },
			)
			await once(client, 'connect')
			client.stream.destroy()
			await once(client, 'close')
			const queued = client.subscribeAsync('queued')
			const rejected = rejects(queued, /Connection closed/)
			client.reconnect()
			await retrying
			await client.endAsync(true)
			await rejected
			const connected = once(client, 'connect')
			client.reconnect()
			await connected
			await client.subscribeAsync('barrier')
			assert.deepEqual(requested, ['barrier'])
		},
	)
	it(
		'sends a queued subscription when end() runs before the CONNACK',
		{ timeout: 5000 },
		async (t) => {
			const subscribed: string[] = []
			const client = await rawBroker(t, (socket, packet) => {
				if (packet.cmd === 'connect') {
					setTimeout(() => {
						socket.write(
							mqttPacket.generate({
								cmd: 'connack',
								returnCode: 0,
								sessionPresent: false,
							}),
						)
					}, 50)
				} else if (packet.cmd === 'subscribe') {
					subscribed.push(
						...packet.subscriptions.map((sub) => sub.topic),
					)
					socket.write(
						mqttPacket.generate({
							cmd: 'suback',
							messageId: packet.messageId,
							granted: [0],
						}),
					)
				}
			})
			let result: string | null | undefined
			client.subscribe('queued', (err) => {
				result = err?.message ?? null
			})
			await client.endAsync()
			assert.strictEqual(result, null)
			assert.deepEqual(subscribed, ['queued'])
		},
	)
	for (const version of [4, 5] as const) {
		for (const resubscribe of [false, true]) {
			for (const failReconnect of [false, true]) {
				it(
					`MQTT ${version}, resubscribe=${resubscribe}, failed retry=${failReconnect}`,
					{ timeout: 5000 },
					async (t) => {
						const {
							client,
							sockets,
							subscriptions,
							unsubscriptions,
						} = await fixture(
							t,
							version,
							resubscribe,
							failReconnect,
						)
						await client.subscribeAsync(['existing', 'remove'])
						const closed = once(client, 'close')
						sockets[0].destroy()
						await closed
						const results: (string | null)[] = []
						client.subscribe('queued', (err) =>
							results.push(err?.message ?? null),
						)
						client.unsubscribe('remove', (err) =>
							results.push(err?.message ?? null),
						)
						if (failReconnect) {
							const failed = once(client, 'close')
							client.reconnect()
							await failed
						}
						const connected = once(client, 'connect')
						client.reconnect()
						await connected
						// This SUBACK follows the queued packets and any resubscriptions.
						await client.subscribeAsync('barrier')
						await immediate()
						assert.deepEqual(
							results,
							[null, null],
							'queued operations must receive their acknowledgements',
						)
						const received = subscriptions
							.filter((sub) => sub.connection === sockets.length)
							.map((sub) => sub.topic)
							.sort()
						assert.deepEqual(
							received,
							resubscribe
								? ['barrier', 'existing', 'queued']
								: ['barrier', 'queued'],
						)
						assert.deepEqual(unsubscriptions, ['remove'])
					},
				)
			}
		}
		it(
			`fails queued requests when MQTT ${version} ends after a failed retry`,
			{ timeout: 5000 },
			async (t) => {
				const { client, sockets } = await fixture(
					t,
					version,
					true,
					true,
				)
				const closed = once(client, 'close')
				sockets[0].destroy()
				await closed
				const queued = client.subscribeAsync('queued')
				const failed = once(client, 'close')
				client.reconnect()
				await failed
				const rejected = rejects(queued, /Connection closed/)
				await client.endAsync()
				await rejected
			},
		)
		it(
			`still fails an in-flight subscription when MQTT ${version} disconnects before SUBACK`,
			{ timeout: 5000 },
			async (t) => {
				const { client } = await fixture(t, version, true, false)
				await rejects(
					client.subscribeAsync('unacknowledged'),
					/Connection closed/,
				)
			},
		)
	}
})
