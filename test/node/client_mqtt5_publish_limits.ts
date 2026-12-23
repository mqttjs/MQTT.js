import { assert } from 'chai'
import sinon from 'sinon'
import { describe, it } from 'node:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import mqttPacket, {
	type IConnackPacket,
	type IPublishPacket,
} from 'mqtt-packet'
import { MqttServer } from './server'
import mqtt, { UniqueMessageIdProvider, type MqttClient } from '../../src'
import TopicAliasSend from '../../src/lib/topic-alias-send'

/**
 * A scripted MQTT 5 server that answers CONNECT with `properties` (a later
 * connection with `reconnectProperties`) and records every PUBLISH it receives.
 */
async function startServer(
	properties: IConnackPacket['properties'],
	reconnectProperties = properties,
) {
	let connections = 0
	const publishes: IPublishPacket[] = []
	const server = new MqttServer((serverClient) => {
		serverClient.on('connect', () => {
			serverClient.connack({
				reasonCode: 0,
				sessionPresent: false,
				properties: connections++ ? reconnectProperties : properties,
			})
		})
		serverClient.on('publish', (packet: IPublishPacket) => {
			publishes.push(packet)
			if (packet.qos === 1) {
				serverClient.puback({ messageId: packet.messageId })
			} else if (packet.qos === 2) {
				serverClient.pubrec({ messageId: packet.messageId })
			}
		})
		serverClient.on('pubrel', ({ messageId }) => {
			serverClient.pubcomp({ messageId })
		})
		serverClient.on('error', () => {})
	})
	server.listen(0)
	await once(server, 'listening')
	const { port } = server.address() as AddressInfo
	return { server, port, publishes }
}

function publish(
	client: MqttClient,
	topic: string,
	payload: string,
	opts: mqtt.IClientPublishOptions,
) {
	return new Promise<Error | undefined>((resolve) => {
		client.publish(topic, payload, opts, (err) => resolve(err))
	})
}

// MqttClient is a typed emitter, which `events.once` does not accept
function connected(client: MqttClient) {
	return new Promise<void>((resolve) => {
		client.once('connect', () => resolve())
	})
}

async function stop(client: MqttClient, server: MqttServer) {
	await new Promise<void>((resolve) => {
		client.end(true, () => resolve())
	})
	server.close()
}

const cases: {
	name: string
	properties: IConnackPacket['properties']
	opts: mqtt.IClientPublishOptions
	payload?: string
	error: RegExp
}[] = [
	{
		name: 'QoS above the server Maximum QoS (MQTT-3.2.2-11)',
		properties: { maximumQoS: 1 },
		opts: { qos: 2 },
		error: /QoS 2 exceeds the server Maximum QoS 1/,
	},
	{
		name: 'QoS 1 when the server Maximum QoS is 0 (MQTT-3.2.2-11)',
		properties: { maximumQoS: 0 },
		opts: { qos: 1 },
		error: /QoS 1 exceeds the server Maximum QoS 0/,
	},
	{
		name: 'RETAIN 1 when the server has Retain Available 0 (MQTT-3.2.2-14)',
		properties: { retainAvailable: false },
		opts: { qos: 1, retain: true },
		error: /Retain Available is 0/,
	},
	{
		name: 'a packet over the server Maximum Packet Size (MQTT-3.2.2-15)',
		properties: { maximumPacketSize: 128 },
		opts: { qos: 1 },
		payload: 'x'.repeat(300),
		error: /packet size \d+ exceeds the server Maximum Packet Size 128/,
	},
	{
		name: 'a QoS 0 packet over the server Maximum Packet Size (MQTT-3.2.2-15)',
		properties: { maximumPacketSize: 128 },
		opts: { qos: 0 },
		payload: 'x'.repeat(300),
		error: /packet size \d+ exceeds the server Maximum Packet Size 128/,
	},
	{
		name: 'a Subscription Identifier (MQTT-3.3.4-6)',
		properties: {},
		opts: { qos: 1, properties: { subscriptionIdentifier: 5 } },
		error: /must not send a Subscription Identifier/,
	},
	{
		name: 'a Topic Alias above the server Topic Alias Maximum',
		properties: { topicAliasMaximum: 2 },
		opts: { qos: 1, properties: { topicAlias: 3 } },
		error: /Sending Topic Alias out of range/,
	},
]

// a refused publish whose callback never comes must fail, not hang
const testOptions = { timeout: 5000 }

