import { it, type TestContext } from 'node:test'
import { once } from 'node:events'
import net, { type AddressInfo } from 'node:net'
import { assert } from 'chai'
import { useFakeTimers } from 'sinon'
import type Connection from 'mqtt-connection'
import { MqttClient, type IClientOptions } from '../../src'
import { MqttServer } from './server'

const acceptConnect = (peer: Connection) =>
	peer.connack({ returnCode: 0, sessionPresent: false })

async function fixture(
	t: TestContext,
	{
		options = {} as IClientOptions,
		dropFirstConnect = false,
		reply = acceptConnect,
	} = {},
) {
	let attempts = 0
	let serverConnects = 0
	const server = new MqttServer((peer) => {
		peer.on('error', () => {})
		peer.on('connect', () => {
			serverConnects++
			if (dropFirstConnect && serverConnects === 1) peer.stream.destroy()
			else reply(peer)
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const { port } = server.address() as AddressInfo
	const client = new MqttClient(
		() => {
			attempts++
			return net.connect(port, '127.0.0.1')
		},
		{ manualConnect: true, reconnectPeriod: 10, ...options },
	)
	const clock = useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
	t.after(async () => {
		await client.endAsync(true)
		clock.restore()
		for (const socket of server.connectionList) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})
	return {
		client,
		clock,
		attempts: () => attempts,
		serverConnects: () => serverConnects,
	}
}

/** Not `once()`: it rejects when 'error' fires first. */
const closed = (client: MqttClient) =>
	new Promise<void>((resolve) => {
		client.once('close', () => resolve())
	})

const invalidOptions: {
	options: IClientOptions
	message: string
	repair: IClientOptions
}[] = [
	{
		options: { will: { topic: '', payload: 'hello' } },
		message: 'Invalid will topic',
		repair: { will: { topic: 'valid/topic', payload: 'hello' } },
	},
	{
		options: { will: { topic: 'valid/#', payload: 'hello' } },
		message: 'Invalid will topic',
		repair: { will: { topic: 'valid/topic', payload: 'hello' } },
	},
	{
		options: { will: { topic: 'valid/+', payload: 'hello' } },
		message: 'Invalid will topic',
		repair: { will: { topic: 'valid/topic', payload: 'hello' } },
	},
	{
		options: { will: { topic: 'valid/\0topic', payload: 'hello' } },
		message: 'Invalid will topic',
		repair: { will: { topic: 'valid/topic', payload: 'hello' } },
	},
	{
		options: { keepalive: -1 },
		message: 'Invalid keepalive',
		repair: { keepalive: 0 },
	},
	{
		options: { username: 42 as unknown as string },
		message: 'Invalid username',
		repair: { username: 'valid-user' },
	},
]
for (const { options, message, repair } of invalidOptions) {
	it(
		`stops retrying ${message} and permits an explicit retry after repair`,
		{ timeout: 3000 },
		async (t) => {
			const { client, clock, attempts, serverConnects } = await fixture(
				t,
				{ options },
			)
			const errored = once(client, 'error')
			const closing = closed(client)
			client.connect()
			const [error] = await errored
			await closing
			assert.equal(error.message, message)
			await clock.tickAsync(100)
			assert.equal(attempts(), 1, 'invalid CONNECT must not be retried')
			assert.equal(
				serverConnects(),
				0,
				'invalid CONNECT must not be sent',
			)
			Object.assign(client.options, repair)
			const connected = once(client, 'connect')
			client.reconnect()
			await connected
			assert.equal(attempts(), 2)
		},
	)
}

it(
	'still retries a valid CONNECT after a transport failure',
	{ timeout: 3000 },
	async (t) => {
		const { client, clock, attempts } = await fixture(t, {
			dropFirstConnect: true,
		})
		const closing = closed(client)
		client.connect()
		await closing
		const connected = once(client, 'connect')
		await clock.tickAsync(10)
		await connected
		assert.equal(attempts(), 2)
	},
)

/** CONNACK, MQTT 5: reason code 0x87, serverKeepAlive sent twice ([MQTT-3.2.2.3]) */
const connackRepeatingProperty = Buffer.from([
	0x20, 0x09, 0x00, 0x87, 0x06, 0x13, 0x00, 0x05, 0x13, 0x00, 0x06,
])

const refusedReconnects: {
	name: string
	options?: IClientOptions
	reply?: (peer: Connection) => void
	breakOptions?: (options: IClientOptions) => void
	message: string
}[] = [
	{
		name: 'the encoder refuses the CONNECT',
		breakOptions: (options) => {
			options.keepalive = -1
		},
		message: 'Invalid keepalive',
	},
	{
		name: 'the CONNACK refuses the connection',
		reply: (peer) => peer.connack({ returnCode: 5, sessionPresent: false }),
		message: 'Connection refused: Not authorized',
	},
	{
		name: 'a refusing CONNACK repeats a property',
		options: { protocolVersion: 5 },
		reply: (peer) => peer.stream.write(connackRepeatingProperty),
		message:
			'Protocol error: CONNACK property serverKeepAlive included more than once',
	},
]
for (const {
	name,
	options,
	reply,
	breakOptions,
	message,
} of refusedReconnects) {
	it(
		`ends the reconnecting state when ${name} on a reconnect`,
		{ timeout: 3000 },
		async (t) => {
			const { client, clock, attempts } = await fixture(t, {
				options,
				dropFirstConnect: true,
				reply,
			})
			const errored = once(client, 'error')
			const dropping = closed(client)
			client.connect()
			await dropping
			breakOptions?.(client.options)
			await clock.tickAsync(10)
			const [error] = await errored
			assert.equal(error.message, message)
			await clock.tickAsync(100)
			assert.equal(attempts(), 2)
			assert.isFalse(client.reconnecting)
		},
	)
}
