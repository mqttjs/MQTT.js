import { assert } from 'chai'
import { describe, it } from 'node:test'
import { MqttServer } from './server'
import getPorts from './helpers/port_list'
import Store from '../../src/lib/store'
import mqtt, { type IClientPublishOptions, type MqttClient } from '../../src'

const ports = getPorts(0)
// nothing listens here: these cases run with the client offline
const NO_BROKER = ports.PORTAND402

// a string or binary field carries a 2 byte length (MQTT 5 1.5.4, 1.5.6)
const maximum = 'x'.repeat(0xffff)
const overlong = 'x'.repeat(0x10000)

const once = <T>(client: MqttClient, event: string) =>
	new Promise<T>((resolve) => {
		client.once(event as any, resolve as any)
	})

const callbackError = (run: (cb: (err?: Error) => void) => void) =>
	new Promise<Error | undefined>((resolve) => {
		run(resolve)
	})

/** A broker that accepts every CONNECT and records what it receives. */
const broker = (port: number) => {
	const received: string[] = []
	const server = new MqttServer((serverClient) => {
		serverClient.on('connect', (packet) => {
			received.push(`connect ${packet.password?.length ?? 0}`)
			serverClient.connack({ returnCode: 0, reasonCode: 0 })
		})
		serverClient.on('publish', (packet) => {
			received.push(`publish ${packet.topic.length}`)
			if (packet.qos > 0) {
				serverClient.puback({ messageId: packet.messageId })
			}
		})
		serverClient.on('disconnect', () => {
			received.push('disconnect')
		})
		serverClient.on('subscribe', (packet) => {
			received.push(`subscribe ${packet.subscriptions[0].topic.length}`)
			serverClient.suback({
				messageId: packet.messageId,
				granted: packet.subscriptions.map(() => 0),
			})
		})
	}).listen(port)
	return {
		received,
		close: () =>
			new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

/** Drops the connection the way a broker or network would. */
const dropConnection = async (client: MqttClient) => {
	const reconnected = once(client, 'connect')
	client.stream.destroy()
	await reconnected
}

describe('field length limits', () => {
	it(
		'refuses a CONNECT whose password changed to over 65535 bytes before a reconnect',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND401)
			const client = mqtt.connect({
				port: ports.PORTAND401,
				username: 'user',
				password: 'secret',
				reconnectPeriod: 100,
			})
			try {
				await once(client, 'connect')
				// what a `transformWsUrl` token refresh does
				client.options.password = Buffer.from(overlong)
				const errored = once<Error>(client, 'error')
				client.stream.destroy()
				const err = await errored
				assert.strictEqual(
					err.message,
					'Connect refused: password must not exceed 65535 bytes',
				)
				assert.deepEqual(received, ['connect 6'])
				// the client keeps retrying and connects once the field fits again
				client.options.password = Buffer.from(maximum)
				await once(client, 'connect')
				assert.deepEqual(received, ['connect 6', 'connect 65535'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	for (const [field, options] of [
		['clientId', { clientId: overlong }],
		['username', { username: overlong }],
		['will.topic', { will: { topic: overlong, payload: 'x' } }],
		[
			'will.payload',
			{ will: { topic: 't', payload: Buffer.alloc(0x10000) } },
		],
		[
			'properties.authenticationData',
			{
				protocolVersion: 5,
				properties: {
					authenticationMethod: 'm',
					authenticationData: Buffer.alloc(0x10000),
				},
			},
		],
		[
			'authPacket.properties.authenticationData',
			{
				protocolVersion: 5,
				properties: { authenticationMethod: 'm' },
				authPacket: {
					properties: {
						authenticationMethod: 'm',
						authenticationData: Buffer.alloc(0x10000),
					},
				},
			},
		],
		[
			'will.properties.userProperties',
			{
				protocolVersion: 5,
				will: {
					topic: 't',
					payload: 'x',
					properties: { userProperties: { k: overlong } },
				},
			},
		],
	] as const) {
		it(
			`refuses a CONNECT with ${field} over 65535 bytes, without writing it`,
			{ timeout: 5000 },
			async () => {
				const client = mqtt.connect({
					port: NO_BROKER,
					reconnectPeriod: 0,
					...(options as any),
				})
				let written = 0
				client.on('packetsend', () => {
					written++
				})
				const err = await once<Error>(client, 'error')
				assert.strictEqual(
					err.message,
					`Connect refused: ${field} must not exceed 65535 bytes`,
				)
				assert.strictEqual(written, 0)
				client.end(true)
			},
		)
	}

	it(
		'refuses a QoS 1 PUBLISH with a topic over 65535 bytes, and never replays it',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				reconnectPeriod: 100,
			})
			try {
				await once(client, 'connect')
				const err = await callbackError((cb) =>
					client.publish(overlong, 'x', { qos: 1 }, cb),
				)
				assert.strictEqual(
					err?.message,
					'Publish refused: topic must not exceed 65535 bytes',
				)
				assert.deepEqual(client.outgoing, {})
				// the store replays what it holds after a reconnect
				await dropConnection(client)
				// '€' is 3 UTF-8 bytes: 21845 of them are exactly the limit
				const limit = '€'.repeat(21845)
				assert.notExists(
					await callbackError((cb) =>
						client.publish(limit, 'x', { qos: 1 }, cb),
					),
				)
				assert.strictEqual(
					(
						await callbackError((cb) =>
							client.publish(`${limit}€`, 'x', { qos: 1 }, cb),
						)
					)?.message,
					'Publish refused: topic must not exceed 65535 bytes',
				)
				assert.deepEqual(received, [
					'connect 0',
					'connect 0',
					'publish 21845',
				])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'refuses an offline QoS 1 PUBLISH with a topic over 65535 bytes instead of storing it',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({ port: ports.PORTAND403 })
			try {
				const err = await callbackError((cb) =>
					client.publish(overlong, 'x', { qos: 1 }, cb),
				)
				assert.strictEqual(
					err?.message,
					'Publish refused: topic must not exceed 65535 bytes',
				)
				await once(client, 'connect')
				assert.deepEqual(client.outgoing, {})
				assert.deepEqual(received, ['connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	for (const [name, label, properties] of [
		['contentType', 'a string', { contentType: overlong }],
		// mqtt-packet writes each element as its own property
		['contentType', 'an array element', { contentType: [overlong] as any }],
		[
			'correlationData',
			'a Buffer',
			{ correlationData: Buffer.alloc(0x10000) },
		],
		['userProperties', 'a key', { userProperties: { [overlong]: 'v' } }],
		[
			'userProperties',
			'an array value',
			{ userProperties: { k: ['v', overlong] } },
		],
		// mqtt-packet writes it as `toString()`: 3 UTF-8 bytes per 0xff byte
		[
			'userProperties',
			'a Buffer value',
			{ userProperties: { k: Buffer.alloc(30000, 0xff) as any } },
		],
	] as [string, string, IClientPublishOptions['properties']][]) {
		it(
			`refuses an MQTT 5 PUBLISH with properties.${name} over 65535 bytes (${label})`,
			{ timeout: 5000 },
			async () => {
				const client = mqtt.connect({
					port: NO_BROKER,
					protocolVersion: 5,
					reconnectPeriod: 0,
				})
				client.on('error', () => {})
				const err = await callbackError((cb) =>
					client.publish('t', 'x', { qos: 1, properties }, cb),
				)
				assert.strictEqual(
					err?.message,
					`Publish refused: properties.${name} must not exceed 65535 bytes`,
				)
				assert.deepEqual(client.outgoing, {})
				client.end(true)
			},
		)
	}

	it(
		'refuses a SUBSCRIBE with a topic over 65535 bytes, and never resubscribes it',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				reconnectPeriod: 100,
			})
			try {
				await once(client, 'connect')
				const err = await callbackError((cb) =>
					client.subscribe(overlong, cb),
				)
				assert.strictEqual(
					err?.message,
					'Subscribe refused: topic must not exceed 65535 bytes',
				)
				assert.deepEqual(client['_resubscribeTopics'], {})
				// a reconnect resubscribes what `_resubscribeTopics` holds
				await dropConnection(client)
				assert.deepEqual(received, ['connect 0', 'connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'refuses an offline UNSUBSCRIBE with a topic over 65535 bytes instead of queueing it',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({ port: ports.PORTAND403 })
			try {
				const err = await callbackError((cb) =>
					client.unsubscribe(overlong, cb),
				)
				assert.strictEqual(
					err?.message,
					'Unsubscribe refused: topic must not exceed 65535 bytes',
				)
				// a queued UNSUBSCRIBE would be sent from the CONNACK handler
				await once(client, 'connect')
				assert.deepEqual(received, ['connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'refuses an MQTT 5 SUBSCRIBE or UNSUBSCRIBE with a user property over 65535 bytes',
		{ timeout: 5000 },
		async () => {
			const client = mqtt.connect({
				port: NO_BROKER,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			client.on('error', () => {})
			const properties = { userProperties: { k: overlong } }
			try {
				assert.strictEqual(
					(
						await callbackError((cb) =>
							client.subscribe('t', { qos: 0, properties }, cb),
						)
					)?.message,
					'Subscribe refused: properties.userProperties must not exceed 65535 bytes',
				)
				assert.deepEqual(client['_resubscribeTopics'], {})
				assert.strictEqual(
					(
						await callbackError((cb) =>
							client.unsubscribe('t', { properties }, cb),
						)
					)?.message,
					'Unsubscribe refused: properties.userProperties must not exceed 65535 bytes',
				)
			} finally {
				client.end(true)
			}
		},
	)

	it(
		'ignores over-long CONNECT and PUBLISH properties on MQTT 3.1.1, which does not encode them',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				properties: { userProperties: { k: overlong } },
				will: {
					topic: 'w',
					payload: Buffer.from('x'),
					qos: 0,
					retain: false,
					properties: { contentType: overlong },
				},
			})
			try {
				await once(client, 'connect')
				assert.notExists(
					await callbackError((cb) =>
						client.publish(
							't',
							'x',
							{ qos: 1, properties: { contentType: overlong } },
							cb,
						),
					),
				)
				assert.deepEqual(received, ['connect 0', 'publish 1'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'drops an over-long PUBLISH already in a persistent store and sends the rest',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			// what a store filled by an older version holds
			const outgoingStore = new Store()
			const put = (packet: any) =>
				new Promise((resolve) => outgoingStore.put(packet, resolve))
			await put({
				cmd: 'publish',
				topic: overlong,
				payload: 'x',
				qos: 1,
				messageId: 1,
			})
			await put({
				cmd: 'publish',
				topic: 'ok',
				payload: 'x',
				qos: 1,
				messageId: 2,
			})
			const client = mqtt.connect({
				port: ports.PORTAND403,
				clean: false,
				clientId: 'replay',
				outgoingStore,
			})
			const acked = new Promise<void>((resolve) => {
				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'puback') resolve()
				})
			})
			try {
				await acked
				assert.deepEqual(received, ['connect 0', 'publish 2'])
				const gone = await new Promise((resolve) => {
					outgoingStore.get({ messageId: 1 } as any, (err) =>
						resolve(err),
					)
				})
				assert.instanceOf(gone, Error)
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'refuses a DISCONNECT with a property over 65535 bytes, and stays connected',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				await once(client, 'connect')
				const err = await callbackError((cb) =>
					client.end({ properties: { reasonString: overlong } }, cb),
				)
				assert.strictEqual(
					err?.message,
					'Disconnect refused: properties.reasonString must not exceed 65535 bytes',
				)
				assert.isTrue(client.connected)
				await new Promise((resolve) =>
					client.end(
						{ properties: { reasonString: maximum } },
						resolve,
					),
				)
				assert.deepEqual(received, ['connect 0', 'disconnect'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'emits the error of a refused DISCONNECT when end() has no callback',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				await once(client, 'connect')
				const errored = once<Error>(client, 'error')
				client.end({ properties: { reasonString: overlong } })
				assert.strictEqual(
					(await errored).message,
					'Disconnect refused: properties.reasonString must not exceed 65535 bytes',
				)
				assert.isTrue(client.connected)
				assert.deepEqual(received, ['connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	for (const [label, protocolVersion, force, packets] of [
		['a forced end()', 5, true, ['connect 0']],
		['an MQTT 3.1.1 end()', 4, false, ['connect 0', 'disconnect']],
	] as const) {
		it(
			`closes on ${label} with a property over 65535 bytes, which is not encoded`,
			{ timeout: 5000 },
			async () => {
				const { received, close } = broker(ports.PORTAND403)
				const client = mqtt.connect({
					port: ports.PORTAND403,
					protocolVersion,
					reconnectPeriod: 0,
				})
				try {
					await once(client, 'connect')
					assert.notExists(
						await callbackError((cb) =>
							client.end(
								force,
								{ properties: { reasonString: overlong } },
								cb,
							),
						),
					)
					assert.isFalse(client.connected)
					assert.deepEqual(received, [...packets])
				} finally {
					await new Promise((resolve) => client.end(true, resolve))
					await close()
				}
			},
		)
	}

	it(
		'closes an offline client on end() with a property over 65535 bytes, as no DISCONNECT is sent',
		{ timeout: 5000 },
		async () => {
			const client = mqtt.connect({
				port: NO_BROKER,
				protocolVersion: 5,
				reconnectPeriod: 50,
			})
			client.on('error', () => {})
			await once(client, 'close')
			assert.notExists(
				await callbackError((cb) =>
					client.end({ properties: { reasonString: overlong } }, cb),
				),
			)
			assert.isTrue(client.disconnecting)
			assert.notExists(client['reconnectTimer'])
		},
	)

	it(
		'refuses an offline end() with a property over 65535 bytes while a publish is in flight, and reconnects',
		{ timeout: 5000 },
		async () => {
			let connections = 0
			const server = new MqttServer((serverClient) => {
				connections++
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
				})
				serverClient.on('publish', (packet) => {
					if (connections === 1) {
						serverClient.stream.destroy()
					} else {
						serverClient.puback({ messageId: packet.messageId })
					}
				})
			}).listen(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 100,
			})
			try {
				await once(client, 'connect')
				const published = callbackError((cb) =>
					client.publish('t', 'x', { qos: 1 }, cb),
				)
				await once(client, 'close')
				const err = await callbackError((cb) =>
					client.end({ properties: { reasonString: overlong } }, cb),
				)
				assert.strictEqual(
					err?.message,
					'Disconnect refused: properties.reasonString must not exceed 65535 bytes',
				)
				assert.notExists(await published)
				assert.strictEqual(connections, 2)
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await new Promise((resolve) => server.close(resolve))
			}
		},
	)

	it(
		'refuses an end() before the CONNACK with a property over 65535 bytes while a subscribe is in flight',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				const subscribed = callbackError((cb) =>
					client.subscribe('t', cb),
				)
				const err = await callbackError((cb) =>
					client.end({ properties: { reasonString: overlong } }, cb),
				)
				assert.strictEqual(
					err?.message,
					'Disconnect refused: properties.reasonString must not exceed 65535 bytes',
				)
				assert.notExists(await subscribed)
				assert.isTrue(client.connected)
				assert.deepEqual(received, ['connect 0', 'subscribe 1'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'connects with an overlong authPacket that is never sent, as no Authentication Method is set',
		{ timeout: 5000 },
		async () => {
			const { received, close } = broker(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 0,
				authPacket: {
					properties: { authenticationData: Buffer.alloc(0x10000) },
				} as any,
			})
			try {
				await once(client, 'connect')
				assert.deepEqual(received, ['connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)

	it(
		'refuses an AUTH from handleAuth with a property over 65535 bytes, without writing it',
		{ timeout: 5000 },
		async () => {
			const server = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.auth({
						reasonCode: 24,
						properties: { authenticationMethod: 'm' },
					})
				})
			}).listen(ports.PORTAND403)
			const client = mqtt.connect({
				port: ports.PORTAND403,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'm' },
			})
			client.handleAuth = (packet, callback) => {
				callback(null, {
					cmd: 'auth',
					reasonCode: 24,
					properties: {
						authenticationMethod: 'm',
						authenticationData: Buffer.alloc(0x10000),
					},
				})
			}
			let written = 0
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'auth') written++
			})
			try {
				const closed = once(client, 'close')
				const err = await once<Error>(client, 'error')
				assert.strictEqual(
					err.message,
					'Auth refused: properties.authenticationData must not exceed 65535 bytes',
				)
				await closed
				assert.strictEqual(written, 0)
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await new Promise((resolve) => server.close(resolve))
			}
		},
	)
})
