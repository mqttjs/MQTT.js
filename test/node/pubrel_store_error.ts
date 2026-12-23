import { describe, it, type TestContext } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { assert } from 'chai'
import mqtt, {
	type DoneCallback,
	type IClientOptions,
	type MqttClient,
	Store,
} from '../../src'
import { MqttServer } from './server'

type Peer = Parameters<ConstructorParameters<typeof MqttServer>[0]>[0]

/** Refuses every PUBREL, as a store on a full disk does. */
class RefusingStore extends Store {
	put(...args: Parameters<Store['put']>) {
		const [packet, cb] = args
		if (packet.cmd === 'pubrel') {
			this.refuse(cb)
			return this
		}
		return super.put(packet, cb)
	}

	refuse(cb: DoneCallback) {
		cb(new Error('disk full'))
	}
}

interface Options extends IClientOptions {
	sessionPresent?: boolean
	/** Runs for every packet; the default answers QoS 2 to the end. */
	onPacket?: (peer: Peer, cmd: string, messageId: number) => void
}

const answer = (peer: Peer, cmd: string, messageId: number) => {
	if (cmd === 'publish') peer.pubrec({ messageId })
	else peer.pubcomp({ messageId })
}

/** Connects to a server that records the QoS 2 packets of each connection. */
async function fixture(t: TestContext, options: Options = {}) {
	const { sessionPresent, onPacket = answer, ...clientOptions } = options
	const connections: string[][] = []
	const server = new MqttServer((peer) => {
		const packets: string[] = []
		peer.on('connect', () => {
			connections.push(packets)
			peer.connack({
				returnCode: 0,
				reasonCode: 0,
				sessionPresent: !!sessionPresent && connections.length > 1,
			})
		})
		for (const cmd of ['publish', 'pubrel'] as const) {
			peer.on(cmd, ({ messageId }: { messageId?: number }) => {
				packets.push(cmd)
				onPacket(peer, cmd, messageId)
			})
		}
		peer.on('disconnect', () => peer.stream.end())
		peer.on('error', () => {})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')

	const client = mqtt.connect({
		host: '127.0.0.1',
		port: (server.address() as AddressInfo).port,
		clientId: 'pubrel-store-error',
		reconnectPeriod: 10,
		outgoingStore: new RefusingStore({ clean: false }),
		...clientOptions,
	})
	const errors: string[] = []
	client.on('error', (err) => errors.push(err.message))
	t.after(async () => {
		await client.endAsync(true)
		for (const socket of server.connectionList) socket.destroy()
		server.close()
	})
	return { client, connections, errors }
}

function publish(client: MqttClient) {
	return new Promise<Error | null>((resolve) => {
		client.publish('topic', 'message', { qos: 2 }, (err) => resolve(err))
	})
}

// `events.once` does not accept a typed emitter, and rejects on `error`
function connected(client: MqttClient) {
	return new Promise<void>((resolve) => {
		client.once('connect', () => resolve())
	})
}

function stored(client: MqttClient) {
	return client.outgoingStore.createStream().toArray()
}

describe('a PUBREL the outgoing store refuses', () => {
	for (const protocolVersion of [4, 5] as const) {
		const opts = { timeout: 5000 }

		it(
			`is sent and the store error is emitted (MQTT ${protocolVersion})`,
			opts,
			async (t) => {
				const { client, connections, errors } = await fixture(t, {
					protocolVersion,
				})
				assert.notExists(await publish(client))
				assert.deepEqual(connections, [['publish', 'pubrel']])
				assert.deepEqual(errors, ['disk full'])
				assert.isEmpty(client.outgoing)
				assert.isEmpty(await stored(client))
			},
		)

		it(
			`does not keep a graceful end() waiting (MQTT ${protocolVersion})`,
			opts,
			async (t) => {
				const { client, connections } = await fixture(t, {
					protocolVersion,
				})
				await connected(client)
				const published = publish(client)
				await client.endAsync()
				assert.notExists(await published)
				assert.deepEqual(connections, [['publish', 'pubrel']])
			},
		)

		it(
			`is sent again on each reconnect, without its PUBLISH (MQTT ${protocolVersion})`,
			opts,
			async (t) => {
				const { client, connections, errors } = await fixture(t, {
					protocolVersion,
					clean: false,
					sessionPresent: true,
					onPacket(peer, cmd, messageId) {
						// the first two connections drop before the PUBCOMP
						if (cmd === 'pubrel' && connections.length < 3) {
							peer.stream.destroy()
						} else {
							answer(peer, cmd, messageId)
						}
					},
				})
				assert.notExists(await publish(client))
				assert.deepEqual(connections, [
					['publish', 'pubrel'],
					['pubrel'],
					['pubrel'],
				])
				assert.deepEqual(errors, ['disk full'])
				assert.isEmpty(await stored(client))
			},
		)

		it(
			`does not block the replay of the store (MQTT ${protocolVersion})`,
			opts,
			async (t) => {
				const outgoingStore = new RefusingStore({ clean: false })
				outgoingStore.put(
					{
						cmd: 'publish',
						topic: 'topic',
						payload: 'message',
						qos: 2,
						dup: true,
						retain: false,
						messageId: 7,
					},
					() => {},
				)
				const { client, connections } = await fixture(t, {
					protocolVersion,
					outgoingStore,
				})
				// emitted once the replay is over
				await connected(client)
				assert.deepEqual(connections, [['publish', 'pubrel']])
				assert.isEmpty(await stored(client))
			},
		)

		for (const when of ['before', 'after']) {
			it(
				`is left to the new connection when the store answers ${when} the reconnect (MQTT ${protocolVersion})`,
				opts,
				async (t) => {
					const outgoingStore = new RefusingStore({ clean: false })
					let dropFirst: () => void
					let refuseLate: () => void
					outgoingStore.refuse = (cb) => {
						outgoingStore.refuse = RefusingStore.prototype.refuse
						refuseLate = () => cb(new Error('disk full, late'))
						dropFirst()
					}
					const { client, connections, errors } = await fixture(t, {
						protocolVersion,
						clean: false,
						sessionPresent: true,
						outgoingStore,
						onPacket(peer, cmd, messageId) {
							if (connections.length === 1) {
								dropFirst = () => peer.stream.destroy()
							} else if (cmd === 'publish' && when === 'after') {
								refuseLate()
							}
							answer(peer, cmd, messageId)
						},
					})
					if (when === 'before') {
						client.once('close', () => refuseLate())
					}
					assert.notExists(await publish(client))
					assert.deepEqual(connections, [
						['publish'],
						['publish', 'pubrel'],
					])
					assert.deepEqual(errors, ['disk full, late', 'disk full'])
				},
			)
		}
	}

	it(
		'fails the publish when the session is lost before the PUBCOMP',
		{ timeout: 5000 },
		async (t) => {
			const { client, connections } = await fixture(t, {
				protocolVersion: 5,
				clean: false,
				sessionPresent: false,
				onPacket(peer, cmd, messageId) {
					if (cmd === 'pubrel') peer.stream.destroy()
					else answer(peer, cmd, messageId)
				},
			})
			const err = await publish(client)
			assert.match(err?.message, /Session lost .* before PUBCOMP/)
			assert.deepEqual(connections, [['publish', 'pubrel'], []])
			assert.isEmpty(await stored(client))
		},
	)
})