describe('MQTT 5.0 outgoing PUBLISH limits from CONNACK', () => {
	for (const c of cases) {
		it(
			`refuses ${c.name} and keeps the connection`,
			testOptions,
			async () => {
				const { server, port, publishes } = await startServer(
					c.properties,
				)
				const messageIdProvider = new UniqueMessageIdProvider()
				const client = mqtt.connect({
					port,
					protocolVersion: 5,
					reconnectPeriod: 0,
					messageIdProvider,
				})
				try {
					await connected(client)

					const err = await publish(
						client,
						'limits/refused',
						c.payload ?? 'x',
						c.opts,
					)
					assert.match(err?.message, c.error)
					const refusedId = client.getLastMessageId()
					assert.deepEqual(
						client.outgoing,
						{},
						'outgoing entry removed',
					)
					assert.isTrue(
						messageIdProvider.register(refusedId),
						'message id freed',
					)
					messageIdProvider.deallocate(refusedId)

					// the connection is still up and takes a valid publish
					const qos = c.properties.maximumQoS === 0 ? 0 : 1
					const okErr = await publish(client, 'limits/ok', 'ok', {
						qos,
					})
					assert.isNotOk(okErr)
					// a QoS 0 callback comes before the server has read the packet
					while (publishes.length === 0) {
						await new Promise((resolve) => {
							setTimeout(resolve, 10)
						})
					}
					assert.isTrue(client.connected)
					assert.deepEqual(
						publishes.map((p) => p.topic.toString()),
						['limits/ok'],
						'the refused PUBLISH never reached the server',
					)
				} finally {
					await stop(client, server)
				}
			},
		)
	}

	it(
		'checks a publish queued offline against the CONNACK it goes out on',
		testOptions,
		async () => {
			const { server, port, publishes } = await startServer({
				maximumQoS: 1,
			})
			const messageIdProvider = new UniqueMessageIdProvider()
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
				messageIdProvider,
			})
			try {
				// published before the CONNACK: stored, then sent after it
				const refused = publish(client, 'limits/refused', 'x', {
					qos: 2,
				})
				const refusedId = client.getLastMessageId()
				const ok = publish(client, 'limits/ok', 'ok', { qos: 1 })
				assert.match(
					(await refused)?.message,
					/QoS 2 exceeds the server Maximum QoS 1/,
				)
				assert.isNotOk(await ok)
				assert.deepEqual(client.outgoing, {})
				const stored = await new Promise((resolve) => {
					client.outgoingStore.get({ messageId: refusedId }, (err) =>
						resolve(err),
					)
				})
				assert.instanceOf(stored, Error, 'store entry removed')
				assert.isTrue(
					messageIdProvider.register(refusedId),
					'message id freed',
				)
				assert.deepEqual(
					publishes.map((p) => p.topic.toString()),
					['limits/ok'],
				)
			} finally {
				await stop(client, server)
			}
		},
	)

	it(
		'calls back once for a refused publish queued during the store replay',
		testOptions,
		async () => {
			const { server, port, publishes } = await startServer({
				maximumQoS: 1,
			})
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				let calls = 0
				const queued = new Promise<Error | undefined>((resolve) => {
					// refused during the replay, so this publish is queued
					// until the replay ends
					client.publish('limits/a', 'x', { qos: 2 }, () => {
						client.publish('limits/b', 'x', { qos: 2 }, (err) => {
							calls++
							resolve(err)
						})
					})
				})
				assert.match(
					(await queued)?.message,
					/QoS 2 exceeds the server Maximum QoS 1/,
				)
				assert.isNotOk(
					await publish(client, 'limits/ok', 'ok', { qos: 1 }),
				)
				assert.strictEqual(calls, 1)
				assert.deepEqual(client.outgoing, {})
				assert.deepEqual(
					publishes.map((p) => p.topic.toString()),
					['limits/ok'],
				)
			} finally {
				await stop(client, server)
			}
		},
	)

	it(
		'refuses a long run of stored publishes without growing the stack',
		{ timeout: 30000 },
		async () => {
			const { server, port, publishes } = await startServer({
				maximumQoS: 1,
			})
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				// stored before the CONNACK, each refused when the store replays it
				const refused = Array.from({ length: 3000 }, (_, i) =>
					publish(client, `limits/refused/${i}`, 'x', { qos: 2 }),
				)
				const errors = await Promise.all(refused)
				assert.isTrue(errors.every((err) => err instanceof Error))
				assert.isNotOk(
					await publish(client, 'limits/ok', 'ok', { qos: 1 }),
				)
				assert.deepEqual(client.outgoing, {})
				assert.deepEqual(
					publishes.map((p) => p.topic.toString()),
					['limits/ok'],
				)
			} finally {
				await stop(client, server)
			}
		},
	)

	const allowed: {
		name: string
		properties: IConnackPacket['properties']
		opts: mqtt.IClientPublishOptions
		topic?: string
		payload: string
	}[] = [
		{
			name: 'a Topic Alias equal to the server Topic Alias Maximum',
			properties: { topicAliasMaximum: 2 },
			opts: { qos: 1, properties: { topicAlias: 2 } },
			payload: 'x',
		},
		{
			name: 'RETAIN 1 when CONNACK leaves out Retain Available',
			properties: {},
			opts: { qos: 1, retain: true },
			payload: 'x',
		},
		{
			name: 'RETAIN 1 when the server has Retain Available 1',
			properties: { retainAvailable: true },
			opts: { qos: 1, retain: true },
			payload: 'x',
		},
		{
			// 1 (header) + 1 (remaining length) + 2 + 5 (topic) + 1 (properties
			// length) + 118 (payload) = 128
			name: 'a packet exactly at the server Maximum Packet Size',
			properties: { maximumPacketSize: 128 },
			opts: { qos: 0 },
			topic: 'big/t',
			payload: 'x'.repeat(118),
		},
	]

	for (const c of allowed) {
		it(`sends ${c.name}`, testOptions, async () => {
			const { server, port, publishes } = await startServer(c.properties)
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			try {
				await connected(client)
				assert.isNotOk(
					await publish(
						client,
						c.topic ?? 'limits/ok',
						c.payload,
						c.opts,
					),
				)
				// a QoS 0 callback comes before the server has read the packet
				assert.isNotOk(
					await publish(client, 'limits/last', 'x', { qos: 1 }),
				)
				assert.strictEqual(publishes.length, 2)
			} finally {
				await stop(client, server)
			}
		})
	}

	it(
		'sizes a publish that reuses a topic alias without its topic',
		testOptions,
		async () => {
			const topic = 'long/topic/name/xxxxxx'
			const { server, port, publishes } = await startServer({
				maximumPacketSize: 64,
				topicAliasMaximum: 5,
			})
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
				autoAssignTopicAlias: true,
			})
			try {
				await connected(client)
				assert.isNotOk(await publish(client, topic, 'x', { qos: 1 }))
				// with the alias: 1 + 1 + 2 + 0 (topic) + 1 + 3 (alias) + 56 = 64;
				// with the full topic and no alias it would be 83
				assert.isNotOk(
					await publish(client, topic, 'x'.repeat(56), { qos: 0 }),
				)
				assert.isNotOk(
					await publish(client, 'limits/last', 'x', { qos: 1 }),
				)
				assert.strictEqual(publishes.length, 3)
				assert.strictEqual(publishes[1].topic.toString(), '')
			} finally {
				await stop(client, server)
			}
		},
	)

	it(
		'counts the topic alias that auto-assign adds to the packet size',
		testOptions,
		async () => {
			const { server, port, publishes } = await startServer({
				maximumPacketSize: 128,
				topicAliasMaximum: 5,
			})
			const client = mqtt.connect({
				port,
				protocolVersion: 5,
				reconnectPeriod: 0,
				autoAssignTopicAlias: true,
			})
			try {
				await connected(client)
				// 128 bytes without an alias (see the at-the-limit case above);
				// the alias adds 3, and 1 more for the longer remaining length
				const err = await publish(client, 'big/t', 'x'.repeat(118), {
					qos: 0,
				})
				assert.match(err?.message, /packet size 132 exceeds/)
				// the refused packet registered no alias: the next publish on the
				// topic carries the topic name, not an unknown alias
				assert.isNotOk(await publish(client, 'big/t', 'ok', { qos: 1 }))
				assert.strictEqual(publishes.length, 1)
				assert.strictEqual(publishes[0].topic.toString(), 'big/t')
			} finally {
				await stop(client, server)
			}
		},
	)

	describe('size bound', () => {
		// mulberry32: seeded so a failure reproduces
		let seed = 2128
		const rand = (n: number) => {
			seed = (seed + 0x6d2b79f5) | 0
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
			t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)
			return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n)
		}
		const text = (n: number) =>
			Array.from(
				{ length: rand(n) },
				() => ['a', 'é', '中', '😀'][rand(4)],
			).join('')

		function randomPublish(): IPublishPacket {
			const properties: IPublishPacket['properties'] = {}
			if (rand(2)) properties.payloadFormatIndicator = !!rand(2)
			if (rand(2)) properties.messageExpiryInterval = rand(2 ** 31)
			if (rand(2)) properties.contentType = text(30)
			// an unset property is skipped
			if (rand(2))
				properties.responseTopic = rand(2) ? text(30) : undefined
			if (rand(2)) properties.correlationData = Buffer.alloc(rand(40))
			if (rand(4) === 0) properties.topicAlias = 1 + rand(10)
			if (rand(2)) {
				properties.userProperties = {}
				for (let k = 1 + rand(3); k > 0; k--) {
					// a number (plain JS) has no cheap size: the exact count decides
					properties.userProperties[text(8) || 'k'] = [
						text(20),
						[text(20), text(5)],
						rand(1000) as unknown as string,
					][rand(3)]
				}
			}
			const payloads = [
				undefined,
				text(200),
				Buffer.alloc([0, 127, 128, 16383, 16384][rand(5)]),
			]
			return {
				cmd: 'publish',
				topic: text(40) || 't',
				payload: payloads[rand(payloads.length)],
				qos: rand(3) as 0 | 1 | 2,
				messageId: 1 + rand(65000),
				retain: false,
				dup: false,
				properties: rand(4) ? properties : undefined,
			}
		}

		// never connects: only the limit check runs
		function checker(autoAssignTopicAlias: boolean) {
			const client = mqtt.connect({
				protocolVersion: 5,
				manualConnect: true,
				autoAssignTopicAlias,
			})
			client.connected = true
			if (autoAssignTopicAlias) {
				client['topicAliasSend'] = new TopicAliasSend(10)
			}
			return (packet: IPublishPacket, maximumPacketSize: number) => {
				client['_serverProperties'] = { maximumPacketSize }
				return client['_checkPacketSize'](packet) as Error | undefined
			}
		}

		const wireSize = (packet: IPublishPacket) =>
			mqttPacket.generate(packet, { protocolVersion: 5 }).length

		for (const alias of [false, true]) {
			it(`refuses every packet one byte over the limit${alias ? ', with an auto-assigned alias' : ''}`, () => {
				const check = checker(alias)
				let withProperties = 0
				for (let i = 0; i < 500; i++) {
					const packet = randomPublish()
					// auto-assign adds a 2-byte alias to a packet without one
					const sent =
						alias && !packet.properties?.topicAlias
							? {
									...packet,
									properties: {
										...packet.properties,
										topicAlias: 1,
									},
								}
							: packet
					const size = wireSize(sent)
					if (packet.properties) withProperties++
					assert.isUndefined(check(packet, size), `packet ${i}`)
					assert.match(
						check(packet, size - 1)?.message,
						new RegExp(`packet size ${size} exceeds`),
						`packet ${i}`,
					)
				}
				assert.isAbove(withProperties, 300, 'the generator varies')
			})
		}

		it('sizes a packet whose length fields all take their longest form', () => {
			// over 2 MiB, Remaining Length and properties length take 4 bytes:
			// no fixed allowance in the bound is spare
			const check = checker(true)
			const packet: IPublishPacket = {
				cmd: 'publish',
				topic: 'big',
				payload: '',
				qos: 1,
				messageId: 1,
				retain: false,
				dup: false,
				properties: {
					messageExpiryInterval: 60,
					userProperties: { k: Array(40).fill('x'.repeat(60000)) },
				},
			}
			const size = wireSize({
				...packet,
				properties: { ...packet.properties, topicAlias: 1 },
			})
			assert.isUndefined(check(packet, size))
			assert.match(
				check(packet, size - 1)?.message,
				new RegExp(`packet size ${size} exceeds`),
			)
		})

		it('does not encode a publish far below the limit', () => {
			const check = checker(false)
			const spy = sinon.spy(mqttPacket, 'writeToStream')
			try {
				assert.isUndefined(
					check(
						{
							cmd: 'publish',
							topic: 'sensors/t',
							payload: Buffer.alloc(64),
							qos: 1,
							messageId: 1,
							retain: false,
							dup: false,
							properties: { contentType: 'text/plain' },
						},
						1_000_000,
					),
				)
			} finally {
				spy.restore()
			}
			assert.strictEqual(spy.callCount, 0)
		})
	})
})

