import { assert } from 'chai'
import { describe, it } from 'node:test'
import { MqttServer } from './server'
import getPorts from './helpers/port_list'
import mqtt, { type IClientPublishOptions, type MqttClient } from '../../src'

const ports = getPorts(0)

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
					port: ports.PORTAND402,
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
				// the store replay after a reconnect is where it used to crash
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

	for (const [name, properties] of [
		['contentType', { contentType: overlong }],
		['responseTopic', { responseTopic: overlong }],
		['correlationData', { correlationData: Buffer.alloc(0x10000) }],
		['userProperties', { userProperties: { [overlong]: 'v' } }],
		['userProperties', { userProperties: { k: ['v', overlong] } }],
	] as [string, IClientPublishOptions['properties']][]) {
		it(
			`refuses an MQTT 5 PUBLISH with properties.${name} over 65535 bytes`,
			{ timeout: 5000 },
			async () => {
				const client = mqtt.connect({
					port: ports.PORTAND402,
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
				// the resubscribe after a reconnect is where it used to crash
				await dropConnection(client)
				assert.deepEqual(received, ['connect 0', 'connect 0'])
			} finally {
				await new Promise((resolve) => client.end(true, resolve))
				await close()
			}
		},
	)
})
