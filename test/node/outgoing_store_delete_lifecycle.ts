import { assert } from 'chai'
import { describe, it } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import mqtt, { UniqueMessageIdProvider, type MqttClient } from '../../src'
import Store from '../../src/lib/store'
import { MqttServer } from './server'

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

class ScheduledDeleteStore extends Store {
	started: number[] = []
	completed: number[] = []

	constructor(private readonly delays: Record<number, number>) {
		super({ clean: false })
	}

	del(packet: { messageId: number }, cb: any) {
		this.started.push(packet.messageId)
		setTimeout(() => {
			super.del(packet, (err, deletedPacket) => {
				this.completed.push(packet.messageId)
				cb(err, deletedPacket)
			})
		}, this.delays[packet.messageId] ?? 0).unref()
		return this
	}
}

/** Unique provider that records calls whose documented precondition fails. */
class LeaseCheckingProvider extends UniqueMessageIdProvider {
	unexpectedDeallocations: number[] = []
	private occupiedIds = new Set<number>()

	allocate() {
		const id = super.allocate()
		if (id !== null) {
			this.occupiedIds.add(id)
		}
		return id
	}

	register(messageId: number) {
		const registered = super.register(messageId)
		if (registered) {
			this.occupiedIds.add(messageId)
		}
		return registered
	}

	deallocate(messageId: number) {
		if (!this.occupiedIds.delete(messageId)) {
			this.unexpectedDeallocations.push(messageId)
		}
		super.deallocate(messageId)
	}

	clear() {
		this.occupiedIds.clear()
		super.clear()
	}
}

class ThrowOnceDeleteStore extends Store {
	failSyncOnce = true

	constructor() {
		super({ clean: false })
	}

	del(packet: { messageId: number }, cb: any) {
		if (this.failSyncOnce) {
			this.failSyncOnce = false
			throw new Error('simulated synchronous store del failure')
		}
		return super.del(packet, cb)
	}
}

/** Rejects the double-free that custom message id providers may reject. */
class StrictMessageIdProvider extends UniqueMessageIdProvider {
	private occupiedIds = new Set<number>()

	allocate() {
		const id = super.allocate()
		if (id !== null) {
			this.occupiedIds.add(id)
		}
		return id
	}

	register(messageId: number) {
		const registered = super.register(messageId)
		if (registered) {
			this.occupiedIds.add(messageId)
		}
		return registered
	}

	deallocate(messageId: number) {
		assert.isTrue(
			this.occupiedIds.delete(messageId),
			`message id ${messageId} was occupied before deallocation`,
		)
		super.deallocate(messageId)
	}

	clear() {
		this.occupiedIds.clear()
		super.clear()
	}
}

function connectClient(options: Record<string, unknown>) {
	const client: MqttClient = mqtt.connect({
		host: '127.0.0.1',
		reconnectPeriod: 0,
		clean: false,
		...options,
	} as any)
	client.on('error', () => {})
	return client
}

async function until(predicate: () => boolean, timeout = 5000) {
	const deadline = Date.now() + timeout
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error('condition not met in time')
		}
		await delay(5)
	}
}

async function settleEnd(client: MqttClient, timeout = 1000) {
	let timer: NodeJS.Timeout | undefined
	const timedOut = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => resolve('timeout'), timeout)
		timer.unref()
	})
	const ended = new Promise<'ended'>((resolve) => {
		client.end(() => resolve('ended'))
	})
	const result = await Promise.race([ended, timedOut])
	clearTimeout(timer)
	return result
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