/** A store whose `put` calls back on a later tick. */
class LaterStore extends mqtt.Store {
	delay = 20

	put(packet: mqtt.Packet, cb: mqtt.DoneCallback) {
		setTimeout(() => super.put(packet, cb), this.delay)
		return this
	}
}

/** Holds the next `put` of `store`; `exposed`: the packet is readable meanwhile. */
function holdNextPut(store: mqtt.Store, exposed = false) {
	const { put } = store
	return new Promise<() => void>((resolve) => {
		store.put = (packet, cb) => {
			store.put = put
			if (exposed) {
				store.put(packet, () => {})
			}
			resolve(() => (exposed ? cb() : store.put(packet, cb)))
			return store
		}
	})
}

/** `payload -> topic` of each publish, with aliases resolved as a broker does. */
function delivered(publishes: IPublishPacket[]) {
	const aliases = new Map<number, string>()
	return publishes.map(({ topic, payload, properties }) => {
		const alias = properties?.topicAlias
		if (topic && alias) {
			aliases.set(alias, topic)
		}
		return `${payload} -> ${topic || aliases.get(alias) || 'unknown alias'}`
	})
}

describe('MQTT 5.0 Topic Alias with an outgoing store that calls back later', () => {
	async function run(
		options: mqtt.IClientOptions,
		properties: IConnackPacket['properties'],
		test: (
			client: MqttClient,
			publishes: IPublishPacket[],
		) => Promise<void>,
		reconnectProperties = properties,
	) {
		const { server, port, publishes } = await startServer(
			properties,
			reconnectProperties,
		)
		const client = mqtt.connect({
			port,
			protocolVersion: 5,
			reconnectPeriod: 0,
			outgoingStore: new LaterStore(),
			...options,
		})
		try {
			await connected(client)
			await test(client, publishes)
		} finally {
			await stop(client, server)
		}
	}

	for (const qos of [1, 2] as const) {
		it(
			`a QoS 0 publish does not use an alias of a QoS ${qos} publish that is not written yet`,
			testOptions,
			() =>
				run(
					{ autoAssignTopicAlias: true },
					{ topicAliasMaximum: 1 },
					async (client, publishes) => {
						await publish(client, 'a', 'm1', {
							properties: { topicAlias: 1 },
						})
						const later = publish(client, 'b', 'm2', { qos })
						client.publish('b', 'm3')
						assert.isNotOk(await later)
						assert.sameMembers(delivered(publishes), [
							'm1 -> a',
							'm2 -> b',
							'm3 -> b',
						])
					},
				),
		)
	}

	for (const option of ['autoAssignTopicAlias', 'autoUseTopicAlias']) {
		for (const qos of [1, 2] as const) {
			it(
				`${option}: a QoS ${qos} publish does not use an app-set alias that is not written yet`,
				testOptions,
				() =>
					run(
						{ [option]: true },
						{ topicAliasMaximum: 2 },
						async (client, publishes) => {
							// alias 1 means `y` until m2 is written
							await publish(client, 'y', 'm0', {
								properties: { topicAlias: 1 },
							})
							const sent = [
								publish(client, 'x', 'm1', { qos }),
								publish(client, 'x', 'm2', {
									qos,
									properties: { topicAlias: 1 },
								}),
								// the app may use its alias right after setting it
								publish(client, '', 'm3', {
									qos,
									properties: { topicAlias: 1 },
								}),
							]
							client.publish('x', 'm4')
							assert.deepEqual(
								(await Promise.all(sent)).filter(Boolean),
								[],
							)
							assert.isNotOk(
								await publish(client, 'x', 'm5', { qos }),
							)
							assert.sameMembers(delivered(publishes), [
								'm0 -> y',
								'm1 -> x',
								'm2 -> x',
								'm3 -> x',
								'm4 -> x',
								'm5 -> x',
							])
							// the mapping is usable once written
							assert.strictEqual(publishes.at(-1).topic, '')
						},
					),
			)
		}
	}

	it(
		'an app-set alias written after an automatic one takes the alias over',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true },
				{ topicAliasMaximum: 1 },
				async (client, publishes) => {
					await Promise.all([
						publish(client, 'a', 'm1', { qos: 1 }),
						publish(client, 'x', 'm2', {
							qos: 1,
							properties: { topicAlias: 1 },
						}),
					])
					assert.isNotOk(await publish(client, 'a', 'm3', { qos: 1 }))
					assert.deepEqual(delivered(publishes), [
						'm1 -> a',
						'm2 -> x',
						'm3 -> a',
					])
				},
			),
	)

	it(
		'sends a publish that fits only with the alias of a pending one',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true },
				{ topicAliasMaximum: 1, maximumPacketSize: 200 },
				async (client, publishes) => {
					const topic = 't'.repeat(150)
					const payload = 'x'.repeat(100)
					const errors = await Promise.all([
						publish(client, topic, 'm1', { qos: 1 }),
						publish(client, topic, payload, { qos: 1 }),
					])
					assert.deepEqual(errors.filter(Boolean), [])
					assert.deepEqual(delivered(publishes), [
						`m1 -> ${topic}`,
						`${payload} -> ${topic}`,
					])
				},
			),
	)

	it(
		'refuses a publish whose alias was taken over while it was stored',
		testOptions,
		() => {
			const messageIdProvider = new UniqueMessageIdProvider()
			return run(
				{ autoAssignTopicAlias: true, messageIdProvider },
				{ topicAliasMaximum: 1, maximumPacketSize: 200 },
				async (client, publishes) => {
					const topic = 't'.repeat(150)
					await publish(client, topic, 'm1', { qos: 1 })
					let calls = 0
					const refused = new Promise<Error>((resolve) => {
						client.publish(
							topic,
							'x'.repeat(100),
							{ qos: 1 },
							(err) => {
								calls++
								resolve(err as Error)
							},
						)
					})
					const messageId = client.getLastMessageId()
					// written now: takes the only alias
					client.publish('b', 'm2')
					assert.match(
						(await refused)?.message,
						/packet size \d+ exceeds/,
					)
					assert.isNotOk(await publish(client, 'b', 'm3', { qos: 1 }))
					assert.strictEqual(calls, 1)
					assert.deepEqual(delivered(publishes), [
						`m1 -> ${topic}`,
						'm2 -> b',
						'm3 -> b',
					])
					assert.deepEqual(client.outgoing, {})
					const stored = await new Promise((resolve) => {
						client.outgoingStore.get({ messageId }, (err) =>
							resolve(err),
						)
					})
					assert.instanceOf(stored, Error, 'store entry removed')
					assert.isTrue(
						messageIdProvider.register(messageId),
						'message id freed',
					)
				},
			)
		},
	)

	it(
		'keeps the topic of publishes made while a store put and a reconnect are pending',
		testOptions,
		() =>
			run(
				{ autoUseTopicAlias: true, reconnectPeriod: 100 },
				{ topicAliasMaximum: 2 },
				async (client, publishes) => {
					await publish(client, 'y', 'm0', {
						qos: 1,
						properties: { topicAlias: 1 },
					})
					const sent = [
						publish(client, 'x', 'm1', {
							qos: 1,
							properties: { topicAlias: 1 },
						}),
					]
					const reconnected = connected(client)
					await new Promise<void>((resolve) => {
						client.once('close', () => resolve())
						client.stream.destroy()
					})
					sent.push(
						// alias 1 still means `y` to the old connection
						publish(client, 'y', 'm2', { qos: 1 }),
						publish(client, 'y', 'q0', { qos: 0 }),
						publish(client, 'z', 'm3', {
							qos: 1,
							properties: { topicAlias: 1 },
						}),
						publish(client, '', 'm4', {
							qos: 1,
							properties: { topicAlias: 1 },
						}),
					)
					await reconnected
					// a lost connection may fail the callback of `m1`, not its delivery
					await Promise.all(sent)
					await publish(client, 'last', 'm5', { qos: 1 })
					// a replayed publish can arrive twice
					assert.sameMembers(
						[...new Set(delivered(publishes))],
						[
							'm0 -> y',
							'm1 -> x',
							'm2 -> y',
							'q0 -> y',
							'm3 -> z',
							'm4 -> z',
							'm5 -> last',
						],
					)
				},
			),
	)

	/** Publishes with the alias of a connection that is gone when `put` calls back. */
	async function publishAcrossReconnect(client: MqttClient, topic: string) {
		const store = client.outgoingStore as LaterStore
		store.delay = 200
		const opts = { qos: 1, properties: { topicAlias: 1 } } as const
		const sent = [
			publish(client, topic, 'm1', opts),
			publish(client, '', 'm2', opts),
		]
		const reconnected = connected(client)
		client.stream.destroy()
		await reconnected
		return Promise.all(sent)
	}

	for (const [name, reconnectProperties] of [
		['without Topic Alias', {}],
		['with Topic Alias', { topicAliasMaximum: 1 }],
	] as const) {
		it(
			`sends a publish stored across a reconnect with its topic, to a server ${name}`,
			testOptions,
			() =>
				run(
					{ reconnectPeriod: 20 },
					{ topicAliasMaximum: 1 },
					async (client, publishes) => {
						assert.deepEqual(
							(await publishAcrossReconnect(client, 'x')).filter(
								Boolean,
							),
							[],
						)
						assert.deepEqual(
							publishes.map((p) => [
								p.topic,
								p.properties?.topicAlias,
								p.dup,
							]),
							[
								['x', undefined, false],
								['x', undefined, false],
							],
						)
					},
					reconnectProperties,
				),
		)
	}

	it(
		'sends a publish stored until just before the CONNACK of a new connection with its topic',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true, reconnectPeriod: 20 },
				{ topicAliasMaximum: 1 },
				async (client, publishes) => {
					let finishPut: () => void
					client.outgoingStore.put = function put(packet, cb) {
						finishPut = () =>
							mqtt.Store.prototype.put.call(this, packet, cb)
						return this
					}
					const sent = publish(client, 'z', 'm1', { qos: 1 })
					// takes alias 1 on the first connection only
					client.publish('z', 'q0')
					// `connect()` runs right after this event
					client.once('reconnect', () => process.nextTick(finishPut))
					client.stream.destroy()
					assert.isNotOk(await sent)
					const m1 = publishes.filter(
						({ payload }) => payload.toString() === 'm1',
					)
					assert.isNotEmpty(m1)
					for (const { topic } of m1) {
						assert.strictEqual(topic, 'z')
					}
				},
			),
	)

	it(
		'gives a publish stored across a reconnect an automatic alias of the new connection',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true, reconnectPeriod: 20 },
				{ topicAliasMaximum: 1 },
				async (client, publishes) => {
					await publishAcrossReconnect(client, 'x')
					assert.deepEqual(
						publishes.map((p) => [
							p.topic,
							p.properties?.topicAlias,
						]),
						[
							['x', 1],
							['', 1],
						],
					)
				},
			),
	)

	for (const [reconnectProperties, error] of [
		[{ maximumPacketSize: 40 }, /packet size \d+ exceeds/],
		[{ maximumQoS: 0 }, /QoS 1 exceeds the server Maximum QoS 0/],
	] as const) {
		it(
			`checks a publish stored across a reconnect against the new ${Object.keys(reconnectProperties)[0]}`,
			testOptions,
			() =>
				run(
					{ reconnectPeriod: 20 },
					{ topicAliasMaximum: 1 },
					async (client, publishes) => {
						const errors = await publishAcrossReconnect(
							client,
							'x'.repeat(50),
						)
						for (const err of errors) {
							assert.match(err?.message, error)
						}
						assert.deepEqual(publishes, [])
						assert.deepEqual(client.outgoing, {})
					},
					reconnectProperties,
				),
		)
	}

	it(
		'uses no alias of the old connection after reconnect() before its close event',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true },
				{ topicAliasMaximum: 1 },
				async (client, publishes) => {
					// takes alias 1 on the first connection only
					await publish(client, 'z', 'm0', { qos: 1 })
					const { incomingStore, outgoingStore } = client
					const reconnected = connected(client)
					client.stream.destroy()
					client.reconnect({ incomingStore, outgoingStore })
					client.publish('z', 'q0')
					const sent = publish(client, 'z', 'm1', { qos: 1 })
					await reconnected
					assert.isNotOk(await sent)
					const [, first] = publishes
					assert.strictEqual(first.topic, 'z')
				},
			),
	)

	it(
		'sends a QoS 0 publish with the topic of an app-set alias that is not written yet',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const properties = { topicAlias: 1 }
				await publish(client, 'y', 'm0', { qos: 1, properties })
				const sent = [
					// still means `y`
					publish(client, '', 'm1', { qos: 1, properties }),
					publish(client, 'x', 'm2', { qos: 1, properties }),
				]
				client.publish('', 'q0', { properties })
				await Promise.all(sent)
				assert.deepEqual(delivered(publishes), [
					'm0 -> y',
					'q0 -> x',
					'm1 -> y',
					'm2 -> x',
				])
			}),
	)

	it(
		'keeps the topic of a publish replayed before its put calls back',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true, reconnectPeriod: 20 },
				{ topicAliasMaximum: 1 },
				async (client, publishes) => {
					const finishPuts: (() => void)[] = []
					const { outgoingStore } = client
					// the packet is in the store before `put` calls back
					outgoingStore.put = function put(packet, cb) {
						finishPuts.push(cb)
						return mqtt.Store.prototype.put.call(
							this,
							packet,
							() => {},
						)
					}
					const sent = [
						publish(client, 'a', 'm1', { qos: 1 }),
						publish(client, 'a', 'm2', { qos: 1 }),
					]
					const reconnected = connected(client)
					client.stream.destroy()
					await reconnected
					await Promise.all(sent)
					// takes alias 1 over
					client.publish('b', 'q0')
					// `m2` first: `m1` would set the alias to `a` again
					finishPuts.reverse().forEach((finish) => finish())
					delete outgoingStore.put
					await publish(client, 'c', 'm3', { qos: 1 })
					assert.sameMembers(
						[...new Set(delivered(publishes))],
						['m1 -> a', 'm2 -> a', 'q0 -> b', 'm3 -> c'],
					)
				},
			),
	)

	it(
		'keeps the topic of an alias-only publish when its alias moves to another topic during the put',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const properties = { topicAlias: 1 }
				await publish(client, 'a', 'm1', { qos: 1, properties })
				const pending = publish(client, '', 'm2', {
					qos: 1,
					properties,
				})
				client.publish('b', 'q0', { properties })
				assert.isNotOk(await pending)
				// `m2` left the alias to `b`
				await publish(client, '', 'm3', { qos: 1, properties })
				assert.deepEqual(delivered(publishes), [
					'm1 -> a',
					'q0 -> b',
					'm2 -> a',
					'm3 -> b',
				])
			}),
	)

	it(
		'resolves an app-set alias to the last publish that set it, while an older one is stored',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const properties = { topicAlias: 1 }
				const pending = publish(client, 'd', 'm1', {
					qos: 1,
					properties,
				})
				client.publish('a', 'q1', { properties })
				client.publish('', 'q2', { properties })
				assert.isNotOk(await pending)
				client.publish('', 'q3', { properties })
				await publish(client, '', 'm2', { qos: 1, properties })
				assert.deepEqual(delivered(publishes), [
					'q1 -> a',
					'q2 -> a',
					'm1 -> d',
					'q3 -> a',
					'm2 -> a',
				])
			}),
	)

	it(
		'keeps the last app-set mapping when puts call back out of order',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const store = client.outgoingStore as LaterStore
				const properties = { topicAlias: 1 }
				store.delay = 40
				const first = publish(client, 'a', 'm1', { qos: 1, properties })
				store.delay = 10
				await publish(client, 'b', 'm2', { qos: 1, properties })
				assert.isNotOk(await first)
				await publish(client, '', 'm3', { qos: 1, properties })
				assert.deepEqual(delivered(publishes), [
					'm2 -> b',
					'm1 -> a',
					'm3 -> b',
				])
			}),
	)

	it(
		'keeps the alias of overlapping publishes that set it to the same topic',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const opts = { qos: 1, properties: { topicAlias: 1 } } as const
				await Promise.all([
					publish(client, 'a', 'm1', opts),
					publish(client, 'a', 'm2', opts),
				])
				assert.deepEqual(
					publishes.map((p) => p.properties?.topicAlias),
					[1, 1],
				)
			}),
	)

	it(
		'checks the size of an alias-only publish again when its topic is restored',
		testOptions,
		() =>
			run(
				{},
				{ topicAliasMaximum: 1, maximumPacketSize: 64 },
				async (client, publishes) => {
					const properties = { topicAlias: 1 }
					await publish(client, 'x'.repeat(30), 'm1', {
						qos: 1,
						properties,
					})
					const refused = publish(client, '', 'y'.repeat(40), {
						qos: 1,
						properties,
					})
					client.publish('b', 'q0', { properties })
					assert.match((await refused)?.message, /packet size/)
					assert.lengthOf(publishes, 2)
				},
			),
	)

	it(
		'forgets an app-set alias once an automatic one has replaced it',
		testOptions,
		() =>
			run(
				{ autoAssignTopicAlias: true },
				{ topicAliasMaximum: 1 },
				async (client) => {
					const properties = { topicAlias: 1 }
					await publish(client, 'x', 'm1', { qos: 1, properties })
					await publish(client, 'a', 'm2', { qos: 1 })
					const put = sinon.spy(client.outgoingStore, 'put')
					await publish(client, '', 'm3', { qos: 1, properties })
					const stored = put.firstCall.args[0] as IPublishPacket
					assert.strictEqual(stored.topic, 'a')
				},
			),
	)

	it(
		'resolves an app-set alias inside the cbStorePut of its publish',
		testOptions,
		() =>
			run({}, { topicAliasMaximum: 1 }, async (client, publishes) => {
				const properties = { topicAlias: 1 }
				const err = await new Promise((resolve) => {
					client.publish('x', 'm1', {
						qos: 1,
						properties,
						cbStorePut: () => {
							client.publish(
								'',
								'm2',
								{ qos: 1, properties },
								resolve,
							)
						},
					})
				})
				assert.isNotOk(err)
				assert.deepEqual(delivered(publishes), ['m1 -> x', 'm2 -> x'])
			}),
	)

	it(
		'drops an app-set alias when the store refuses its publish',
		testOptions,
		() => {
			const store = new mqtt.Store()
			const putFailed = new Promise<void>((resolve) => {
				store.put = (_packet, cb) => {
					setImmediate(() => {
						cb(new Error('disk full'))
						resolve()
					})
					return store
				}
			})
			const properties = { topicAlias: 1 }
			return run(
				{ outgoingStore: store },
				{ topicAliasMaximum: 1 },
				async (client) => {
					client.publish('x', 'm1', { qos: 1, properties })
					const aliases = client['topicAliasSend']
					assert.strictEqual(aliases.getTopicByAlias(1), 'x')
					await putFailed
					assert.isUndefined(aliases.getTopicByAlias(1))
				},
			)
		},
	)
})

