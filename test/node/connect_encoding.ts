import { it, type TestContext } from 'node:test'
import { once } from 'node:events'
import net, { type AddressInfo } from 'node:net'
import { assert } from 'chai'
import { useFakeTimers } from 'sinon'
import { MqttClient, type IClientOptions } from '../../src'
import { MqttServer } from './server'

async function fixture(
	t: TestContext,
	options: IClientOptions,
	{ dropFirstConnect = false, returnCode = 0 } = {},
) {
	let attempts = 0
	let serverConnects = 0
	const server = new MqttServer((peer) => {
		peer.on('error', () => {})
		peer.on('connect', () => {
			serverConnects++
			if (dropFirstConnect && serverConnects === 1) peer.stream.destroy()
			else peer.connack({ returnCode, sessionPresent: false })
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
				options,
			)
			const errored = once(client, 'error')
			// not once(): it rejects when 'error' fires first
			const closed = new Promise<void>((resolve) => {
				client.once('close', () => resolve())
			})
			client.connect()
			const [error] = await errored
			await closed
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
		const { client, clock, attempts } = await fixture(
			t,
			{},
			{ dropFirstConnect: true },
		)
		const closed = once(client, 'close')
		client.connect()
		await closed
		const connected = once(client, 'connect')
		await clock.tickAsync(10)
		await connected
		assert.equal(attempts(), 2)
	},
)

it(
	'stops retrying when a CONNECT from the reconnect timer is refused',
	{ timeout: 3000 },
	async (t) => {
		const { client, clock, attempts } = await fixture(
			t,
			{},
			{ dropFirstConnect: true },
		)
		const errored = once(client, 'error')
		const dropped = new Promise<void>((resolve) => {
			client.once('close', () => resolve())
		})
		client.connect()
		await dropped
		client.options.keepalive = -1
		await clock.tickAsync(10)
		const [error] = await errored
		assert.equal(error.message, 'Invalid keepalive')
		await clock.tickAsync(100)
		assert.equal(attempts(), 2)
		assert.isFalse(client.reconnecting)
	},
)

it(
	'ends the reconnecting state when a reconnect gets a refused CONNACK',
	{ timeout: 3000 },
	async (t) => {
		const { client, clock, attempts } = await fixture(
			t,
			{},
			{ dropFirstConnect: true, returnCode: 5 },
		)
		const errored = once(client, 'error')
		const dropped = new Promise<void>((resolve) => {
			client.once('close', () => resolve())
		})
		client.connect()
		await dropped
		await clock.tickAsync(10)
		const [error] = await errored
		assert.equal(error.message, 'Connection refused: Not authorized')
		await clock.tickAsync(100)
		assert.equal(attempts(), 2)
		assert.isFalse(client.reconnecting)
	},
)
