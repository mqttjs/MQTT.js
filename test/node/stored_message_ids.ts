import { it } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import mqtt, { Store, UniqueMessageIdProvider } from '../../src'
import type { IPublishPacket } from '../../src'
import { MqttServer } from './server'

it(
	'does not reuse the id of a stored publish that was not resent yet',
	{ timeout: 5000 },
	async (t) => {
		const outgoingStore = new Store({ clean: false })
		const put = outgoingStore.put.bind(outgoingStore)
		outgoingStore.put = (packet, cb) => {
			setTimeout(() => put(packet, cb), 60)
			return outgoingStore
		}

		let connections = 0
		let thirdPeer: any
		const received: IPublishPacket[] = []
		let thirdConnected: () => void
		const onThirdConnect = new Promise<void>((resolve) => {
			thirdConnected = resolve
		})

		const server = new MqttServer((peer) => {
			const connection = ++connections
			peer.on('error', () => {})
			peer.on('connect', () => {
				if (connection === 3) {
					// the CONNACK waits until C is stored
					thirdPeer = peer
					thirdConnected()
					return
				}
				peer.connack({
					returnCode: 0,
					sessionPresent: connection > 1,
				})
			})
			peer.on('publish', (packet) => {
				if (connection === 1) {
					if (packet.payload.toString() === 'B') peer.destroy()
				} else if (connection === 2) {
					// A is resent and B is still waiting behind it
					client.reconnect({ outgoingStore })
					peer.destroy()
				} else {
					received.push(packet)
					peer.puback({ messageId: packet.messageId })
				}
			})
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')

		const client: mqtt.MqttClient = mqtt.connect({
			host: '127.0.0.1',
			port: (server.address() as AddressInfo).port,
			clientId: 'stored-ids',
			clean: false,
			reconnectPeriod: 50,
			outgoingStore,
			messageIdProvider: new UniqueMessageIdProvider(),
		})
		t.after(async () => {
			await client.endAsync(true)
			for (const socket of server.connectionList) socket.destroy()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		})

		await new Promise<void>((resolve) =>
			client.once('connect', () => resolve()),
		)
		client.publish('t', 'A', { qos: 1 })
		client.publish('t', 'B', { qos: 1 })
		const idOfB = client.getLastMessageId()

		await onThirdConnect
		let sentC: Promise<unknown>
		await new Promise<void>((cbStorePut) => {
			sentC = new Promise<void>((resolve, reject) => {
				client.publish('t', 'C', { qos: 1, cbStorePut }, (err) =>
					err ? reject(err) : resolve(),
				)
			})
		})
		const idOfC = client.getLastMessageId()
		thirdPeer.connack({ returnCode: 0, sessionPresent: true })
		await sentC

		assert.notStrictEqual(idOfC, idOfB)
		assert.deepEqual(
			received.map((packet) => packet.payload.toString()),
			['A', 'B', 'C'],
		)
		// an acked id is free again
		assert.strictEqual(client['_storedMessageIds'].size, 0)
	},
)

it(
	'frees the id of a stored publish when the session is lost',
	{ timeout: 5000 },
	async (t) => {
		let connections = 0
		const server = new MqttServer((peer) => {
			const connection = ++connections
			peer.on('error', () => {})
			peer.on('connect', () =>
				peer.connack({ reasonCode: 0, sessionPresent: false }),
			)
			peer.on('publish', () => {
				if (connection === 1) peer.destroy()
			})
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')

		const client = mqtt.connect({
			host: '127.0.0.1',
			port: (server.address() as AddressInfo).port,
			protocolVersion: 5,
			clientId: 'stored-ids-lost',
			clean: false,
			reconnectPeriod: 50,
		})
		t.after(async () => {
			await client.endAsync(true)
			for (const socket of server.connectionList) socket.destroy()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		})

		await new Promise<void>((resolve) =>
			client.once('connect', () => resolve()),
		)
		let error: Error | undefined
		try {
			await client.publishAsync('t', 'A', { qos: 1 })
		} catch (err) {
			error = err as Error
		}

		assert.match(error?.message, /^Session lost/)
		assert.strictEqual(client['_storedMessageIds'].size, 0)
	},
)
