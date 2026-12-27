import { assert } from 'chai'
import { describe, it } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import mqtt, { UniqueMessageIdProvider, type MqttClient } from '../../src'
import Store from '../../src/lib/store'
import { MqttServer } from './server'

/**
 * A store whose `del` calls back `delMs` later, so the entry stays in the
 * store for a while after the client has been acknowledged.
 */
class SlowDeleteStore extends Store {
	pendingDeletes = new Set<number>()

	constructor(private readonly delMs: number) {
		super({ clean: false })
	}

	del(packet: { messageId: number }, cb: any) {
		this.pendingDeletes.add(packet.messageId)
		setTimeout(() => {
			super.del(packet, (err, deletedPacket) => {
				this.pendingDeletes.delete(packet.messageId)
				cb(err, deletedPacket)
			})
		}, this.delMs).unref()
		return this
	}
}

async function until(predicate: () => boolean, timeout = 2000) {
	const deadline = Date.now() + timeout
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error('condition not met in time')
		}
		await delay(10)
	}
}

function connectClient(options: Record<string, unknown>) {
	const client: MqttClient = mqtt.connect({
		host: '127.0.0.1',
		reconnectPeriod: 0,
		clean: false,
		messageIdProvider: new UniqueMessageIdProvider(),
		...options,
	} as any)
	client.on('error', () => {})
	return client
}

async function closeAll(client: MqttClient | undefined, server: MqttServer) {
	client?.stream?.destroy()
	server.connectionList.forEach((socket) => socket.destroy())
	if (client) {
		await new Promise<void>((resolve) => {
			client.end(true, () => resolve())
		})
	}
	if (server.listening) {
		server.close()
	}
}

