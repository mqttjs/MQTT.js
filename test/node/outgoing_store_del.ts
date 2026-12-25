import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import type { IPublishPacket, Packet } from 'mqtt-packet'
import mqtt, {
	Store,
	UniqueMessageIdProvider,
	type MqttClient,
	type PacketCallback,
} from '../../src'
import { MqttServer } from './server'

/**
 * A `clean: false` store whose `del()` calls stay pending until released.
 * Optionally serializes `put()` behind pending `del()` calls (as a
 * single-writer persistent store does).
 */
class DeferredDelStore extends Store {
	public pendingDels: { messageId: number; finish: () => void }[] = []

	public delCalls: number[] = []

	public holdDels = true

	private serializePuts: boolean

	private queuedOps: (() => void)[] = []

	private waitResolvers: (() => void)[] = []

	constructor(opts?: { serializePuts?: boolean }) {
		super({ clean: false })
		this.serializePuts = Boolean(opts?.serializePuts)
	}

	put(packet: Packet, cb: (err?: Error) => void) {
		if (this.serializePuts && this.pendingDels.length > 0) {
			this.queuedOps.push(() => {
				super.put(packet, cb)
			})
			return this
		}
		return super.put(packet, cb)
	}

	del(packet: Pick<Packet, 'messageId'>, cb: PacketCallback) {
		this.delCalls.push(packet.messageId)
		if (!this.holdDels) {
			return super.del(packet, cb)
		}
		this.pendingDels.push({
			messageId: packet.messageId,
			finish: () => {
				super.del(packet, cb)
				if (this.pendingDels.length === 0) {
					const ops = this.queuedOps.splice(0)
					for (const op of ops) op()
				}
			},
		})
		const resolvers = this.waitResolvers.splice(0)
		for (const resolve of resolvers) resolve()
		return this
	}

	async waitForPendingDels(count: number) {
		while (this.pendingDels.length < count) {
			await new Promise<void>((resolve) => {
				this.waitResolvers.push(resolve)
			})
		}
	}

	releaseAll() {
		const pending = this.pendingDels.splice(0)
		for (const item of pending) item.finish()
	}
}

function waitConnect(client: MqttClient) {
	return new Promise<void>((resolve) => {
		client.once('connect', () => resolve())
	})
}

function waitClose(client: MqttClient) {
	return new Promise<void>((resolve) => {
		client.once('close', () => resolve())
	})
}

