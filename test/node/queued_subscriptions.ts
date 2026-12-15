import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import { rejects } from 'node:assert/strict'
import net, { type AddressInfo } from 'node:net'
import { setImmediate as immediate } from 'node:timers/promises'
import mqttPacket from 'mqtt-packet'
import { assert } from 'chai'
import { MqttClient } from '../../src'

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

describe('subscriptions queued while offline', () => {
	it(
		'fails a queued subscription when no reconnect will follow',
		{ timeout: 5000 },
		async (t) => {
			const server = net.createServer((socket) => socket.destroy())
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const client = new MqttClient(
				() =>
					net.connect(
						(server.address() as AddressInfo).port,
						'127.0.0.1',
					),
				{ reconnectPeriod: 0 },
			)
			client.on('error', () => {})
			t.after(async () => {
				await client.endAsync(true)
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})
			await rejects(client.subscribeAsync('queued'), /Connection closed/)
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
				await client.endAsync()
				await rejects(queued, /Connection closed/)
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