describe('message ids while the outgoing store delete is pending', () => {
	for (const { title, useDefaultProvider, checkEnd } of [
		{
			title: 'does not resend an acknowledged message before its store delete finishes',
			useDefaultProvider: false,
			checkEnd: false,
		},
		{
			title: 'does not strand outgoing state that blocks end() with the default id provider',
			useDefaultProvider: true,
			checkEnd: true,
		},
	]) {
		it(title, { timeout: 5000 }, async () => {
			let connections = 0
			const publishes: { connection: number; dup: boolean }[] = []
			let replayObserved: () => void = () => {}
			const replayed = new Promise<void>((resolve) => {
				replayObserved = resolve
			})
			const server = new MqttServer((peer) => {
				const connection = ++connections
				peer.on('connect', () =>
					peer.connack({ returnCode: 0, sessionPresent: true }),
				)
				peer.on('publish', (packet) => {
					publishes.push({ connection, dup: packet.dup })
					if (connection === 2) {
						replayObserved()
					}
					if (connection === 1) {
						peer.puback({ messageId: packet.messageId })
						// the connection drops before the store's `del` calls back
						setTimeout(() => peer.stream.destroy(), 10)
					}
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo

				const store = new SlowDeleteStore(200)
				client = connectClient({
					port,
					clientId: 'slow-store-delete',
					outgoingStore: store,
					messageIdProvider: useDefaultProvider
						? undefined
						: new UniqueMessageIdProvider(),
				})
				const closed = once(client, 'close')
				await once(client, 'connect')
				client.publish('t', 'm', { qos: 1 })
				await closed

				// acknowledged, and the store is still deleting the entry
				assert.isAbove(store.pendingDeletes.size, 0)

				const connected = once(client, 'connect')
				client.reconnect({ outgoingStore: store })
				// The fix completes the second connection without a resend; main
				// exposes its stale resend instead. Neither outcome depends on timing.
				await Promise.race([connected, replayed])
				if (!checkEnd) {
					assert.deepEqual(
						publishes.map((p) => `${p.connection}:${p.dup}`),
						['1:false'],
						'the acknowledged message was not sent again',
					)
					return
				}

				// let the store finish deleting, then drop the connection
				// before any ack of a resent message
				await until(() => store.pendingDeletes.size === 0)
				const closedAgain = once(client, 'close')
				server.connectionList.forEach((socket) => socket.destroy())
				await closedAgain

				// the store is empty and nothing is pending: end() must call back
				const connectedAgain = once(client, 'connect')
				client.reconnect({ outgoingStore: store })
				await connectedAgain
				const pendingBeforeEnd = Object.keys(client.outgoing)
				const ended = await Promise.race([
					new Promise<unknown>((resolve) =>
						client.end((err) => resolve(err)),
					),
					delay(1000, 'timeout', { ref: false }),
				])
				assert.notEqual(ended, 'timeout', 'end() called back')
				assert.deepEqual(pendingBeforeEnd, [], 'no pending outgoing')
			} finally {
				await closeAll(client, server)
			}
		})
	}

	it(
		'does not reuse a message id while its store delete is pending',
		{ timeout: 5000 },
		async () => {
			let dropAfterConnack = false
			const topics: Record<number, string> = {}
			let oldCompleted: () => void
			const oldDone = new Promise<void>((resolve) => {
				oldCompleted = resolve
			})
			const server = new MqttServer((peer) => {
				peer.on('connect', () => {
					peer.connack({ returnCode: 0, sessionPresent: true })
					if (dropAfterConnack) {
						dropAfterConnack = false
						// the connection drops before the replay is done
						setTimeout(() => peer.stream.destroy(), 40)
					}
				})
				peer.on('publish', (packet) => {
					topics[packet.messageId] = packet.topic.toString()
					if (packet.qos === 2) {
						peer.pubrec({ messageId: packet.messageId })
					} else if (packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('pubrel', (packet) => {
					peer.pubcomp({ messageId: packet.messageId })
					if (topics[packet.messageId] === 'old') {
						oldCompleted()
					}
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo

				const store = new SlowDeleteStore(400)
				client = connectClient({
					port,
					clientId: 'slow-store-delete-id',
					outgoingStore: store,
				})
				const closed = once(client, 'close')
				await once(client, 'connect')
				client.publish('fill', 'fill', { qos: 2 })
				client.publish('old', 'old', { qos: 2 })
				await oldDone
				const fillId = Object.keys(topics).find(
					(id) => topics[Number(id)] === 'fill',
				)
				const oldId = Object.keys(topics).find(
					(id) => topics[Number(id)] === 'old',
				)
				// let the client process the PUBCOMP before the connection goes
				await delay(10)
				server.connectionList.forEach((socket) => socket.destroy())
				await closed

				dropAfterConnack = true
				const closedAgain = once(client, 'close')
				client.reconnect({ outgoingStore: store })
				await closedAgain

				// while offline, with both acknowledged ids still in the store
				assert.isAbove(store.pendingDeletes.size, 0)
				client.publish('new', 'new', { qos: 2 })
				const newId = client.getLastMessageId()
				assert.notInclude(
					[fillId, oldId].map(Number),
					newId,
					'message id reused while the store still holds it',
				)
			} finally {
				await closeAll(client, server)
			}
		},
	)

	it(
		'does not skip an unacknowledged packet in a replacement store',
		{ timeout: 5000 },
		async () => {
			let connections = 0
			const publishes: string[] = []
			const server = new MqttServer((peer) => {
				const connection = ++connections
				peer.on('connect', () =>
					peer.connack({ returnCode: 0, sessionPresent: true }),
				)
				peer.on('publish', (packet) => {
					publishes.push(`${connection}:${packet.topic}`)
					peer.puback({ messageId: packet.messageId })
					if (connection === 1) {
						setTimeout(() => peer.stream.destroy(), 10)
					}
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo

				const oldStore = new SlowDeleteStore(200)
				client = connectClient({
					port,
					clientId: 'replacement-store-delete',
					outgoingStore: oldStore,
				})
				const closed = once(client, 'close')
				await once(client, 'connect')
				client.publish('old', 'old', { qos: 1 })
				const messageId = client.getLastMessageId()
				await closed
				assert.isAbove(oldStore.pendingDeletes.size, 0)

				const replacementStore = new Store({ clean: false })
				replacementStore.put(
					{
						cmd: 'publish',
						topic: 'replacement',
						payload: Buffer.from('new'),
						qos: 1,
						dup: true,
						retain: false,
						messageId,
					},
					() => {},
				)
				const connected = once(client, 'connect')
				client.reconnect({ outgoingStore: replacementStore })
				await connected
				await delay(50)

				assert.deepEqual(publishes, ['1:old', '2:replacement'])
			} finally {
				await closeAll(client, server)
			}
		},
	)
})