describe('pending outgoingStore.del', () => {
	it(
		'does not reuse a message id or replay PUBREL while its store del is pending (#2173 item 1)',
		{ timeout: 5000 },
		async (t: TestContext) => {
			let connCount = 0
			const receivedPublishes: { topic: string; messageId: number }[] = []
			const receivedPubrels: { conn: number; messageId: number }[] = []
			const peers: any[] = []

			let onConn2DropReady: (() => void) | null = null
			const conn2DropReady = new Promise<void>((resolve) => {
				onConn2DropReady = resolve
			})

			const server = new MqttServer((peer) => {
				const conn = ++connCount
				peers.push(peer)
				peer.on('connect', () => {
					peer.connack({
						returnCode: 0,
						sessionPresent: conn > 1,
					})
				})
				peer.on('publish', (packet: IPublishPacket) => {
					receivedPublishes.push({
						topic: packet.topic,
						messageId: packet.messageId,
					})
					if (packet.qos === 2) {
						peer.pubrec({ messageId: packet.messageId })
					}
				})
				peer.on('pubrel', (packet) => {
					receivedPubrels.push({ conn, messageId: packet.messageId })
					if (conn === 2) {
						// on unpatched main, replay sends fill's PUBREL and blocks on it
						onConn2DropReady?.()
						return
					}
					peer.pubcomp({ messageId: packet.messageId })
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore({ serializePuts: true })
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-qos2',
				reconnectPeriod: 0,
				messageIdProvider: new UniqueMessageIdProvider(),
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			const results: Record<string, Error | null | undefined> = {}
			client.publish('fill', '1', { qos: 2 }, (err) => {
				results.fill = err ?? null
			})
			const fillId = client.getLastMessageId()
			client.publish('old', '2', { qos: 2 }, (err) => {
				results.old = err ?? null
			})
			const oldId = client.getLastMessageId()

			// Broker completed both QoS 2 flows, but both store `del`s are still pending
			await store.waitForPendingDels(2)

			// Connection 1 drops
			const closed1 = waitClose(client)
			peers[0].stream.destroy()
			await closed1

			// Connection 2 connects (CONNACK clears messageIdProvider), then drops
			const conn2Connected = waitConnect(client)
			client.connect()
			await Promise.race([conn2Connected, conn2DropReady])
			const closed2 = waitClose(client)
			peers[1].stream.destroy()
			await closed2

			// While offline, publish `new1` at QoS 2
			let new1Done = false
			const new1Promise = new Promise<Error | undefined>((resolve) => {
				client.publish('new1', '3', { qos: 2 }, (err) => {
					new1Done = true
					resolve(err)
				})
			})
			const new1Id = client.getLastMessageId()

			assert.notEqual(
				new1Id,
				fillId,
				'new1 must not reuse fill messageId while its del is pending',
			)
			assert.notEqual(
				new1Id,
				oldId,
				'new1 must not reuse old messageId while its del is pending',
			)

			// Connection 3 connects while `del`s are still pending:
			// neither `fill` nor `old` PUBREL may be replayed, and `new1` must not
			// complete before the broker actually receives `new1`.
			const conn3Connected = waitConnect(client)
			client.connect()
			await conn3Connected

			assert.deepEqual(
				receivedPubrels.filter((r) => r.conn >= 2),
				[],
				'already-acked PUBRELs must not be replayed on reconnect',
			)
			assert.isFalse(
				new1Done,
				'new1 must not complete before being delivered to the broker',
			)

			// Release pending `del`s (which also flushes `new1`'s serialized `put`)
			store.holdDels = false
			store.releaseAll()
			assert.isNull(results.fill)
			assert.isNull(results.old)

			// Reconnect once more so the stored `new1` is delivered and completed
			const closed3 = waitClose(client)
			peers[2].stream.destroy()
			await closed3
			client.connect()

			const new1Err = await new1Promise
			assert.ifError(new1Err)
			assert.isTrue(
				receivedPublishes.some(
					(p) => p.topic === 'new1' && p.messageId === new1Id,
				),
				'broker must receive new1 with its own unused messageId',
			)
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'does not replay an acked QoS 1 publish or hang a later graceful end() (#2173 comment)',
		{ timeout: 5000 },
		async (t: TestContext) => {
			let connCount = 0
			let publishCount = 0
			const peers: any[] = []

			const server = new MqttServer((peer) => {
				const conn = ++connCount
				peers.push(peer)
				peer.on('connect', () => {
					peer.connack({
						returnCode: 0,
						sessionPresent: conn > 1,
					})
				})
				peer.on('publish', (packet: IPublishPacket) => {
					publishCount++
					// Ack only on connection 1; connection 2 drops before acking any resend
					if (conn === 1 && packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('disconnect', () => {
					peer.stream.end()
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-qos1-end',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			let pubCallbackCalls = 0
			let pubErr: Error | undefined
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				pubCallbackCalls++
				pubErr = err
			})

			// Broker acked m1, but store `del` is still pending
			await store.waitForPendingDels(1)
			assert.equal(publishCount, 1)

			// Connection 1 drops while `del` is still pending
			const closed1 = waitClose(client)
			peers[0].stream.destroy()
			await closed1

			// Connection 2 connects while `del` is still pending
			let conn2Resent = false
			const conn2ReplayDone = new Promise<void>((resolve) => {
				const onConnect = () => {
					client.removeListener('packetsend', onPacketSend)
					resolve()
				}
				const onPacketSend = (pkt: Packet) => {
					if (pkt.cmd === 'publish') {
						conn2Resent = true
						client.removeListener('connect', onConnect)
						client.removeListener('packetsend', onPacketSend)
						resolve()
					}
				}
				client.once('connect', onConnect)
				client.on('packetsend', onPacketSend)
			})
			client.connect()
			await conn2ReplayDone

			// Now the pending `del` finishes and removes m1 from the store
			store.holdDels = false
			store.releaseAll()

			// Connection 2 drops before any ack on connection 2
			const closed2 = waitClose(client)
			peers[1].stream.destroy()
			await closed2

			// Connection 3 connects with an empty store
			const conn3Connected = waitConnect(client)
			client.connect()
			await conn3Connected

			// Graceful end() must finish promptly (on unpatched main it hangs waiting on a ghost outgoing entry)
			await Promise.race([
				client.endAsync(),
				new Promise<never>((_, reject) => {
					setTimeout(
						() =>
							reject(
								new Error(
									'graceful end() hung with empty store',
								),
							),
						500,
					)
				}),
			])

			assert.isFalse(
				conn2Resent,
				'already-acked publish must not be replayed on connection 2',
			)
			assert.equal(publishCount, 1)
			assert.equal(pubCallbackCalls, 1)
			assert.ifError(pubErr)
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'waits for a pending store del before finishing a graceful end()',
		{ timeout: 5000 },
		async (t: TestContext) => {
			const server = new MqttServer((peer) => {
				peer.on('connect', () => {
					peer.connack({ returnCode: 0, sessionPresent: false })
				})
				peer.on('publish', (packet: IPublishPacket) => {
					if (packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('disconnect', () => {
					peer.stream.end()
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			let storeClosedBeforeDel = false
			const origClose = store.close.bind(store)
			store.close = (cb) => {
				if (store.pendingDels.length > 0) {
					storeClosedBeforeDel = true
				}
				origClose(cb)
			}

			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-graceful-end',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			let outgoingEmptyCount = 0
			client.on('outgoingEmpty', () => {
				outgoingEmptyCount++
			})

			let pubDone = false
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				assert.ifError(err)
				pubDone = true
			})
			await store.waitForPendingDels(1)

			let ended = false
			const endPromise = client.endAsync().then(() => {
				ended = true
			})
			// Give enough time for an immediate finish() + nextTick(closeStores) to run
			await new Promise((resolve) => setTimeout(resolve, 40))
			assert.isFalse(
				ended,
				'graceful end() must wait for the pending store del',
			)
			assert.isFalse(
				storeClosedBeforeDel,
				'store must not be closed while a del is still pending',
			)

			store.holdDels = false
			store.releaseAll()

			await endPromise
			assert.isTrue(pubDone)
			assert.isFalse(storeClosedBeforeDel)
			assert.equal(
				outgoingEmptyCount,
				1,
				'outgoingEmpty must be emitted once',
			)
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'ignores duplicate acks and removeOutgoingMessage while del is pending',
		{ timeout: 5000 },
		async (t: TestContext) => {
			let serverPeer: any
			const server = new MqttServer((peer) => {
				serverPeer = peer
				peer.on('connect', () => {
					peer.connack({ returnCode: 0, sessionPresent: false })
				})
				peer.on('publish', (packet: IPublishPacket) => {
					if (packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-dup-ack',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			const errors: Error[] = []
			client.on('error', (err) => errors.push(err))

			const calls: (Error | undefined)[] = []
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				calls.push(err)
			})
			const msgId = client.getLastMessageId()
			await store.waitForPendingDels(1)

			// Duplicate PUBACK from broker + removeOutgoingMessage while `del` is in flight
			serverPeer.puback({ messageId: msgId })
			client.removeOutgoingMessage(msgId)
			await new Promise((resolve) => setTimeout(resolve, 20))

			store.holdDels = false
			store.releaseAll()

			assert.deepEqual(store.delCalls, [msgId])
			assert.deepEqual(calls, [null])
			assert.deepEqual(errors, [])
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'does not discard an already-acked publish as Session lost on MQTT 5 reconnect while del is pending',
		{ timeout: 5000 },
		async (t: TestContext) => {
			const peers: any[] = []
			const server = new MqttServer((peer) => {
				peers.push(peer)
				peer.on('connect', () => {
					// Always report Session Present 0
					peer.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
				})
				peer.on('publish', (packet: IPublishPacket) => {
					if (packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				protocolVersion: 5,
				clean: false,
				clientId: 'pending-del-v5-session-lost',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			const calls: (Error | undefined)[] = []
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				calls.push(err)
			})
			const msgId = client.getLastMessageId()
			await store.waitForPendingDels(1)

			// Reconnect with Session Present 0 while `del` is still pending
			const closed1 = waitClose(client)
			peers[0].stream.destroy()
			await closed1

			const conn2Connected = waitConnect(client)
			client.connect()
			await Promise.race([conn2Connected, store.waitForPendingDels(2)])

			store.holdDels = false
			store.releaseAll()

			assert.deepEqual(
				store.delCalls,
				[msgId],
				'must not call del a second time via _discardOutgoingSessionPacket',
			)
			assert.deepEqual(
				calls,
				[null],
				'publish must complete with success, not Session lost',
			)
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'does not fail an already-acked publish callback when graceful end() runs offline while del is pending',
		{ timeout: 5000 },
		async (t: TestContext) => {
			let serverPeer: any
			const server = new MqttServer((peer) => {
				serverPeer = peer
				peer.on('connect', () => {
					peer.connack({ returnCode: 0, sessionPresent: false })
				})
				peer.on('publish', (packet: IPublishPacket) => {
					if (packet.qos === 1) {
						peer.puback({ messageId: packet.messageId })
					}
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-offline-end',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			const calls: (Error | undefined)[] = []
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				calls.push(err)
			})
			await store.waitForPendingDels(1)

			// Drop connection so client is offline, then call graceful end()
			const closed = waitClose(client)
			serverPeer.stream.destroy()
			await closed

			let outgoingEmptyAfterEnd = 0
			await client.endAsync()
			client.on('outgoingEmpty', () => {
				outgoingEmptyAfterEnd++
			})

			// Callback must not have been settled with "client disconnected..."
			assert.deepEqual(calls, [])

			store.holdDels = false
			store.releaseAll()

			assert.deepEqual(calls, [null])
			assert.equal(outgoingEmptyAfterEnd, 0)
			assert.deepEqual(client.outgoing, {})
		},
	)

	it(
		'ignores a late PUBACK and skips replay while removeOutgoingMessage del is pending',
		{ timeout: 5000 },
		async (t: TestContext) => {
			let publishCount = 0
			const peers: any[] = []
			const server = new MqttServer((peer) => {
				peers.push(peer)
				peer.on('connect', () => {
					peer.connack({
						returnCode: 0,
						sessionPresent: peers.length > 1,
					})
				})
				peer.on('publish', () => {
					publishCount++
				})
				peer.on('error', () => {})
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const { port } = server.address() as AddressInfo

			const store = new DeferredDelStore()
			const client = mqtt.connect({
				host: '127.0.0.1',
				port,
				clean: false,
				clientId: 'pending-del-remove-outgoing',
				reconnectPeriod: 0,
				outgoingStore: store,
			})
			t.after(async () => {
				store.holdDels = false
				store.releaseAll()
				await client.endAsync(true)
				for (const socket of server.connectionList) socket.destroy()
				await new Promise<void>((resolve) =>
					server.close(() => resolve()),
				)
			})

			await waitConnect(client)

			const calls: (Error | undefined)[] = []
			client.publish('t', 'm1', { qos: 1 }, (err) => {
				calls.push(err)
			})
			const msgId = client.getLastMessageId()
			// Wait until server actually received the initial publish
			while (publishCount < 1) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}

			client.removeOutgoingMessage(msgId)
			await store.waitForPendingDels(1)

			// Calling removeOutgoingMessage again or receiving a late PUBACK must be ignored
			client.removeOutgoingMessage(msgId)
			peers[0].puback({ messageId: msgId })

			// Reconnect while `del` is still pending must not replay the removed publish
			const closed1 = waitClose(client)
			peers[0].stream.destroy()
			await closed1

			const conn2Connected = waitConnect(client)
			client.connect()
			await conn2Connected

			store.holdDels = false
			store.releaseAll()

			assert.equal(publishCount, 1)
			assert.deepEqual(store.delCalls, [msgId])
			assert.lengthOf(calls, 1)
			assert.equal(calls[0]?.message, 'Message removed')
			assert.deepEqual(client.outgoing, {})
		},
	)
})