describe('MQTT 5.0 stored QoS 1/2 publishes', () => {
	async function start(
		options: mqtt.IClientOptions,
		properties?: IConnackPacket['properties'],
	) {
		const { server, port, publishes } = await startServer(properties)
		const messageIdProvider = new UniqueMessageIdProvider()
		const client = mqtt.connect({
			port,
			protocolVersion: 5,
			reconnectPeriod: 0,
			messageIdProvider,
			...options,
		})
		return { server, client, publishes, messageIdProvider }
	}

	it(
		'replays the topic of a publish on every connection, not an old alias',
		testOptions,
		async () => {
			const topics: string[] = []
			let connections = 0
			const server = new MqttServer((serverClient) => {
				const connection = ++connections
				serverClient.on('error', () => {})
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
						properties: { topicAliasMaximum: 1 },
					})
				})
				serverClient.on('publish', (packet: IPublishPacket) => {
					const last = packet.payload.toString() === 'm2'
					if (last) {
						topics.push(packet.topic)
					}
					// `m2` is acked on the third connection only
					if (last && connection < 3) {
						serverClient.stream.destroy()
					} else if (connection > 1) {
						serverClient.puback({ messageId: packet.messageId })
					}
				})
			})
			server.listen(0)
			await once(server, 'listening')
			const client = mqtt.connect({
				port: (server.address() as AddressInfo).port,
				protocolVersion: 5,
				reconnectPeriod: 20,
				autoAssignTopicAlias: true,
			})
			try {
				await connected(client)
				const sent = [
					publish(client, 't', 'm1', { qos: 1 }),
					publish(client, 't', 'm2', { qos: 1 }),
				]
				assert.deepEqual((await Promise.all(sent)).filter(Boolean), [])
				// alias 1 is known on the first two connections, not on the third
				assert.deepEqual(topics, ['', '', 't'])
			} finally {
				await stop(client, server)
			}
		},
	)

	for (const duringReplay of [false, true]) {
		it(
			`sends an offline publish stored ${duringReplay ? 'during the replay' : 'after the CONNACK'}`,
			testOptions,
			async () => {
				const store = new mqtt.Store()
				const { server, client, publishes } = await start({
					outgoingStore: store,
				})
				try {
					const first = publish(client, 'a', 'm1', { qos: 1 })
					const held = holdNextPut(store)
					const late = publish(client, 'b', 'm2', { qos: 1 })
					const finishPut = await held
					if (duringReplay) {
						client.once('packetreceive', () => {
							client.once('packetsend', () => finishPut())
						})
						await connected(client)
					} else {
						await connected(client)
						finishPut()
					}
					assert.isNotOk(await first)
					assert.isNotOk(await late)
					assert.deepEqual(
						publishes.map((p) => [p.topic, p.dup]),
						[
							['a', false],
							['b', false],
						],
					)
					assert.deepEqual(client.outgoing, {})
				} finally {
					await stop(client, server)
				}
			},
		)
	}

	for (const online of [true, false]) {
		it(
			`fails a publish made ${online ? 'online' : 'offline'} when the store refuses it`,
			testOptions,
			async () => {
				const store = new mqtt.Store()
				const { server, client, publishes, messageIdProvider } =
					await start({ outgoingStore: store })
				try {
					if (online) {
						await connected(client)
					}
					store.put = (_packet, cb) => {
						setImmediate(() => cb(new Error('disk full')))
						return store
					}
					const failed = publish(client, 'a', 'm1', { qos: 1 })
					const messageId = client.getLastMessageId()
					assert.strictEqual((await failed)?.message, 'disk full')
					assert.deepEqual(client.outgoing, {})
					assert.isTrue(
						messageIdProvider.register(messageId),
						'message id freed',
					)
					assert.deepEqual(publishes, [])
				} finally {
					await stop(client, server)
				}
			},
		)
	}

	it(
		'does not send an offline publish again when the replay already sent it',
		testOptions,
		async () => {
			const store = new mqtt.Store()
			const held = holdNextPut(store, true)
			const { server, client, publishes } = await start({
				outgoingStore: store,
			})
			try {
				const sent = publish(client, 'a', 'm1', { qos: 1 })
				const finishPut = await held
				client.once('packetsend', () => {
					// the replay writes `m1` next
					client.once('packetsend', () => finishPut())
				})
				assert.isNotOk(await sent)
				await publish(client, 'last', 'm2', { qos: 1 })
				assert.deepEqual(
					publishes.map((p) => p.topic),
					['a', 'last'],
				)
			} finally {
				await stop(client, server)
			}
		},
	)

	it(
		'keeps the stored topic when the put before the first send fails',
		testOptions,
		async () => {
			const store = new mqtt.Store()
			const { server, client } = await start(
				{ outgoingStore: store, autoAssignTopicAlias: true },
				{ topicAliasMaximum: 1 },
			)
			try {
				const put = sinon.spy(store, 'put')
				const sent = [
					publish(client, 't', 'm1', { qos: 1 }),
					publish(client, 't', 'm2', { qos: 1 }),
				]
				const stored = put.args.map(
					([packet]) => packet as IPublishPacket,
				)
				put.restore()
				store.put = (_packet, cb) => {
					cb(new Error('disk full'))
					return store
				}
				assert.deepEqual((await Promise.all(sent)).filter(Boolean), [])
				assert.deepEqual(
					stored.map((p) => p.topic),
					['t', 't'],
				)
			} finally {
				await stop(client, server)
			}
		},
	)

	for (const { reason, connack, putFails, error } of [
		{
			reason: 'is too large',
			connack: { maximumPacketSize: 100 },
			putFails: false,
			error: /packet size/,
		},
		{
			reason: 'cannot be stored',
			connack: {},
			putFails: true,
			error: /disk full/,
		},
	]) {
		it(
			`end() finishes when its last pending publish ${reason}`,
			testOptions,
			async () => {
				const store = new LaterStore()
				const { server, client } = await start(
					{ outgoingStore: store, autoAssignTopicAlias: true },
					{ topicAliasMaximum: 1, ...connack },
				)
				try {
					await connected(client)
					if (putFails) {
						store.put = (_packet, cb) => {
							setTimeout(() => cb(new Error('disk full')), 20)
							return store
						}
					}
					const failed = publish(client, 'a', 'x'.repeat(200), {
						qos: 1,
					})
					await client.endAsync()
					assert.match((await failed)?.message, error)
				} finally {
					await stop(client, server)
				}
			},
		)
	}

	/**
	 * Runs `test` on a client with `clean: false`, against a server that loses
	 * the session of the first connection, and only that one. `events` has the packets after the first connection, in order.
	 * The server never acks on the first one, and answers the second CONNECT
	 * only when `sendConnack` is called.
	 */
	async function runReconnect(
		options: mqtt.IClientOptions,
		test: (
			client: MqttClient,
			events: string[],
			secondConnect: Promise<() => void>,
		) => Promise<void>,
		connackProperties?: IConnackPacket['properties'],
	) {
		const events: string[] = []
		let connections = 0
		let onSecondConnect: (sendConnack: () => void) => void
		const secondConnect = new Promise<() => void>((resolve) => {
			onSecondConnect = resolve
		})
		const server = new MqttServer((serverClient) => {
			const first = ++connections === 1
			const connack = (properties?: IConnackPacket['properties']) =>
				serverClient.connack({
					reasonCode: 0,
					returnCode: 0,
					sessionPresent: connections > 2,
					properties,
				})
			serverClient.on('error', () => {})
			serverClient.on('connect', () => {
				if (first) {
					connack()
					return
				}
				const sendConnack = () => {
					events.push('connack')
					connack(connackProperties)
				}
				if (connections === 2) {
					onSecondConnect(sendConnack)
				} else {
					sendConnack()
				}
			})
			serverClient.on('publish', (packet: IPublishPacket) => {
				const { messageId, qos, dup } = packet
				if (!first) {
					events.push(`${packet.payload}${dup ? ' dup' : ''}`)
				}
				if (qos === 2) {
					serverClient.pubrec({ messageId })
				} else if (!first) {
					serverClient.puback({ messageId })
				}
			})
			serverClient.on('pubrel', ({ messageId }) => {
				events.push('pubrel')
				serverClient.pubcomp({ messageId })
			})
		})
		server.listen(0)
		await once(server, 'listening')
		const client = mqtt.connect({
			port: (server.address() as AddressInfo).port,
			protocolVersion: 5,
			clientId: 'reconnect',
			clean: false,
			reconnectPeriod: 20,
			...options,
		})
		try {
			await connected(client)
			await test(client, events, secondConnect)
		} finally {
			await stop(client, server)
		}
	}

	/** Long enough for a packet written now to reach the local server. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

	for (const protocolVersion of [4, 5] as const) {
		for (const when of ['before the CONNECT', 'before the CONNACK']) {
			it(
				`sends a publish stored ${when} of a new connection after the CONNACK, protocolVersion ${protocolVersion}`,
				testOptions,
				() => {
					const store = new mqtt.Store()
					return runReconnect(
						{ outgoingStore: store, protocolVersion },
						async (client, events, secondConnect) => {
							const held = holdNextPut(store)
							const sent = publish(client, 'a', 'm1', { qos: 1 })
							const finishPut = await held
							if (when === 'before the CONNECT') {
								client.once('close', finishPut)
							}
							client.stream.destroy()
							const sendConnack = await secondConnect
							if (when === 'before the CONNACK') {
								finishPut()
							}
							await settle()
							sendConnack()
							// not "Session lost": it was never sent
							assert.isNotOk(await sent)
							assert.deepEqual(events, ['connack', 'm1'])
							assert.deepEqual(client.outgoing, {})
						},
					)
				},
			)
		}
	}

	it(
		'checks a publish stored before the CONNACK of a new connection against its limits',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{ outgoingStore: store },
				async (client, events, secondConnect) => {
					const held = holdNextPut(store)
					const refused = publish(client, 'a', 'm1', { qos: 1 })
					const finishPut = await held
					client.stream.destroy()
					const sendConnack = await secondConnect
					finishPut()
					sendConnack()
					assert.match(
						(await refused)?.message,
						/QoS 1 exceeds the server Maximum QoS 0/,
					)
					assert.deepEqual(events, ['connack'])
				},
				{ maximumQoS: 0 },
			)
		},
	)

	it(
		'sends a publish once when the replay finds it before its put calls back',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{ outgoingStore: store },
				async (client, events, secondConnect) => {
					const held = holdNextPut(store, true)
					const sent = publish(client, 'a', 'm1', { qos: 1 })
					const finishPut = await held
					client.stream.destroy()
					const sendConnack = await secondConnect
					sendConnack()
					assert.isNotOk(await sent)
					finishPut()
					await publish(client, 'a', 'm2', { qos: 1 })
					assert.deepEqual(events, ['connack', 'm1', 'm2'])
				},
			)
		},
	)

	it(
		'does not send a PUBREL ahead of its replayed PUBLISH',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				// 3.1.1 replays the PUBLISH whatever Session Present says
				{ outgoingStore: store, protocolVersion: 4 },
				async (client, events, secondConnect) => {
					const sent = publish(client, 'a', 'm1', { qos: 2 })
					// the next `put` is the one of the PUBREL
					const finishPut = await holdNextPut(store)
					client.stream.destroy()
					const sendConnack = await secondConnect
					const { createStream } = store
					store.createStream = () => {
						store.createStream = createStream
						const stream = store.createStream()
						// connected, and the replay holds the PUBLISH
						finishPut()
						return stream
					}
					sendConnack()
					assert.isNotOk(await sent)
					assert.deepEqual(events, ['connack', 'm1 dup', 'pubrel'])
				},
			)
		},
	)

	it(
		'does not write a PUBREL before the CONNACK of a new connection',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				// 3.1.1 sends the PUBREL again whatever Session Present says
				{ outgoingStore: store, protocolVersion: 4 },
				async (client, events, secondConnect) => {
					const sent = publish(client, 'a', 'm1', { qos: 2 })
					// the next `put` is the one of the PUBREL
					const finishPut = await holdNextPut(store)
					client.stream.destroy()
					const sendConnack = await secondConnect
					finishPut()
					await settle()
					sendConnack()
					assert.isNotOk(await sent)
					assert.deepEqual(events, ['connack', 'pubrel'])
				},
			)
		},
	)

	for (const when of ['before the next replay', 'after its PUBCOMP']) {
		it(
			`sends a publish once when the put of a cut-off replay ends ${when}`,
			testOptions,
			() => {
				const store = new mqtt.Store()
				return runReconnect(
					{ outgoingStore: store, reconnectPeriod: 0 },
					async (client, events, secondConnect) => {
						const { incomingStore, outgoingStore } = client
						const reconnect = () =>
							client.reconnect({ incomingStore, outgoingStore })
						const drop = () =>
							new Promise<void>((resolve) => {
								client.once('close', () => resolve())
								client.stream.destroy()
							})
						await drop()
						const sent = publish(client, 'a', 'm1', { qos: 2 })
						// the replay marks the stored copy as sent before it writes it
						const held = holdNextPut(store, true)
						reconnect()
						;(await secondConnect)()
						const finishPut = await held
						await drop()
						if (when === 'before the next replay') {
							const { createStream } = store
							store.createStream = () => {
								store.createStream = createStream
								finishPut()
								return store.createStream()
							}
						}
						reconnect()
						assert.isNotOk(await sent)
						if (when === 'after its PUBCOMP') {
							finishPut()
						}
						await publish(client, 'a', 'm2', { qos: 1 })
						assert.deepEqual(events, [
							'connack',
							'connack',
							'm1',
							'pubrel',
							'm2',
						])
					},
				)
			},
		)
	}

	it(
		'leaves the stored copy marked as sent when its put ends after a drop',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{ outgoingStore: store, reconnectPeriod: 0 },
				async (client, _events, secondConnect) => {
					const { incomingStore, outgoingStore } = client
					const drop = () =>
						new Promise<void>((resolve) => {
							client.once('close', () => resolve())
							client.stream.destroy()
						})
					await drop()
					publish(client, 'a', 'm1', { qos: 1 })
					const held = holdNextPut(store, true)
					client.reconnect({ incomingStore, outgoingStore })
					;(await secondConnect)()
					const finishPut = await held
					await drop()
					const put = sinon.spy(store, 'put')
					finishPut()
					await settle()
					// writing while offline would store it again with DUP 0
					assert.isFalse(put.called)
				},
			)
		},
	)

	/** Holds the next `del` of `store`. */
	function holdNextDel(store: mqtt.Store) {
		const { del } = store
		return new Promise<() => void>((resolve) => {
			store.del = (packet, cb) => {
				store.del = del
				resolve(() => store.del(packet, cb))
				return store
			}
		})
	}

	it(
		'does not replay a lost publish that the store is still deleting',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{ outgoingStore: store },
				async (client, events, secondConnect) => {
					const lost = publish(client, 'a', 'm1', { qos: 1 })
					const held = holdNextDel(store)
					client.stream.destroy()
					;(await secondConnect)()
					const finishDel = await held
					const reconnected = connected(client)
					client.stream.destroy()
					await reconnected
					await publish(client, 'a', 'm2', { qos: 1 })
					const ended = client.endAsync()
					finishDel()
					assert.match((await lost)?.message, /Session lost/)
					await ended
					assert.deepEqual(events, ['connack', 'connack', 'm2'])
				},
			)
		},
	)

	it(
		'end() finishes when the replay drops the last pending publish',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{ outgoingStore: store },
				async (client, _events, secondConnect) => {
					const lost = publish(client, 'a', 'm1', { qos: 1 })
					const held = holdNextDel(store)
					client.stream.destroy()
					;(await secondConnect)()
					const finishDel = await held
					const ended = client.endAsync()
					finishDel()
					assert.match((await lost)?.message, /Session lost/)
					await ended
				},
			)
		},
	)

	it(
		'does not fail a new publish with the late error of an old store',
		testOptions,
		async () => {
			const store = new mqtt.Store()
			let failPut: () => void
			store.put = (_packet, cb) => {
				failPut = () => cb(new Error('disk full'))
				return store
			}
			const { server, client } = await start({ outgoingStore: store })
			try {
				await connected(client)
				publish(client, 'a', 'm1', { qos: 1 })
				const oldId = client.getLastMessageId()
				await client.endAsync(true)
				const reconnected = connected(client)
				client.reconnect({
					incomingStore: new mqtt.Store(),
					outgoingStore: new mqtt.Store(),
				})
				await reconnected
				const next = publish(client, 'a', 'm2', { qos: 1 })
				assert.strictEqual(client.getLastMessageId(), oldId)
				failPut()
				assert.isNotOk(await next)
			} finally {
				await stop(client, server)
			}
		},
	)

	it(
		'keeps the message id of a lost publish until the store has deleted it',
		testOptions,
		() => {
			const store = new mqtt.Store()
			return runReconnect(
				{
					outgoingStore: store,
					messageIdProvider: new UniqueMessageIdProvider(),
				},
				async (client, events, secondConnect) => {
					const lost = publish(client, 'a', 'm1', { qos: 1 })
					const lostId = client.getLastMessageId()
					const delStarted = holdNextDel(store)
					client.stream.destroy()
					;(await secondConnect)()
					const finishDel = await delStarted
					client.stream.destroy()
					await new Promise<void>((resolve) => {
						client.once('close', () => resolve())
					})
					const next = publish(client, 'a', 'm2', { qos: 1 })
					assert.notEqual(client.getLastMessageId(), lostId)
					finishDel()
					assert.match((await lost)?.message, /Session lost/)
					assert.isNotOk(await next)
					assert.notInclude(events, 'm1')
				},
			)
		},
	)
})