describe('outgoing store delete lifecycle', () => {
	for (const useDefaultProvider of [false, true]) {
		it(
			`does not replay a stale snapshot after delete completion (${
				useDefaultProvider ? 'default' : 'strict unique'
			} provider)`,
			{ timeout: 7000 },
			async () => {
				let connections = 0
				const publishes: string[] = []
				let secondPeer: any
				let secondMessageId: number
				const server = new MqttServer((peer) => {
					const connection = ++connections
					peer.on('connect', () =>
						peer.connack({ returnCode: 0, sessionPresent: true }),
					)
					peer.on('publish', (packet) => {
						const topic = packet.topic.toString()
						publishes.push(`${connection}:${topic}`)
						if (connection === 1 && topic === 'a') {
							peer.puback({ messageId: packet.messageId })
							setTimeout(() => peer.stream.destroy(), 10).unref()
						} else if (connection === 2 && topic === 'c') {
							secondPeer = peer
							secondMessageId = packet.messageId
						}
					})
					peer.on('error', () => {})
				})
				let client: MqttClient | undefined
				try {
					server.listen(0, '127.0.0.1')
					await once(server, 'listening')
					const { port } = server.address() as AddressInfo
					const store = new SlowDeleteStore(300)
					client = connectClient({
						port,
						clientId: `snapshot-delete-${useDefaultProvider}`,
						outgoingStore: store,
						reconnectPeriod: 50,
						messageIdProvider: useDefaultProvider
							? undefined
							: new StrictMessageIdProvider(),
					})
					await once(client, 'connect')
					client.publish('c', 'c', { qos: 1 })
					client.publish('a', 'a', { qos: 1 })

					// The second connection snapshots c before a, but a is already
					// acknowledged and its delete completes while c is still unacked.
					await until(
						() =>
							publishes.includes('2:c') &&
							store.pendingDeletes.size === 0,
					)
					assert.isOk(secondPeer)
					secondPeer.puback({ messageId: secondMessageId })
					await until(() => store.pendingDeletes.size > 0)
					await until(() => store.pendingDeletes.size === 0)

					assert.equal(await settleEnd(client), 'ended')
					assert.deepEqual(publishes, ['1:c', '1:a', '2:c'])
				} finally {
					await closeAll(client, server)
				}
			},
		)
	}

	it(
		'iterates over a replay with 9000 deleted entries and remains usable',
		{ timeout: 15000 },
		async () => {
			const count = 9000
			let connections = 0
			let acknowledged = 0
			let replayPublishes = 0
			let firstPeer: any
			const server = new MqttServer((peer) => {
				const connection = ++connections
				peer.on('connect', () =>
					peer.connack({ returnCode: 0, sessionPresent: true }),
				)
				peer.on('publish', (packet) => {
					if (connection === 1) {
						acknowledged++
						firstPeer = peer
					} else {
						replayPublishes++
					}
					peer.puback({ messageId: packet.messageId })
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo
				const store = new SlowDeleteStore(2000)
				client = connectClient({
					port,
					clientId: 'large-delete-replay',
					outgoingStore: store,
					reconnectPeriod: 100,
				})
				await once(client, 'connect')
				for (let i = 0; i < count; i++) {
					client.publish('load/topic', 'x', { qos: 1 })
				}
				await until(
					() =>
						acknowledged === count &&
						store.pendingDeletes.size === count,
				)
				const connected = once(client, 'connect')
				firstPeer.stream.destroy()
				await connected
				assert.equal(replayPublishes, 0)

				// A recursive skip overflows before reaching here; an uncaught
				// overflow also leaves store processing stuck and this never sends.
				const sent = once(client, 'packetsend')
				client.publish('probe/topic', 'ok', { qos: 1 })
				const [packet] = await sent
				assert.equal(packet.topic, 'probe/topic')
			} finally {
				await closeAll(client, server)
			}
		},
	)

	it(
		'rolls back a synchronous delete failure so a later replay can deliver',
		{ timeout: 5000 },
		async () => {
			let connections = 0
			let acknowledge = false
			const publishes: { connection: number; dup: boolean }[] = []
			const server = new MqttServer((peer) => {
				const connection = ++connections
				peer.on('connect', () =>
					peer.connack({ returnCode: 0, sessionPresent: true }),
				)
				peer.on('publish', (packet) => {
					publishes.push({ connection, dup: packet.dup })
					if (acknowledge) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo
				const store = new ThrowOnceDeleteStore()
				client = connectClient({
					port,
					clientId: 'sync-delete-rollback',
					outgoingStore: store,
					messageIdProvider: new StrictMessageIdProvider(),
				})
				await once(client, 'connect')
				const sent = once(client, 'packetsend')
				client.publish('topic', 'payload', { qos: 1 })
				await sent
				const messageId = client.getLastMessageId()
				assert.throws(
					() => client.removeOutgoingMessage(messageId),
					'simulated synchronous store del failure',
				)

				acknowledge = true
				const connected = once(client, 'connect')
				client.reconnect({ outgoingStore: store })
				await connected
				assert.deepEqual(publishes, [
					{ connection: 1, dup: false },
					{ connection: 2, dup: true },
				])
			} finally {
				await closeAll(client, server)
			}
		},
	)

	it(
		'releases a discarded session id after an asynchronous store delete',
		{ timeout: 5000 },
		async () => {
			const server = new MqttServer((peer) => {
				peer.on('connect', () => {
					peer.connack({ reasonCode: 0, sessionPresent: false })
				})
				peer.on('publish', (packet) => {
					peer.puback({ messageId: packet.messageId })
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo
				const store = new ScheduledDeleteStore({ 1: 10 })
				store.put(
					{
						cmd: 'publish',
						topic: 'discarded',
						payload: Buffer.from('old'),
						qos: 1,
						dup: true,
						retain: false,
						messageId: 1,
					},
					() => {},
				)
				client = connectClient({
					port,
					clientId: 'discard-delete-lease',
					outgoingStore: store,
					protocolVersion: 5,
					messageIdProvider: new UniqueMessageIdProvider(),
				})
				await once(client, 'connect')
				client.publish('after-discard', 'new', { qos: 1 })
				assert.equal(
					client.getLastMessageId(),
					1,
					'the discarded id is available for the next publish',
				)
			} finally {
				await closeAll(client, server)
			}
		},
	)

	it(
		'balances a delete completed after store replacement without a stale deallocation',
		{ timeout: 5000 },
		async () => {
			let connections = 0
			const provider = new LeaseCheckingProvider()
			const server = new MqttServer((peer) => {
				const connection = ++connections
				peer.on('connect', () => {
					const acknowledge = () =>
						peer.connack({ returnCode: 0, sessionPresent: true })
					if (connection === 2) {
						setTimeout(acknowledge, 120).unref()
					} else {
						acknowledge()
					}
				})
				peer.on('publish', (packet) => {
					peer.puback({ messageId: packet.messageId })
				})
				peer.on('error', () => {})
			})
			let client: MqttClient | undefined
			try {
				server.listen(0, '127.0.0.1')
				await once(server, 'listening')
				const { port } = server.address() as AddressInfo
				const oldStore = new ScheduledDeleteStore({ 1: 60, 2: 180 })
				client = connectClient({
					port,
					clientId: 'replacement-delete-lease',
					outgoingStore: oldStore,
					messageIdProvider: provider,
				})
				await once(client, 'connect')
				client.publish('old-1', 'one', { qos: 1 })
				client.publish('old-2', 'two', { qos: 1 })
				await until(() => oldStore.started.length === 2)
				server.connectionList.forEach((socket) => socket.destroy())
				await until(() => !client.connected)

				const replacementStore = new Store({ clean: false })
				const connected = once(client, 'connect')
				client.reconnect({ outgoingStore: replacementStore })
				// The first delete finishes after replacement but before the
				// delayed second CONNACK. Its original reservation must be released.
				await until(() => oldStore.completed.includes(1))
				const originalId = provider.allocate()
				assert.equal(originalId, 1)
				provider.deallocate(originalId)

				// CONNACK clears the provider. New requests can allocate and free
				// the same ids before oldStore's second delete completes.
				await connected
				for (const topic of ['new-1', 'new-2']) {
					await new Promise<void>((resolve, reject) => {
						client.publish(topic, 'new', { qos: 1 }, (err) =>
							err ? reject(err) : resolve(),
						)
					})
				}
				await until(() => oldStore.completed.includes(2))
				assert.deepEqual(provider.unexpectedDeallocations, [])
			} finally {
				await closeAll(client, server)
			}
		},
	)
})
