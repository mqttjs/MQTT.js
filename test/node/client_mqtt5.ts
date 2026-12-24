import { assert } from 'chai'
import { after, describe, it } from 'node:test'
import abstractClientTests from './abstract_client'
import { MqttServer } from './server'
import serverBuilder from './server_helpers_for_client_tests'
import getPorts from './helpers/port_list'
import mqttPacket, {
	type IAuthPacket,
	type IPublishPacket,
	type IUnsubackPacket,
} from 'mqtt-packet'
import mqtt, { type ErrorWithReasonCode } from '../../src'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import handlePacket from '../../src/lib/handlers'

const ports = getPorts(1)

describe('MQTT 5.0', () => {
	const server = serverBuilder('mqtt').listen(ports.PORTAND115)
	const config = {
		protocol: 'mqtt',
		port: ports.PORTAND115,
		protocolVersion: 5,
		properties: { maximumPacketSize: 200 },
	}

	after(() => {
		// clean up and make sure the server is no longer listening...
		if (server.listening) {
			server.close()
		}
	})

	abstractClientTests(server, config, ports)

	it(
		'topic should be complemented on receive',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				properties: {
					topicAliasMaximum: 3,
				},
			}
			const client = mqtt.connect(opts)
			let publishCount = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					assert.strictEqual(packet.properties.topicAliasMaximum, 3)
					serverClient.connack({
						reasonCode: 0,
					})
					// register topicAlias
					serverClient.publish({
						messageId: 0,
						topic: 'test1',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
					// use topicAlias
					serverClient.publish({
						messageId: 0,
						topic: '',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
					// overwrite registered topicAlias
					serverClient.publish({
						messageId: 0,
						topic: 'test2',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
					// use topicAlias
					serverClient.publish({
						messageId: 0,
						topic: '',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
				})
			}).listen(ports.PORTAND103)

			client.on('message', (topic, messagee, packet) => {
				switch (publishCount++) {
					case 0:
						assert.strictEqual(topic, 'test1')
						assert.strictEqual(packet.topic, 'test1')
						assert.strictEqual(packet.properties.topicAlias, 1)
						break
					case 1:
						assert.strictEqual(topic, 'test1')
						assert.strictEqual(packet.topic, 'test1')
						assert.strictEqual(packet.properties.topicAlias, 1)
						break
					case 2:
						assert.strictEqual(topic, 'test2')
						assert.strictEqual(packet.topic, 'test2')
						assert.strictEqual(packet.properties.topicAlias, 1)
						break
					case 3:
						assert.strictEqual(topic, 'test2')
						assert.strictEqual(packet.topic, 'test2')
						assert.strictEqual(packet.properties.topicAlias, 1)
						client.end(true, (err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
						break
				}
			})
		},
	)

	// QoS 0 is covered by 'topic should be complemented on receive'. QoS 2
	// emits from the incoming store on PUBREL, so it needs its own case.
	for (const qos of [1, 2] as const) {
		it(
			`aliased QoS ${qos} PUBLISH with an empty topic gets the alias topic`,
			{
				timeout: 15000,
			},
			function _test(t, done) {
				const client = mqtt.connect({
					host: 'localhost',
					port: ports.PORTAND103,
					protocolVersion: 5,
					properties: {
						topicAliasMaximum: 3,
					},
				})
				let received = 0
				let finished = false
				const finish = (err?: Error) => {
					if (finished) return
					finished = true
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err || err1 || err2)
						})
					})
				}
				const server2 = new MqttServer((serverClient) => {
					serverClient.on('connect', () => {
						serverClient.connack({ reasonCode: 0 })
						// register the alias, then use it with an empty topic
						serverClient.publish({
							messageId: 1,
							topic: 'alias/topic',
							payload: 'first',
							qos,
							properties: { topicAlias: 1 },
						})
						serverClient.publish({
							messageId: 2,
							topic: '',
							payload: 'second',
							qos,
							properties: { topicAlias: 1 },
						})
					})
					serverClient.on('pubrec', (packet) => {
						serverClient.pubrel({ messageId: packet.messageId })
					})
				}).listen(ports.PORTAND103)

				t.after(() => {
					if (!finished) {
						client.end(true)
						server2.close()
					}
				})

				client.on('error', finish)
				client.on('message', (topic, payload, packet) => {
					try {
						assert.strictEqual(topic, 'alias/topic')
						assert.strictEqual(packet.topic, 'alias/topic')
					} catch (err) {
						return finish(err as Error)
					}
					if (++received === 2) finish()
				})
			},
		)
	}

	it(
		'registered topic alias should automatically used if autoUseTopicAlias is true',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				autoUseTopicAlias: true,
			}
			const client = mqtt.connect(opts)

			let publishCount = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						properties: {
							topicAliasMaximum: 3,
						},
					})
				})
				serverClient.on('publish', (packet) => {
					switch (publishCount++) {
						case 0:
							assert.strictEqual(packet.topic, 'test1')
							assert.strictEqual(packet.properties.topicAlias, 1)
							break
						case 1:
							assert.strictEqual(packet.topic, '')
							assert.strictEqual(packet.properties.topicAlias, 1)
							break
						case 2:
							assert.strictEqual(packet.topic, '')
							assert.strictEqual(packet.properties.topicAlias, 1)
							client.end(true, (err1) => {
								server2.close((err2) => {
									done(err1 || err2)
								})
							})
							break
					}
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				// register topicAlias
				client.publish('test1', 'Message', {
					properties: { topicAlias: 1 },
				})
				// use topicAlias
				client.publish('', 'Message', { properties: { topicAlias: 1 } })
				// use topicAlias by autoApplyTopicAlias
				client.publish('test1', 'Message')
			})
		},
	)

	it(
		'topicAlias is automatically used if autoAssignTopicAlias is true',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				autoAssignTopicAlias: true,
			}
			const client = mqtt.connect(opts)

			let publishCount = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						properties: {
							topicAliasMaximum: 3,
						},
					})
				})
				serverClient.on('publish', (packet) => {
					switch (publishCount++) {
						case 0:
							assert.strictEqual(packet.topic, 'test1')
							assert.strictEqual(packet.properties.topicAlias, 1)
							break
						case 1:
							assert.strictEqual(packet.topic, 'test2')
							assert.strictEqual(packet.properties.topicAlias, 2)
							break
						case 2:
							assert.strictEqual(packet.topic, 'test3')
							assert.strictEqual(packet.properties.topicAlias, 3)
							break
						case 3:
							assert.strictEqual(packet.topic, '')
							assert.strictEqual(packet.properties.topicAlias, 1)
							break
						case 4:
							assert.strictEqual(packet.topic, '')
							assert.strictEqual(packet.properties.topicAlias, 3)
							break
						case 5:
							assert.strictEqual(packet.topic, 'test4')
							assert.strictEqual(packet.properties.topicAlias, 2)
							client.end(true, (err1) => {
								server2.close((err2) => {
									done(err1 || err2)
								})
							})
							break
					}
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				// register topicAlias
				client.publish('test1', 'Message')
				client.publish('test2', 'Message')
				client.publish('test3', 'Message')

				// use topicAlias
				client.publish('test1', 'Message')
				client.publish('test3', 'Message')

				// renew LRU topicAlias
				client.publish('test4', 'Message')
			})
		},
	)

	it(
		'topicAlias should be removed and topic restored on resend',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				clientId: 'cid1',
				incomingStore,
				outgoingStore,
				clean: false,
				reconnectPeriod: 100,
			}
			const client = mqtt.connect(opts)

			let connectCount = 0
			let publishCount = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					switch (connectCount++) {
						case 0:
							serverClient.connack({
								reasonCode: 0,
								sessionPresent: false,
								properties: {
									topicAliasMaximum: 3,
								},
							})
							break
						case 1:
							serverClient.connack({
								reasonCode: 0,
								sessionPresent: true,
								properties: {
									topicAliasMaximum: 3,
								},
							})
							break
					}
				})
				serverClient.on('publish', (packet) => {
					switch (publishCount++) {
						case 0:
							assert.strictEqual(packet.topic, 'test1')
							assert.strictEqual(packet.properties.topicAlias, 1)
							break
						case 1:
							assert.strictEqual(packet.topic, '')
							assert.strictEqual(packet.properties.topicAlias, 1)
							setImmediate(() => {
								serverClient.stream.destroy()
							})
							break
						case 2: {
							assert.strictEqual(packet.topic, 'test1')
							let alias1
							if (packet.properties) {
								alias1 = packet.properties.topicAlias
							}
							assert.strictEqual(alias1, undefined)
							serverClient.puback({ messageId: packet.messageId })
							break
						}
						case 3: {
							assert.strictEqual(packet.topic, 'test1')
							let alias2
							if (packet.properties) {
								alias2 = packet.properties.topicAlias
							}
							assert.strictEqual(alias2, undefined)
							serverClient.puback({ messageId: packet.messageId })
							client.end(true, (err1) => {
								server2.close((err2) => {
									done(err1 || err2)
								})
							})
							break
						}
					}
				})
			}).listen(ports.PORTAND103)

			client.once('connect', () => {
				// register topicAlias
				client.publish('test1', 'Message', {
					qos: 1,
					properties: { topicAlias: 1 },
				})
				// use topicAlias
				client.publish('', 'Message', {
					qos: 1,
					properties: { topicAlias: 1 },
				})
			})
		},
	)

	it(
		'topicAlias should be removed and topic restored on offline publish',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				clientId: 'cid1',
				incomingStore,
				outgoingStore,
				clean: false,
				reconnectPeriod: 100,
			}
			const client = mqtt.connect(opts)

			let connectCount = 0
			let publishCount = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					switch (connectCount++) {
						case 0:
							serverClient.connack({
								reasonCode: 0,
								sessionPresent: false,
								properties: {
									topicAliasMaximum: 3,
								},
							})
							setImmediate(() => {
								serverClient.stream.destroy()
							})
							break
						case 1:
							serverClient.connack({
								reasonCode: 0,
								sessionPresent: true,
								properties: {
									topicAliasMaximum: 3,
								},
							})
							break
					}
				})
				serverClient.on('publish', (packet) => {
					switch (publishCount++) {
						case 0: {
							assert.strictEqual(packet.topic, 'test1')
							let alias1
							if (packet.properties) {
								alias1 = packet.properties.topicAlias
							}
							assert.strictEqual(alias1, undefined)
							assert.strictEqual(packet.qos, 1)
							serverClient.puback({ messageId: packet.messageId })
							break
						}
						case 1: {
							assert.strictEqual(packet.topic, 'test1')
							let alias2
							if (packet.properties) {
								alias2 = packet.properties.topicAlias
							}
							assert.strictEqual(alias2, undefined)
							assert.strictEqual(packet.qos, 0)
							break
						}
						case 2: {
							assert.strictEqual(packet.topic, 'test1')
							let alias3
							if (packet.properties) {
								alias3 = packet.properties.topicAlias
							}
							assert.strictEqual(alias3, undefined)
							assert.strictEqual(packet.qos, 0)
							client.end(true, (err1) => {
								server2.close((err2) => {
									done(err1 || err2)
								})
							})
							break
						}
					}
				})
			}).listen(ports.PORTAND103)

			client.once('close', () => {
				// register topicAlias
				client.publish('test1', 'Message', {
					qos: 0,
					properties: { topicAlias: 1 },
				})
				// use topicAlias
				client.publish('', 'Message', {
					qos: 0,
					properties: { topicAlias: 1 },
				})
				client.publish('', 'Message', {
					qos: 1,
					properties: { topicAlias: 1 },
				})
			})
		},
	)

	it(
		'should error cb call if PUBLISH out of range topicAlias',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
						properties: {
							topicAliasMaximum: 3,
						},
					})
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				// register topicAlias
				client.publish(
					'test1',
					'Message',
					{ properties: { topicAlias: 4 } },
					(error) => {
						assert.strictEqual(
							error.message,
							'Sending Topic Alias out of range',
						)
						client.end(true, (err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					},
				)
			})
		},
	)

	it(
		'should error cb call and send nothing if PUBLISH topicAlias is 0',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			const published: string[] = []
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
						properties: {
							topicAliasMaximum: 3,
						},
					})
				})
				serverClient.on('publish', (packet) => {
					published.push(packet.topic.toString())
					if (packet.topic.toString() !== 'test2') return
					// Only the valid publish reached the server
					assert.deepStrictEqual(published, ['test2'])
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err1 || err2)
						})
					})
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				// [MQTT-3.3.2-8]: a Topic Alias of 0 is not allowed, with or
				// without a topic name
				client.publish(
					'test1',
					'Message',
					{ properties: { topicAlias: 0 } },
					(error1) => {
						assert.strictEqual(
							error1?.message,
							'Sending Topic Alias out of range',
						)
						client.publish(
							'',
							'Message',
							{ properties: { topicAlias: 0 } },
							(error2) => {
								assert.strictEqual(
									error2?.message,
									'Sending Topic Alias out of range',
								)
								// A later valid publish shows the connection is still open
								client.publish('test2', 'Message')
							},
						)
					},
				)
			})
		},
	)

	it(
		'should refuse unregistered topic aliases and send nothing',
		{ timeout: 15000 },
		async function _test(t) {
			const received: string[] = []
			let notifySentinelReceived: () => void
			const sentinelReceived = new Promise<void>((resolve) => {
				notifySentinelReceived = resolve
			})
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: { topicAliasMaximum: 3 },
					})
				})
				serverClient.on('publish', (packet) => {
					received.push(packet.topic.toString())
					if (packet.topic.toString() === 'after') {
						notifySentinelReceived()
					}
				})
			})
			await new Promise<void>((resolve) => {
				server2.listen(0, resolve)
			})
			const client = mqtt.connect({
				host: 'localhost',
				port: (server2.address() as AddressInfo).port,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			t.after(async () => {
				await client.endAsync(true)
				await new Promise<void>((resolve) => {
					server2.close(() => resolve())
				})
			})
			const sent: string[] = []
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'publish') {
					sent.push(packet.topic.toString())
				}
			})
			await new Promise<void>((resolve) => {
				client.once('connect', resolve)
			})

			// A registered alias must still register and then work without a topic.
			await client.publishAsync('registered', 'register', {
				properties: { topicAlias: 1 },
			})
			await client.publishAsync('', 'registered alias', {
				properties: { topicAlias: 1 },
			})

			const callbackError = await new Promise<Error | undefined>(
				(resolve) => {
					client.publish(
						'',
						'unknown alias callback',
						{ properties: { topicAlias: 2 } },
						(error) => resolve(error),
					)
				},
			)
			const asyncError = await client
				.publishAsync('', 'unknown alias async', {
					properties: { topicAlias: 3 },
				})
				.then(
					() => undefined,
					(error: Error) => error,
				)
			const qos1Error = await client
				.publishAsync('', 'unknown alias qos 1', {
					qos: 1,
					properties: { topicAlias: 2 },
				})
				.then(
					() => undefined,
					(error: Error) => error,
				)
			// Empty topics enforce the same broker-maximum range as nonempty topics.
			const aboveMaximumError = await client
				.publishAsync('', 'above maximum', {
					properties: { topicAlias: 4 },
				})
				.then(
					() => undefined,
					(error: Error) => error,
				)

			// Waiting for a later valid packet makes absence from the broker's
			// received list deterministic rather than dependent on a timer.
			await client.publishAsync('after', 'valid publish')
			await sentinelReceived

			for (const error of [callbackError, asyncError, qos1Error]) {
				assert.instanceOf(error, Error)
				assert.strictEqual(error?.message, 'Unregistered Topic Alias')
			}
			assert.strictEqual(
				aboveMaximumError?.message,
				'Sending Topic Alias out of range',
			)
			assert.deepStrictEqual(sent, ['registered', '', 'after'])
			assert.deepStrictEqual(received, ['registered', '', 'after'])
		},
	)

	it(
		'should refuse unknown QoS 0 topic aliases offline and after reconnect',
		{ timeout: 15000 },
		async function _test(t) {
			let connections = 0
			const received: string[] = []
			let notifySentinelReceived: () => void
			const sentinelReceived = new Promise<void>((resolve) => {
				notifySentinelReceived = resolve
			})
			const server2 = new MqttServer((serverClient) => {
				connections++
				const connection = connections
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
						properties: { topicAliasMaximum: 2 },
					})
				})
				serverClient.on('publish', (packet) => {
					received.push(packet.topic.toString())
					if (
						packet.topic.toString() === 'registered' &&
						connection === 1
					) {
						setImmediate(() => serverClient.stream.destroy())
					} else if (packet.topic.toString() === 'after') {
						notifySentinelReceived()
					}
				})
			})
			await new Promise<void>((resolve) => {
				server2.listen(0, resolve)
			})
			const client = mqtt.connect({
				host: 'localhost',
				port: (server2.address() as AddressInfo).port,
				protocolVersion: 5,
				reconnectPeriod: 10,
			})
			t.after(async () => {
				await client.endAsync(true)
				await new Promise<void>((resolve) => {
					server2.close(() => resolve())
				})
			})
			const sent: string[] = []
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'publish') {
					sent.push(packet.topic.toString())
				}
			})
			await new Promise<void>((resolve) => {
				client.once('connect', resolve)
			})
			const closed = new Promise<void>((resolve) => {
				client.once('close', resolve)
			})
			const reconnected = new Promise<void>((resolve) => {
				client.once('connect', resolve)
			})
			await client.publishAsync('registered', 'register', {
				properties: { topicAlias: 1 },
			})
			await closed

			const offlineError = await new Promise<Error | undefined>(
				(resolve) => {
					client.publish(
						'',
						'offline unknown alias',
						{ properties: { topicAlias: 2 } },
						(error) => resolve(error),
					)
				},
			)
			await reconnected
			const reconnectError = await client
				.publishAsync('', 'alias from previous connection', {
					properties: { topicAlias: 1 },
				})
				.then(
					() => undefined,
					(error: Error) => error,
				)
			await client.publishAsync('after', 'valid publish')
			await sentinelReceived

			for (const error of [offlineError, reconnectError]) {
				assert.instanceOf(error, Error)
				assert.strictEqual(error?.message, 'Unregistered Topic Alias')
			}
			assert.deepStrictEqual(sent, ['registered', 'after'])
			assert.deepStrictEqual(received, ['registered', 'after'])
		},
	)

	it(
		'should error cb call if PUBLISH topicAlias is 0 on topicAlias disabled by broker',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				client.publish(
					'test1',
					'Message',
					{ properties: { topicAlias: 0 } },
					(error) => {
						assert.strictEqual(
							error?.message,
							'Sending Topic Alias out of range',
						)
						client.end(true, (err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					},
				)
			})
		},
	)

	it(
		'should error cb call if PUBLISH out of range topicAlias on topicAlias disabled by broker',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
				})
			}).listen(ports.PORTAND103)

			client.on('connect', () => {
				// register topicAlias
				client.publish(
					'test1',
					'Message',
					{ properties: { topicAlias: 1 } },
					(error1) => {
						assert.strictEqual(
							error1.message,
							'Sending Topic Alias out of range',
						)
						client.publish(
							'',
							'Message',
							{ properties: { topicAlias: 1 } },
							(error2) => {
								assert.strictEqual(
									error2.message,
									'Sending Topic Alias out of range',
								)
								client.end(true, (err1) => {
									server2.close((err2) => {
										done(err1 || err2)
									})
								})
							},
						)
					},
				)
			})
		},
	)

	it(
		'should throw an error if broker PUBLISH out of range topicAlias',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				properties: {
					topicAliasMaximum: 3,
				},
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
					// register out of range topicAlias
					serverClient.publish({
						messageId: 0,
						topic: 'test1',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 4 },
					})
				})
			}).listen(ports.PORTAND103)

			client.on('error', (error) => {
				assert.strictEqual(
					error.message,
					'Received Topic Alias 4 is outside the advertised Topic Alias Maximum range 1-3',
				)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	it(
		'should throw an error if broker PUBLISH topicAlias:0',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				properties: {
					topicAliasMaximum: 3,
				},
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
					// register out of range topicAlias
					serverClient.publish({
						messageId: 0,
						topic: 'test1',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 0 },
					})
				})
			}).listen(ports.PORTAND103)

			client.on('error', (error) => {
				assert.strictEqual(
					error.message,
					'Received Topic Alias 0 is outside the advertised Topic Alias Maximum range 1-3',
				)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	it(
		'should throw an error if broker PUBLISH unregistered topicAlias',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				properties: {
					topicAliasMaximum: 3,
				},
			}
			const client = mqtt.connect(opts)
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
					// register out of range topicAlias
					serverClient.publish({
						messageId: 0,
						topic: '', // use topic alias
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 }, // in range topic alias
					})
				})
			}).listen(ports.PORTAND103)

			client.on('error', (error: ErrorWithReasonCode) => {
				assert.strictEqual(
					error.message,
					'Received unregistered Topic Alias',
				)
				// 3.3.4 3)a) codes a zero length Topic Name with no mapping as
				// 0x82 Protocol Error, not the 0x94 the out-of-range cases get
				assert.strictEqual(error.code, 130)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	// Regression test for GHSA-c8jq-r765-cq7g: a broker sending a Topic Alias to
	// a client that never advertised a Topic Alias Maximum used to dereference an
	// uninitialized receiver and crash the process with an uncaught TypeError.
	// The guard must tear the connection down and let it reconnect: returning
	// without calling the packet pump callback leaves the client wedged
	// (`connected === true`, no packets, no `close`), and ending the client would
	// hand the broker a permanent kill switch.
	it(
		'should tear down and reconnect when the broker sends an unsolicited topic alias',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				reconnectPeriod: 100,
				// deliberately no properties.topicAliasMaximum, so the client
				// does not initialize its topic alias receiver
			}
			const client = mqtt.connect(opts)

			let finished = false
			let deadline: NodeJS.Timeout

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// assertions run inside event handlers, route failures to `done`
			// instead of letting them escape the test's stack
			const check = (fn: () => void) => {
				try {
					fn()
				} catch (assertErr) {
					finish(assertErr as Error)
				}
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// broker sends a topic alias the client never allowed
					serverClient.publish({
						messageId: 0,
						topic: 'test',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
				})
			}).listen(ports.PORTAND103)

			let errors = 0
			let closes = 0
			let connects = 0

			// Without a deadline the only way to fail is the 15s test timeout,
			// which says nothing about what broke. Each stage arms the one for
			// the stage that follows it, and the message names the regression
			// plus the counters that prove it.
			const armDeadline = (ms: number, regression: string) => {
				clearTimeout(deadline)
				deadline = setTimeout(() => {
					finish(
						new Error(
							`${regression} (errors: ${errors}, closes: ${closes}, connects: ${connects})`,
						),
					)
				}, ms)
			}

			client.on('error', (err) => {
				errors++
				check(() => {
					assert.strictEqual(
						err.message,
						'Received a PUBLISH Topic Alias but no Topic Alias Maximum was advertised',
					)
					assert.strictEqual((err as ErrorWithReasonCode).code, 148)
				})
			})

			client.on('close', () => {
				closes++
				if (closes === 1) {
					armDeadline(
						2000,
						'the connection was torn down but never reconnected',
					)
				}
			})

			client.on('connect', () => {
				connects++
				if (connects < 2) {
					armDeadline(
						3000,
						'the unsolicited topic alias never tore the connection down: the client is wedged',
					)
					return
				}
				// the first connection was torn down by the guard and the
				// client came back on its own: not wedged, not terminal
				check(() => {
					assert.isAtLeast(errors, 1, 'expected a protocol error')
					assert.isAtLeast(closes, 1, 'expected the socket to close')
					assert.isFalse(client.disconnecting)
				})
				finish()
			})

			// PORTAND103 is shared with ~20 other tests in this file: if the
			// guard ever regresses to "wedged" this test times out, and without
			// this the leaked listener makes all of them fail with EADDRINUSE
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// Also GHSA-c8jq-r765-cq7g: `_write` parses the whole TCP chunk into the
	// pump queue before the first packet is handled, so a teardown that only
	// called the pump callback kept running the rest of the attacker's chunk
	// against a destroyed stream.
	it(
		'should drop the rest of the chunk after a topic alias teardown',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND114,
				protocolVersion: 5,
				// one connection only: everything asserted here is about the
				// packets that follow the bad one in the same chunk
				reconnectPeriod: 0,
				// deliberately no properties.topicAliasMaximum
			})

			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const errors: Error[] = []
			const messages: string[] = []

			// the signal below only arrives if the teardown happened at all; a
			// regression to the original wedge would otherwise hang until the
			// test timeout with nothing said about why
			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the connection was never torn down (errors: ${errors.length}, messages: ${messages.length})`,
					),
				)
			}, 2000)

			const server2 = new MqttServer((serverClient) => {
				// The client's teardown destroys its socket, and the FIN
				// arriving here is strictly later than anything the pump could
				// still do with the rest of the chunk: a leaked `message` is
				// emitted from the nextTick queue, which drains in full before
				// the event loop ever polls I/O. So this is the deterministic
				// "the pump has had its chance" signal, in place of a sleep.
				serverClient.on('close', () => {
					try {
						assert.deepStrictEqual(
							messages,
							[],
							'no message may be emitted after the teardown',
						)
						assert.strictEqual(
							errors.length,
							1,
							`expected exactly one error, got ${errors
								.map((e) => e.message)
								.join(', ')}`,
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				})

				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// written back to back so they reach the client as one
					// chunk: the bad one tears the connection down, the good
					// one must never be handled
					serverClient.publish({
						messageId: 0,
						topic: 'test',
						payload: 'Message',
						qos: 0,
						properties: { topicAlias: 1 },
					})
					serverClient.publish({
						messageId: 0,
						topic: 'after-teardown',
						payload: 'Message',
						qos: 0,
					})
				})
			}).listen(ports.PORTAND114)

			client.on('error', (err) => errors.push(err))
			client.on('message', (topic) => messages.push(topic))

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// Also GHSA-c8jq-r765-cq7g, one connection later. The packet queue is per
	// connection, but the discard used to be a field on the client that every
	// `connect()` reassigned. An application that parks inside `handleMessage`
	// and answers after a reconnect resumes the *old* connection's pump, and
	// the violation the pump then found emptied the queue of the connection
	// that had replaced it and destroyed its stream - a connection that never
	// did anything wrong.
	it(
		'should not let a violation on a closed connection touch the connection that replaced it',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const messages: string[] = []
			const errors: ErrorWithReasonCode[] = []
			const parked = new Map<string, () => void>()
			let connections = 0
			let finished = false
			let firstServerClient: any
			let liveConnectionClosed = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// Every stage of this test is driven by a callback the test itself
			// holds, so a regression stalls rather than fails. Name what is
			// missing instead of waiting out the test timeout.
			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the second connection never delivered the rest of its chunk (connections: ${connections}, messages: [${messages.join(
							', ',
						)}], errors: ${errors.length})`,
					),
				)
			}, 6000)

			const server2 = new MqttServer((serverClient) => {
				connections += 1
				const connection = connections
				if (connection === 1) {
					firstServerClient = serverClient
				} else {
					// The client destroying its stream sends a FIN, so this is
					// how the test sees the live connection being torn down by
					// the dead one's violation.
					serverClient.on('close', () => {
						liveConnectionClosed = true
					})
				}
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// Both publishes are written back to back so they reach the
					// client as one chunk: the first one parks the pump, the
					// second one stays in that connection's queue.
					if (connection === 1) {
						serverClient.publish({
							messageId: 0,
							topic: 'parked/1',
							payload: 'Message',
							qos: 0,
						})
						// the violation, judged long after this connection is
						// gone
						serverClient.publish({
							messageId: 0,
							topic: 'test',
							payload: 'Message',
							qos: 0,
							properties: { topicAlias: 1 },
						})
					} else {
						serverClient.publish({
							messageId: 0,
							topic: 'parked/2',
							payload: 'Message',
							qos: 0,
						})
						serverClient.publish({
							messageId: 0,
							topic: 'survivor',
							payload: 'Message',
							qos: 0,
						})
					}
				})
			}).listen(ports.PORTAND345)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND345,
				protocolVersion: 5,
				reconnectPeriod: 100,
				// deliberately no properties.topicAliasMaximum, so any topic
				// alias is a protocol violation
			})

			client.on('error', (err) => errors.push(err as ErrorWithReasonCode))
			client.on('message', (topic) => messages.push(topic))

			const staged = new Set<string>()

			client.handleMessage = (packet, callback) => {
				const topic = packet.topic.toString()
				// Each topic drives exactly one stage of the test. A repeat
				// means something reconnected that should not have; let it
				// through and leave the verdict to the assertions below.
				if (staged.has(topic)) {
					callback()
					return
				}
				staged.add(topic)
				if (topic === 'parked/1') {
					// Hold the first connection's pump open and drop its
					// socket, so the client reconnects while the violation
					// behind this packet is still unhandled.
					parked.set(topic, () => callback())
					firstServerClient.destroy()
					return
				}
				if (topic === 'parked/2') {
					parked.set(topic, () => callback())
					// The first connection's pump resumes here, finds the
					// topic alias, and must reach for its own queue - not this
					// connection's.
					parked.get('parked/1')()
					// `nextTick` work from that pump drains before this fires.
					setImmediate(() => parked.get('parked/2')())
					return
				}
				callback()
				if (topic !== 'survivor') return
				try {
					assert.deepStrictEqual(
						messages,
						['parked/1', 'parked/2', 'survivor'],
						"the live connection's queue must survive the dead one's violation",
					)
					// The violation is never examined at all: `work()` drops
					// what is still queued on a connection the client has
					// moved on from, so the packet reaches no handler and
					// there is nothing to reject. Reporting a protocol error
					// against a connection that no longer exists would tell
					// the application about a stream it can no longer act on.
					// What this test guards is unchanged: whatever the dead
					// connection was carrying must not reach the live one.
					assert.deepStrictEqual(
						errors.map((err) => err.message),
						[],
						`a packet queued on the dead connection must not surface on the live one, got [${errors
							.map((err) => err.message)
							.join(', ')}]`,
					)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				// The teardown the violation would trigger is a `destroy()` on
				// the client's stream: its FIN reaches the server within a
				// poll, and a reconnect would follow 100ms later. Give both
				// well over their time before calling the live connection
				// untouched.
				setTimeout(() => {
					try {
						assert.isFalse(
							liveConnectionClosed,
							'the live connection must not be torn down by a violation on the connection it replaced',
						)
						assert.strictEqual(
							connections,
							2,
							'the live connection must not have been torn down',
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				}, 400)
			}

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// Round 8. The packet queue is per connection, but nothing stopped `work()`
	// from handing a queued packet to a handler after the client had already
	// moved on to a later connection. A CONNACK parked behind a slow
	// `handleMessage` is then judged against the connection that replaced it:
	// the duplicate-CONNACK gate (GHSA-8phv-jwjm-93rr) fires on a healthy
	// connection and tears it down, so the fix for one advisory became a way to
	// trigger the teardown of another.
	it(
		'should drop packets queued on a connection the client has moved on from',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const errors: ErrorWithReasonCode[] = []
			let connections = 0
			let connectEvents = 0
			let finished = false
			let firstServerClient: any
			let liveConnectionClosed = false
			let releaseParked: (() => void) | null = null

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the second connection never settled (connections: ${connections}, connects: ${connectEvents}, errors: [${errors
							.map((err) => err.message)
							.join(', ')}])`,
					),
				)
			}, 6000)

			const server2 = new MqttServer((serverClient) => {
				connections += 1
				const connection = connections
				if (connection === 1) {
					firstServerClient = serverClient
				} else {
					// the client destroying its stream sends a FIN, so this is
					// how the test sees a teardown of the live connection
					serverClient.on('close', () => {
						liveConnectionClosed = true
					})
				}
				serverClient.on('connect', () => {
					if (connection !== 1) {
						serverClient.connack({ reasonCode: 0 })
						return
					}
					// One chunk, parsed in full before its first packet is
					// handled: the CONNACK is accepted, the PUBLISH parks the
					// pump, and the second CONNACK stays queued on this
					// connection until the application answers.
					serverClient.stream.write(
						Buffer.concat([
							mqttPacket.generate(
								{ cmd: 'connack', reasonCode: 0 } as any,
								{ protocolVersion: 5 },
							),
							mqttPacket.generate(
								{
									cmd: 'publish',
									topic: 'parked',
									payload: Buffer.from('Message'),
									qos: 0,
									retain: false,
									dup: false,
								} as IPublishPacket,
								{ protocolVersion: 5 },
							),
							mqttPacket.generate(
								{ cmd: 'connack', reasonCode: 0 } as any,
								{ protocolVersion: 5 },
							),
						]),
					)
				})
			}).listen(ports.PORTAND349)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND349,
				protocolVersion: 5,
				reconnectPeriod: 100,
			})

			client.on('error', (err) => errors.push(err as ErrorWithReasonCode))

			client.handleMessage = (packet, callback) => {
				if (packet.topic.toString() !== 'parked' || releaseParked) {
					callback()
					return
				}
				// Hold this connection's pump open and drop its socket, so the
				// client reconnects while the CONNACK behind this packet is
				// still queued.
				releaseParked = () => callback()
				firstServerClient.destroy()
			}

			client.on('connect', () => {
				connectEvents += 1
				if (connectEvents !== 2) return
				// The dead connection's pump resumes here and reaches its
				// queued CONNACK. It must find nothing to do.
				setImmediate(() => releaseParked?.())
				setTimeout(() => {
					try {
						assert.isFalse(
							liveConnectionClosed,
							'a packet queued on the dead connection must not tear down the connection that replaced it',
						)
						assert.strictEqual(
							connections,
							2,
							'the live connection must not have been torn down',
						)
						assert.strictEqual(
							connectEvents,
							2,
							'a queued CONNACK must not re-run `_onConnect` on a later connection',
						)
						assert.deepStrictEqual(
							errors.map((err) => err.code),
							[],
							`no error was expected, got [${errors
								.map((err) => err.message)
								.join(', ')}]`,
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				}, 600)
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// Round 8. `rejectAuth` tore the connection down unconditionally, but
	// `client.handleAuth` is application-overridable and answers through a
	// callback: one that fetches a token answers whenever the token arrives.
	// By then the client may be on a later connection, and the teardown lands
	// on a stream that never saw the AUTH. The `work()` guard above cannot
	// catch this one - the callback runs outside the pump loop entirely.
	it(
		'should not let a parked auth exchange tear down the connection that replaced it',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const errors: ErrorWithReasonCode[] = []
			let connections = 0
			let connectEvents = 0
			let finished = false
			let firstServerClient: any
			let liveConnectionClosed = false
			let releaseAuth: ((err: Error) => void) | null = null

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the second connection never settled (connections: ${connections}, connects: ${connectEvents}, errors: [${errors
							.map((err) => err.message)
							.join(', ')}])`,
					),
				)
			}, 6000)

			const server2 = new MqttServer((serverClient) => {
				connections += 1
				const connection = connections
				if (connection === 1) {
					firstServerClient = serverClient
				} else {
					serverClient.on('close', () => {
						liveConnectionClosed = true
					})
				}
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: { authenticationMethod: 'test' },
					})
					if (connection !== 1) return
					// an AUTH the application will only answer once this
					// connection is gone
					serverClient.stream.write(
						mqttPacket.generate(
							{
								cmd: 'auth',
								reasonCode: 24,
								properties: { authenticationMethod: 'test' },
							} as IAuthPacket,
							{ protocolVersion: 5 },
						),
					)
				})
			}).listen(ports.PORTAND350)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND350,
				protocolVersion: 5,
				reconnectPeriod: 100,
				properties: { authenticationMethod: 'test' },
			})

			client.on('error', (err) => errors.push(err as ErrorWithReasonCode))

			client.handleAuth = (packet, callback) => {
				if (releaseAuth) return
				// park the exchange and drop the socket it belongs to
				releaseAuth = callback as (err: Error) => void
				firstServerClient.destroy()
			}

			client.on('connect', () => {
				connectEvents += 1
				if (connectEvents !== 2) return
				// Refusing the parked exchange now must report the error
				// without touching the connection that replaced it.
				setImmediate(() =>
					releaseAuth?.(new Error('answered too late')),
				)
				setTimeout(() => {
					try {
						assert.isFalse(
							liveConnectionClosed,
							'a parked auth exchange must not tear down the connection that replaced it',
						)
						assert.strictEqual(
							connections,
							2,
							'the live connection must not have been torn down',
						)
						assert.deepStrictEqual(
							errors.map((err) => err.message),
							['answered too late'],
							'the application must still be told the exchange failed',
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				}, 600)
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// Round 8. `done` is the pump callback that completes the pending `_write`.
	// The ack path deliberately leaves the connection up, so skipping `done`
	// wedges a live socket for good: it keeps pinging, never reconnects, and no
	// later packet is ever handled - the GHSA-c8jq-r765-cq7g wedge reached
	// through an application `error` listener instead of a broker.
	it('should complete the pending write when an ack error listener throws', () => {
		let doneCalls = 0
		const client: any = new EventEmitter()
		client.log = () => {}
		client.options = { protocolVersion: 5 }
		client.reschedulePing = () => {}
		client.outgoing = {
			1: { cmd: 'publish', volatile: false, cb: () => {} },
		}
		client.on('error', () => {
			throw new Error('listener blew up')
		})

		assert.throws(
			() =>
				handlePacket(
					client,
					{
						cmd: 'suback',
						messageId: 1,
						granted: [0],
						length: 3,
					} as any,
					() => {
						doneCalls += 1
					},
				),
			/listener blew up/,
		)
		assert.strictEqual(
			doneCalls,
			1,
			'the pump callback must run even though the error listener threw',
		)
	})

	it(
		'should throw an error if there is Auth Data with no Auth Method',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND115,
				protocolVersion: 5,
				properties: { authenticationData: Buffer.from([1, 2, 3, 4]) },
			}
			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.strictEqual(
					error.message,
					'Packet has no Authentication Method',
				)
				// client will not be connected, so we will call done.
				assert.isTrue(
					client.disconnected,
					'validate client is disconnected',
				)
				client.end(true, done)
			})
		},
	)

	it('should refuse No Local on a shared subscription and send no SUBSCRIBE', async () => {
		// [MQTT-3.8.3-4]: No Local on a Shared Subscription is a Protocol
		// Error, so the broker would close the connection
		const client = mqtt.connect({
			host: 'localhost',
			port: ports.PORTAND115,
			protocolVersion: 5,
			reconnectPeriod: 1000,
		})
		await new Promise((resolve) => {
			client.once('connect', resolve)
		})
		const sent: string[][] = []
		client.on('packetsend', (packet) => {
			if (packet.cmd === 'subscribe') {
				sent.push(packet.subscriptions.map((sub) => sub.topic))
			}
		})
		const subscribeError = (
			topic: string | mqtt.ISubscriptionMap,
			opts?: mqtt.IClientSubscribeOptions,
		) =>
			client.subscribeAsync(topic, opts).then(
				() => null,
				(err: Error) => err,
			)

		try {
			const err1 = await subscribeError('$share/group/a', {
				qos: 1,
				nl: true,
			})
			assert.strictEqual(
				err1?.message,
				'No Local is not allowed on shared subscription $share/group/a',
			)
			const err2 = await subscribeError({
				b: { qos: 0, nl: true },
				'$share/group/c': { qos: 0, nl: true },
			})
			assert.strictEqual(
				err2?.message,
				'No Local is not allowed on shared subscription $share/group/c',
			)
			const err3 = await subscribeError(
				// an undefined map entry falls back to the shared options
				{ '$share/group/d': undefined },
				{ qos: 1, nl: true },
			)
			assert.strictEqual(
				err3?.message,
				'No Local is not allowed on shared subscription $share/group/d',
			)
			assert.deepEqual(sent, [], 'a SUBSCRIBE was sent')
			assert.deepEqual(client['_resubscribeTopics'], {})

			// No Local stays allowed on a non-shared subscription, and a
			// shared subscription without it is still sent
			assert.isNull(
				await subscribeError({
					b: { qos: 0, nl: true },
					'$share/group/c': { qos: 0, nl: false },
				}),
			)
			assert.deepEqual(sent, [['b', '$share/group/c']])
		} finally {
			await client.endAsync(true)
		}
	})

	it(
		'auth packet',
		{
			timeout: 2500,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND115,
				protocolVersion: 5,
				properties: { authenticationMethod: 'json' },
				authPacket: {},
				manualConnect: true,
			}
			let authSent = false

			const client = mqtt.connect(opts)
			server.once('client', (c) => {
				// this test is flaky, there is a race condition
				// that could make the test fail as the auth packet
				// is sent by the client even before connack so it could arrive before
				// the clientServer is listening for the auth packet. To avoid this
				// if the event is not emitted we simply check if
				// the auth packet is sent after 1 second.
				let closeTimeout = setTimeout(() => {
					assert.isTrue(authSent)
					closeTimeout = null
					client.end(true, done)
				}, 1000)

				c.on('auth', (packet) => {
					if (closeTimeout) {
						clearTimeout(closeTimeout)
						client.end(done)
					}
				})
			})
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'auth') {
					authSent = true
				}
			})

			client.connect()
		},
	)

	it(
		'should reject an unsolicited auth packet received after connack',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			let deadline: NodeJS.Timeout
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// unsolicited "Continue authentication" from the broker
					serverClient.auth({ reasonCode: 24 })
				})
			}).listen(ports.PORTAND121)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND121,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})

			let errored = false

			// `connect` itself is expected here: the AUTH rides in the same
			// chunk as the connack. What must not happen is the connection
			// surviving it. Without this a regressed guard leaves the test
			// hanging to its 5s timeout instead of saying what went wrong.
			client.once('connect', () => {
				deadline = setTimeout(
					() =>
						finish(
							new Error(
								errored
									? 'the unsolicited auth packet raised an error but did not tear the connection down'
									: 'the unsolicited auth packet was accepted: no error emitted',
							),
						),
					500,
				)
			})

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: Auth packet received but enhanced authentication was not requested',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				// the connection must go down, not just raise an error and let
				// the broker keep sending
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should reject an unsolicited auth packet received before connack',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					// no connack at all, just the auth packet
					serverClient.auth({ reasonCode: 24 })
				})
			}).listen(ports.PORTAND122)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND122,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})

			// no connack is ever sent, so connecting at all means the
			// unsolicited AUTH was taken for a finished handshake
			client.once('connect', () =>
				finish(
					new Error(
						'the unsolicited auth packet was accepted and the client connected',
					),
				),
			)

			// and if it is accepted silently nothing happens at all, so fail
			// readably rather than hang to the test's 5s timeout
			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the unsolicited auth packet raised an error but did not tear the connection down'
								: 'the unsolicited auth packet was not rejected: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: Auth packet received but enhanced authentication was not requested',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should drop the rest of the chunk it rejected an unsolicited auth packet in',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let settle: NodeJS.Timeout
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				clearTimeout(settle)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// one write, so both packets are parsed out of the same
					// chunk before either is handled: rejecting the unsolicited
					// AUTH has to throw the PUBLISH behind it away instead of
					// running it against the stream it just destroyed
					serverClient.stream.write(
						Buffer.concat([
							mqttPacket.generate(
								{ cmd: 'auth', reasonCode: 24 } as IAuthPacket,
								{ protocolVersion: 5 },
							),
							mqttPacket.generate(
								{
									cmd: 'publish',
									topic: 'after-teardown',
									payload: Buffer.from('nope'),
									qos: 0,
									retain: false,
									dup: false,
								} as IPublishPacket,
								{ protocolVersion: 5 },
							),
						]),
					)
				})
			}).listen(ports.PORTAND347)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND347,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})

			client.on('message', (topic) =>
				finish(
					new Error(
						`a message on "${topic}" was handled after the connection was torn down`,
					),
				),
			)

			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the unsolicited auth packet raised an error but did not tear the connection down'
								: 'the unsolicited auth packet was not rejected: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: Auth packet received but enhanced authentication was not requested',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				client.once('close', () => {
					clearTimeout(deadline)
					// leave the pump the time it would need to run the
					// discarded PUBLISH: the `message` listener above fails
					// the test if it ever does
					settle = setTimeout(() => finish(), 300)
				})
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should reject an auth packet whose authentication method is not the one sent in connect',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// MQTT-4.12.0-3: switching the method mid-exchange is a
					// protocol violation, and would otherwise reach handleAuth
					serverClient.auth({
						reasonCode: 24,
						properties: { authenticationMethod: 'weaker' },
					})
				})
			}).listen(ports.PORTAND126)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND126,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			// must never run: the guard refuses the packet before it gets here
			client.handleAuth = () => {
				finish(
					new Error(
						'a mismatched Authentication Method reached handleAuth',
					),
				)
			}

			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the mismatched Authentication Method raised an error but did not tear the connection down'
								: 'the mismatched Authentication Method was accepted: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: Auth packet Authentication Method does not match the "json" sent in CONNECT',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should emit an error when handleAuth provides no packet to continue the auth exchange',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.auth({
						reasonCode: 24,
						properties: { authenticationMethod: 'json' },
					})
				})
			}).listen(ports.PORTAND123)

			// enhanced auth is requested but the default handleAuth
			// completes without providing a packet
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND123,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the missing continuation packet raised an error but did not tear the connection down'
								: 'the missing continuation packet was accepted: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: No auth packet to continue the authentication exchange',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				// the exchange cannot continue and the connack timer is already
				// cleared, so the socket must not be left up
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should tear down when handleAuth reports an error',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.auth({
						reasonCode: 24,
						properties: { authenticationMethod: 'json' },
					})
				})
			}).listen(ports.PORTAND128)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND128,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			client.handleAuth = (packet, callback) => {
				callback(new Error('handleAuth said no'))
			}

			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the handleAuth error did not tear the connection down'
								: 'the handleAuth error was swallowed: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error) => {
				errored = true
				try {
					// the application's own error reaches it unchanged
					assert.strictEqual(error.message, 'handleAuth said no')
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				// the exchange cannot go on and the connack timer is already
				// cleared, so the socket must not be left up
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should send the packet returned by a custom handleAuth',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.auth({
						reasonCode: 24,
						properties: { authenticationMethod: 'json' },
					})
				})
				serverClient.on('auth', (packet) => {
					try {
						assert.strictEqual(packet.reasonCode, 24)
						assert.strictEqual(
							packet.properties.authenticationMethod,
							'json',
						)
						finish()
					} catch (error) {
						finish(error)
					}
				})
			}).listen(ports.PORTAND124)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND124,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			client.handleAuth = (packet, callback) => {
				callback(null, {
					cmd: 'auth',
					reasonCode: 24,
					properties: {
						authenticationMethod: 'json',
						authenticationData: Buffer.from('continue'),
					},
				})
			}

			client.on('error', (error) => finish(error))

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should stay connected on an auth packet with reason code 0',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// MQTT 5 3.15.2.1: reason code 0 on AUTH is "Success", the
					// broker signing off on the authentication, not a refusal
					serverClient.auth({
						reasonCode: 0,
						properties: { authenticationMethod: 'json' },
					})
				})
			}).listen(ports.PORTAND125)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND125,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			client.once('error', (error) =>
				finish(
					new Error(
						`a successful auth exchange must not emit an error, got: ${error.message}`,
					),
				),
			)
			client.once('close', () =>
				finish(
					new Error(
						'a successful auth exchange must not tear the connection down',
					),
				),
			)

			// give the AUTH time to arrive and be handled, then check the
			// connection is still up
			client.once('connect', () => {
				setTimeout(() => {
					try {
						assert.isTrue(
							client.connected,
							'client should still be connected',
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				}, 300)
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should emit an error and tear down on an auth reason code a broker may not send',
		{
			timeout: 5000,
		},
		function _test(t, done) {
			let finished = false
			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, () => {
					server2.close(() => done(err))
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// 25 is "Re-authenticate", which only a client may send
					serverClient.auth({
						reasonCode: 25,
						properties: { authenticationMethod: 'json' },
					})
				})
			}).listen(ports.PORTAND127)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND127,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { authenticationMethod: 'json' },
			})

			let errored = false
			const deadline = setTimeout(
				() =>
					finish(
						new Error(
							errored
								? 'the invalid auth reason code raised an error but did not tear the connection down'
								: 'the invalid auth reason code was accepted: no error emitted',
						),
					),
				1500,
			)

			client.once('error', (error: ErrorWithReasonCode) => {
				errored = true
				try {
					assert.strictEqual(
						error.message,
						'Protocol error: Auth packet reason code 25 is not one a broker may send',
					)
					assert.strictEqual(error.code, 130)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				// the exchange is over: the socket must not be left up
				client.once('close', () => finish())
			})

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'Maximum Packet Size',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND115,
				protocolVersion: 5,
				properties: { maximumPacketSize: 1 },
			}
			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.include(error.message, 'exceeding packets size connack')
				assert.include(error.message, 'maximumPacketSize is 1')
				assert.strictEqual((error as ErrorWithReasonCode).code, 149)
				client.end(true, done)
			})
		},
	)

	it(
		'Change values of some properties by server response',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						properties: {
							serverKeepAlive: 16,
							maximumPacketSize: 95,
						},
					})
				})
			}).listen(ports.PORTAND116)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND116,
				protocolVersion: 5,
				properties: {
					topicAliasMaximum: 10,
					// serverKeepAlive: 11,
					maximumPacketSize: 100,
				},
			}
			const client = mqtt.connect(opts)
			client.on('connect', () => {
				// the broker values are the ones in use on this connection...
				assert.strictEqual(client.keepalive, 16)
				assert.strictEqual(client.keepaliveManager.keepalive, 16000)
				// ...but they are never merged into the user options
				assert.strictEqual(client.options.keepalive, 60)
				assert.strictEqual(
					client.options.properties.maximumPacketSize,
					100,
				)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	// 3.2.2.3: a repeated CONNACK property other than User Property is a
	// Protocol Error. 4.13: a property cut short is a Malformed Packet.
	const connackWithProperties = (properties: number[], reasonCode = 0) =>
		Buffer.from([
			0x20,
			// flags, reason code and the property length byte
			3 + properties.length,
			0x00,
			reasonCode,
			properties.length,
			...properties,
		])
	/** User Property "k" with a one-character value. */
	const userProperty = (value: string) => [
		0x26,
		0x00,
		0x01,
		0x6b,
		0x00,
		0x01,
		value.charCodeAt(0),
	]

	for (const { name, properties, port, code, reason } of [
		{
			name: 'serverKeepAlive',
			properties: [0x13, 0x00, 0x05, 0x13, 0x00, 0x06],
			port: ports.PORTAND353,
			code: 130,
			reason: 'serverKeepAlive included more than once',
		},
		{
			// a repeat that does not throw: it only turns off the QoS check
			name: 'maximumQoS',
			properties: [0x24, 0x01, 0x24, 0x00],
			port: ports.PORTAND354,
			code: 130,
			reason: 'maximumQoS included more than once',
		},
		{
			// mqtt-packet parses it as -1
			name: 'serverKeepAlive',
			properties: [0x13, 0x01],
			port: ports.PORTAND358,
			code: 129,
			reason: 'serverKeepAlive cut short',
		},
		{
			name: 'receiveMaximum',
			properties: [0x21],
			port: ports.PORTAND359,
			code: 129,
			reason: 'receiveMaximum cut short',
		},
	]) {
		it(
			`should reject a CONNACK with ${reason}`,
			{ timeout: 5000 },
			function _test(t, done) {
				const server2 = new MqttServer((serverClient) => {
					serverClient.on('connect', () => {
						serverClient.stream.write(
							connackWithProperties(properties),
						)
					})
				}).listen(port)
				const client = mqtt.connect({
					host: 'localhost',
					port,
					protocolVersion: 5,
					reconnectPeriod: 0,
				})
				let error: ErrorWithReasonCode
				let finished = false
				const finish = (err?: Error) => {
					if (finished) return
					finished = true
					client.end(true, () => server2.close(() => done(err)))
				}
				client.on('connect', () => {
					finish(
						new Error(`a CONNACK with ${name} in error connected`),
					)
				})
				client.on('error', (err: ErrorWithReasonCode) => {
					error = err
				})
				client.on('close', () => {
					try {
						assert.strictEqual(error?.code, code)
						assert.include(error.message, reason)
						assert.isFalse(client.connected)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				})
			},
		)
	}

	it(
		'should drop a PUBLISH in the same chunk as a CONNACK with a repeated property',
		{ timeout: 5000 },
		function _test(t, done) {
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.stream.write(
						Buffer.concat([
							connackWithProperties([
								0x13, 0x00, 0x05, 0x13, 0x00, 0x06,
							]),
							mqttPacket.generate(
								{
									cmd: 'publish',
									topic: 'after/teardown',
									payload: 'x',
									qos: 0,
									dup: false,
									retain: false,
								},
								{ protocolVersion: 5 },
							),
						]),
					)
				})
			}).listen(ports.PORTAND355)
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND355,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			let delivered: string
			client.on('error', () => {})
			client.on('message', (topic) => {
				delivered = topic
			})
			client.on('close', () => {
				// the PUBLISH would be handled on the tick after the CONNACK
				setImmediate(() =>
					client.end(true, () =>
						server2.close(() =>
							done(
								delivered &&
									new Error(
										`delivered ${delivered} after the teardown`,
									),
							),
						),
					),
				)
			})
		},
	)

	it(
		'should not reconnect after a refused CONNACK that repeats a property',
		{ timeout: 5000 },
		function _test(t, done) {
			let connects = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					connects++
					serverClient.stream.write(
						// 0x86 Bad User Name or Password
						connackWithProperties(
							[0x13, 0x00, 0x05, 0x13, 0x00, 0x06],
							0x86,
						),
					)
				})
			}).listen(ports.PORTAND357)
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND357,
				protocolVersion: 5,
				reconnectPeriod: 10,
			})
			client.on('error', () => {})
			client.once('close', () => {
				setTimeout(() => {
					client.end(true, () =>
						server2.close(() =>
							done(
								connects !== 1 &&
									new Error(`connected ${connects} times`),
							),
						),
					)
				}, 200)
			})
		},
	)

	it(
		'should reconnect after a refused CONNACK that repeats a property with reconnectOnConnackError',
		{ timeout: 5000 },
		function _test(t, done) {
			let connects = 0
			let code: number | string
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					connects++
					if (connects === 2) {
						client.end(true, () =>
							server2.close(() =>
								done(
									// a plain refusal, code 0x86, also reconnects
									code !== 0x82 &&
										new Error(`refused with code ${code}`),
								),
							),
						)
						return
					}
					serverClient.stream.write(
						// 0x86 Bad User Name or Password
						connackWithProperties(
							[0x13, 0x00, 0x05, 0x13, 0x00, 0x06],
							0x86,
						),
					)
				})
			}).listen(ports.PORTAND360)
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND360,
				protocolVersion: 5,
				reconnectPeriod: 10,
				reconnectOnConnackError: true,
			})
			client.on('error', (err: ErrorWithReasonCode) => {
				code = err.code
			})
		},
	)

	it(
		'should accept a CONNACK that repeats a User Property',
		{ timeout: 5000 },
		function _test(t, done) {
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.stream.write(
						connackWithProperties([
							...userProperty('a'),
							...userProperty('b'),
						]),
					)
				})
			}).listen(ports.PORTAND356)
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND356,
				protocolVersion: 5,
				reconnectPeriod: 0,
			})
			const finish = (err?: Error) =>
				client.end(true, () => server2.close(() => done(err)))
			client.on('error', finish)
			client.on('connect', (connack) => {
				try {
					assert.deepEqual(connack.properties.userProperties, {
						k: ['a', 'b'],
					})
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				finish()
			})
		},
	)

	it(
		'should not write CONNACK properties into the user options object',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false
			let client2: mqtt.MqttClient

			const closeAll = (err?: Error) => {
				evilServer.close(() => {
					benignServer.close((err2) => {
						done(err || err2)
					})
				})
			}

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, () => {
					if (!client2) {
						return closeAll(err)
					}
					client2.end(true, () => closeAll(err))
				})
			}

			// asserting straight inside an event handler turns a regression into
			// a 15s timeout, the throw never reaches the test runner
			const check = (fn: () => void) => {
				try {
					fn()
					return true
				} catch (err) {
					finish(err as Error)
					return false
				}
			}

			const evilServer = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: {
							serverKeepAlive: 16,
							maximumPacketSize: 1,
						},
					})
				})
			}).listen(ports.PORTAND330)

			const benignServer = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
				})
			}).listen(ports.PORTAND331)

			// the very same object is later reused for a second client, as
			// applications sharing a config factory do
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND330,
				protocolVersion: 5,
				keepalive: 30,
				reconnectPeriod: 0,
			}

			const client = mqtt.connect(opts)

			client.on('error', (err) => finish(err))

			client.on('connect', () => {
				if (
					!check(() => {
						assert.strictEqual(client.keepalive, 16)
						assert.strictEqual(opts.keepalive, 30)
						assert.isUndefined(opts.properties)
					})
				) {
					return
				}

				client.end(true, () => {
					opts.port = ports.PORTAND331
					client2 = mqtt.connect(opts)
					client2.on('error', (err) => finish(err))
					client2.on('connect', () => {
						check(() => {
							assert.strictEqual(client2.keepalive, 30)
						})
						finish()
					})
				})
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave both ports bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					client2?.end(true)
					evilServer.close()
					benignServer.close()
				}
			})
		},
	)

	// The other direction: the connect packet is built from the user options and
	// then written into - `topicAliasMaximum` used to be stored straight back
	// into the caller's own properties object.
	it(
		'should not write connect packet properties into the user options object',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
				})
			}).listen(ports.PORTAND337)

			const properties: mqtt.IClientOptions['properties'] = {
				topicAliasMaximum: 3,
			}
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND337,
				protocolVersion: 5,
				reconnectPeriod: 0,
				// the connect packet is written from inside `connect()`, so the
				// listener has to be attached before that runs
				manualConnect: true,
				properties,
			}

			const client = mqtt.connect(opts)
			client.on('error', (error) => finish(error))
			client.on('packetsend', (packet) => {
				if (packet.cmd !== 'connect') {
					return
				}
				try {
					assert.notStrictEqual(
						packet.properties,
						properties,
						'the connect packet must not be written into the caller object',
					)
					assert.strictEqual(packet.properties.topicAliasMaximum, 3)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			client.connect()

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should not apply the broker maximum packet size to inbound packets',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// the CONNACK `Maximum Packet Size` (§3.2.2.3.6) is what the broker
			// accepts, it says nothing about what the broker may send us
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: { maximumPacketSize: 1 },
					})
					serverClient.publish({
						messageId: 0,
						topic: 'a/b',
						payload: 'a payload longer than 1 byte',
						qos: 0,
					})
				})
			}).listen(ports.PORTAND332)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND332,
				protocolVersion: 5,
				reconnectPeriod: 0,
			}

			const client = mqtt.connect(opts)
			client.on('error', (error) => finish(error))
			client.on('message', (topic, payload) => {
				try {
					assert.strictEqual(topic, 'a/b')
					assert.strictEqual(
						payload.toString(),
						'a payload longer than 1 byte',
					)
					assert.strictEqual(
						client.serverProperties.maximumPacketSize,
						1,
					)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should use the Server Keep Alive when keepalive is disabled',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: { serverKeepAlive: 1 },
					})
				})
				serverClient.on('pingreq', () => {
					serverClient.pingresp()
					finish()
				})
			}).listen(ports.PORTAND335)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND335,
				protocolVersion: 5,
				keepalive: 0,
				reconnectPeriod: 0,
			}

			const client = mqtt.connect(opts)
			client.on('error', (error) => finish(error))
			client.on('close', () =>
				finish(new Error('closed before sending a PINGREQ')),
			)
			client.on('connect', () => {
				try {
					assert.strictEqual(client.keepalive, 1)
					assert.strictEqual(client.keepaliveManager.keepalive, 1000)
					assert.strictEqual(client.options.keepalive, 0)
				} catch (err) {
					return finish(err as Error)
				}
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it('should keep the configured keepalive on a Server Keep Alive of 0', function _test(t, done) {
		const server2 = new MqttServer((serverClient) => {
			serverClient.on('connect', () => {
				serverClient.connack({
					reasonCode: 0,
					properties: { serverKeepAlive: 0 },
				})
			})
		}).listen(0)

		const client = mqtt.connect({
			host: 'localhost',
			port: (server2.address() as AddressInfo).port,
			protocolVersion: 5,
			keepalive: 30,
			reconnectPeriod: 0,
		})
		t.after(() => {
			client.end(true)
			server2.close()
		})
		client.on('error', (error) => done(error))
		client.on('connect', () => {
			try {
				assert.strictEqual(client.keepalive, 30)
				assert.strictEqual(client.keepaliveManager.keepalive, 30000)
			} catch (err) {
				return done(err as Error)
			}
			done()
		})
	})

	it(
		'should reconnect after receiving a packet over the configured maximum size',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			let connects = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					connects++
					serverClient.connack({ reasonCode: 0 })
					if (connects === 1) {
						serverClient.publish({
							messageId: 0,
							topic: 'a/b',
							payload: 'a payload longer than 10 bytes',
							qos: 0,
						})
					}
				})
			}).listen(ports.PORTAND336)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND336,
				protocolVersion: 5,
				reconnectPeriod: 100,
				properties: { maximumPacketSize: 10 },
			}

			let errors = 0
			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				errors++
				try {
					assert.include(
						error.message,
						'exceeding packets size publish',
					)
					assert.include(error.message, 'maximumPacketSize is 10')
					assert.strictEqual((error as ErrorWithReasonCode).code, 149)
				} catch (err) {
					finish(err as Error)
				}
			})
			client.on('connect', () => {
				if (connects < 2) {
					return
				}
				try {
					// the client reconnected on its own: an oversized packet is
					// not a kill switch a hostile broker can pull
					assert.strictEqual(errors, 1)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should drop the rest of the chunk an oversized packet came in',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let settle: NodeJS.Timeout
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(settle)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// one write, so both packets are parsed out of the same
					// chunk before either is handled: dropping the connection
					// over the first has to throw the second away instead of
					// handling it against the stream it just destroyed
					serverClient.stream.write(
						Buffer.concat([
							mqttPacket.generate(
								{
									cmd: 'publish',
									topic: 'a/b',
									payload: Buffer.from(
										'a payload longer than 30 bytes, by a lot',
									),
									qos: 0,
									retain: false,
									dup: false,
								} as IPublishPacket,
								{ protocolVersion: 5 },
							),
							mqttPacket.generate(
								{
									cmd: 'publish',
									topic: 'ok',
									payload: Buffer.from('y'),
									qos: 0,
									retain: false,
									dup: false,
								} as IPublishPacket,
								{ protocolVersion: 5 },
							),
						]),
					)
				})
			}).listen(ports.PORTAND348)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND348,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties: { maximumPacketSize: 30 },
			})

			client.on('message', (topic) =>
				finish(
					new Error(
						`a message on "${topic}" was handled after the connection was torn down`,
					),
				),
			)

			client.once('error', (error) => {
				try {
					assert.include(
						error.message,
						'exceeding packets size publish',
					)
					assert.strictEqual((error as ErrorWithReasonCode).code, 149)
				} catch (err) {
					return finish(err as Error)
				}
				// leave the pump the time it would need to run the discarded
				// PUBLISH: the `message` listener above fails the test if it
				// ever does
				settle = setTimeout(() => finish(), 300)
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should keep enforcing the configured maximum packet size when the broker sends a bigger one',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						properties: { maximumPacketSize: 1000 },
					})
					serverClient.publish({
						messageId: 0,
						topic: 'a/b',
						payload: 'a payload longer than 10 bytes',
						qos: 0,
					})
				})
			}).listen(ports.PORTAND333)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND333,
				protocolVersion: 5,
				reconnectPeriod: 0,
				// comfortably above the CONNACK, well below the PUBLISH
				properties: { maximumPacketSize: 20 },
			}

			const client = mqtt.connect(opts)
			// a regression accepts the packet instead of raising, and waiting
			// only for `error` would turn that into a 15s timeout
			client.on('message', () => {
				finish(
					new Error(
						'the oversized packet was accepted: the broker limit replaced the configured one',
					),
				)
			})
			client.on('error', (error) => {
				try {
					assert.include(
						error.message,
						'exceeding packets size publish',
					)
					// the configured limit, not the bigger one the broker sent
					assert.include(error.message, 'maximumPacketSize is 20')
					assert.strictEqual((error as ErrorWithReasonCode).code, 149)
					assert.strictEqual(
						client.options.properties.maximumPacketSize,
						20,
					)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should count the fixed header towards the maximum packet size',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// This PUBLISH has a Remaining Length of 16: 2 topic length + 3
			// topic + 1 empty property length + 10 payload. On the wire it is 18
			// bytes, the fixed header byte and the single byte encoding the
			// Remaining Length included, and it is the wire size that `Maximum
			// Packet Size` bounds (§3.1.2.11.4, §2.1.4).
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.publish({
						messageId: 0,
						topic: 'a/b',
						payload: '0123456789',
						qos: 0,
					})
				})
			}).listen(ports.PORTAND340)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND340,
				protocolVersion: 5,
				reconnectPeriod: 0,
				// exactly the Remaining Length of that PUBLISH: comparing
				// against that alone used to let 2 bytes too many through
				properties: { maximumPacketSize: 16 },
			}

			const client = mqtt.connect(opts)
			// a regression accepts the packet instead of raising, and waiting
			// only for `error` would turn that into a 15s timeout
			client.on('message', () => {
				finish(
					new Error(
						'a packet 2 bytes over the advertised maximum was accepted',
					),
				)
			})
			client.on('error', (error) => {
				try {
					assert.include(
						error.message,
						'exceeding packets size publish',
					)
					assert.include(error.message, '18 bytes')
					assert.include(error.message, 'maximumPacketSize is 16')
					assert.strictEqual((error as ErrorWithReasonCode).code, 149)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should not carry broker properties over to the next connection',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			let connects = 0
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					connects++
					serverClient.connack(
						connects === 1
							? {
									reasonCode: 0,
									properties: { serverKeepAlive: 16 },
								}
							: { reasonCode: 0 },
					)
				})
			}).listen(ports.PORTAND334)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND334,
				protocolVersion: 5,
				keepalive: 30,
				reconnectPeriod: 100,
			}

			const client = mqtt.connect(opts)
			client.on('error', (error) => finish(error))
			// the reset has to happen on `close`, not merely be overwritten by
			// the next CONNACK: the second CONNACK here carries no properties,
			// so asserting only after it would pass with the reset deleted
			let closes = 0
			client.on('close', () => {
				closes++
				if (closes > 1) {
					return
				}
				try {
					assert.isUndefined(client.serverProperties)
					assert.strictEqual(client.keepalive, 30)
				} catch (err) {
					finish(err as Error)
				}
			})
			client.on('connect', () => {
				if (connects === 1) {
					try {
						assert.strictEqual(client.keepalive, 16)
						assert.strictEqual(
							client.serverProperties.serverKeepAlive,
							16,
						)
					} catch (err) {
						return finish(err as Error)
					}
					client.stream.end()
					return
				}
				try {
					assert.strictEqual(client.keepalive, 30)
					assert.strictEqual(client.keepaliveManager.keepalive, 30000)
					assert.isUndefined(client.serverProperties)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should tear the connection down before emitting a keepalive timeout',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false
			let timer: ReturnType<typeof setTimeout>

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(timer)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// accepts the connection and then says nothing at all: no PINGRESP,
			// nothing, the broker a keepalive timeout exists for
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
				})
			}).listen(ports.PORTAND338)

			// the raw TCP socket is the one piece of state the client cannot
			// fake: a teardown skipped client side leaves it open here
			let socketClosed = false
			let onSocketClose: () => void
			server2.on('connection', (socket) => {
				socket.on('close', () => {
					socketClosed = true
					onSocketClose?.()
				})
			})

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				// a keepalive long enough that the real timer never races the
				// assertions: a regression has to fail on them, not by throwing
				// out of a timer callback and taking the whole run down
				keepalive: 60,
				port: ports.PORTAND338,
				protocolVersion: 5,
				reconnectPeriod: 0,
			}

			const client = mqtt.connect(opts)
			client.on('connect', () => {
				// Negative control: with no `error` listener `emit` itself
				// throws, which is the state a directly constructed
				// `MqttClient` is in - only `mqtt.connect()` attaches one.
				// node:test fails a test on any uncaughtException, even with an
				// own handler installed, so the throw has to happen on our own
				// stack instead of inside the keepalive timer - this is the
				// call the KeepaliveManager makes.
				client.removeAllListeners('error')
				try {
					assert.throws(
						() => client.onKeepaliveTimeout(),
						/Keepalive timeout/,
					)
				} catch (err) {
					return finish(err as Error)
				}

				if (socketClosed) {
					return finish()
				}
				onSocketClose = () => finish()
				timer = setTimeout(() => {
					finish(
						new Error(
							'the broker still sees the socket open after a keepalive timeout',
						),
					)
				}, 2000)
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					clearTimeout(timer)
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should keep the configured keepalive after a refused CONNACK',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 135,
						properties: {
							serverKeepAlive: 16,
							reasonString: 'go away',
						},
					})
				})
			}).listen(ports.PORTAND339)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND339,
				protocolVersion: 5,
				keepalive: 30,
				reconnectPeriod: 0,
			}

			const client = mqtt.connect(opts)
			client.on('connect', () =>
				finish(
					new Error('the refused CONNACK was treated as accepted'),
				),
			)
			client.on('error', (error) => {
				try {
					assert.include(error.message, 'Connection refused')
					assert.strictEqual((error as ErrorWithReasonCode).code, 135)
					// the refusal explains itself: the only reason the
					// properties of a refused CONNACK are kept at all
					assert.strictEqual(
						client.serverProperties.reasonString,
						'go away',
					)
					assert.strictEqual(
						client.serverProperties.serverKeepAlive,
						16,
					)
					// ...but no connection was opened, so its
					// `serverKeepAlive` must not be honoured
					assert.isNotOk(client.connected)
					assert.strictEqual(client.keepalive, 30)
				} catch (err) {
					return finish(err as Error)
				}
				finish()
			})

			// a test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'should resubscribe when reconnecting with protocolVersion 5 and Session Present flag is false',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let tryReconnect = true
			let reconnectEvent = false
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
					serverClient.on('subscribe', () => {
						if (!tryReconnect) {
							client.end(true, (err1) => {
								server2.close((err2) => {
									done(err1 || err2)
								})
							})
						}
					})
				})
			}).listen(ports.PORTAND316)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND316,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', (connack) => {
				assert.isFalse(connack.sessionPresent)
				if (tryReconnect) {
					client.subscribe('hello', () => {
						client.stream.end()
					})

					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
				}
			})
		},
	)

	it(
		'should resubscribe when reconnecting with protocolVersion 5 and properties',
		{
			// timeout: 15000,
		},
		function _test(t, done) {
			// this.timeout(15000)
			let tryReconnect = true
			let reconnectEvent = false
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
				})
				serverClient.on('subscribe', (packet) => {
					if (!reconnectEvent) {
						serverClient.suback({
							messageId: packet.messageId,
							granted: packet.subscriptions.map((e) => e.qos),
						})
					} else if (!tryReconnect) {
						assert.strictEqual(
							packet.properties.userProperties.test,
							'test',
						)
						client.end(true, (err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					}
				})
			}).listen(ports.PORTAND326)

			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND326,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', (connack) => {
				assert.isFalse(connack.sessionPresent)
				if (tryReconnect) {
					client.subscribe(
						'hello',
						{ properties: { userProperties: { test: 'test' } } },
						() => {
							client.stream.end()
						},
					)

					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
				}
			})
		},
	)

	const serverThatSendsErrors = new MqttServer((serverClient) => {
		serverClient.on('connect', (packet) => {
			serverClient.connack({
				reasonCode: 0,
			})
		})
		serverClient.on('publish', (packet) => {
			setImmediate(() => {
				switch (packet.qos) {
					case 0:
						break
					case 1:
						packet.reasonCode = 142
						delete packet.cmd
						serverClient.puback(packet)
						break
					case 2:
						packet.reasonCode = 142
						delete packet.cmd
						serverClient.pubrec(packet)
						break
				}
			})
		})

		serverClient.on('pubrel', (packet) => {
			packet.reasonCode = 142
			delete packet.cmd
			serverClient.pubcomp(packet)
		})
	})

	it(
		'Subscribe properties',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND119,
				protocolVersion: 5,
			}
			const subOptions = { properties: { subscriptionIdentifier: 1234 } }
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
					})
				})
				serverClient.on('subscribe', (packet) => {
					assert.strictEqual(
						packet.properties.subscriptionIdentifier,
						subOptions.properties.subscriptionIdentifier,
					)
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err1 || err2)
						})
					})
				})
			}).listen(ports.PORTAND119)

			const client = mqtt.connect(opts)
			client.on('connect', () => {
				client.subscribe('a/b', subOptions)
			})
		},
	)

	it(
		'puback handling errors check',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			client.once('connect', () => {
				client.publish(
					'a/b',
					'message',
					{ qos: 1 },
					(err: ErrorWithReasonCode) => {
						assert.strictEqual(
							err.message,
							'Publish error: Session taken over',
						)
						assert.strictEqual(err.code, 142)
					},
				)
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	it(
		'pubrec handling errors check',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND118)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND118,
				protocolVersion: 5,
			}
			const client = mqtt.connect(opts)
			client.once('connect', () => {
				client.publish(
					'a/b',
					'message',
					{ qos: 2 },
					(err: ErrorWithReasonCode) => {
						assert.strictEqual(
							err.message,
							'Publish error: Session taken over',
						)
						assert.strictEqual(err.code, 142)
					},
				)
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
		},
	)

	// Also GHSA-c8jq-r765-cq7g, reached through the application instead of the
	// broker: a `customHandleAcks` that reports an error used to `return
	// client.emit('error', …)` without calling the pump callback, so the pending
	// `_write` was never completed and every packet after it was stranded on a
	// connection that is still live.
	it(
		'should keep processing packets after customHandleAcks reports an error',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const messages: string[] = []
			const errors: string[] = []

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// back to back, so the second one is already sitting in the
					// pump queue when the first one errors
					serverClient.publish({
						topic: 'acks/bad',
						payload: 'payload',
						qos: 1,
						messageId: 1,
					})
					serverClient.publish({
						topic: 'acks/good',
						payload: 'payload',
						qos: 1,
						messageId: 2,
					})
				})

				// the PUBACK for the second message is the proof, and a
				// deterministic one: only a pump that resumed after the error,
				// on a connection the error did not tear down, can write it
				serverClient.on('puback', (packet) => {
					try {
						assert.strictEqual(packet.messageId, 2)
						assert.deepStrictEqual(messages, ['acks/good'])
						assert.deepStrictEqual(errors, ['handler said no'])
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND316)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND316,
				protocolVersion: 5,
				reconnectPeriod: 0,
				customHandleAcks(topic, message, packet, cb) {
					if (topic === 'acks/bad') {
						cb(new Error('handler said no'))
						return
					}
					cb(0)
				},
			})

			client.on('error', (err) => errors.push(err.message))
			client.on('message', (topic) => messages.push(topic))

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// A `customHandleAcks` that calls its callback twice is an application bug,
	// but it must not take the client down with it. Before the pump callback
	// was null checked the second call reached `nextTickWork` with the pending
	// `_write` already completed and threw `done is not a function` from inside
	// the packet pump - an uncaught exception, so the whole process died.
	it(
		'should survive a customHandleAcks that calls its callback twice',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const messages: string[] = []
			const errors: string[] = []

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.publish({
						topic: 'acks/twice',
						payload: 'payload',
						qos: 1,
						messageId: 1,
					})
				})

				serverClient.on('puback', (packet) => {
					if (packet.messageId === 1) {
						// the pump survived the double callback; now prove it is
						// still live by pushing a second packet through it, in a
						// write of its own
						serverClient.publish({
							topic: 'acks/after',
							payload: 'payload',
							qos: 1,
							messageId: 2,
						})
						return
					}

					try {
						assert.strictEqual(packet.messageId, 2)
						assert.deepStrictEqual(messages, [
							'acks/twice',
							'acks/after',
						])
						assert.deepStrictEqual(errors, [
							'handler called cb twice',
						])
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND343)

			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND343,
				protocolVersion: 5,
				reconnectPeriod: 0,
				customHandleAcks(topic, message, packet, cb) {
					if (topic === 'acks/twice') {
						// deliberately missing the `return` an application
						// should have written
						cb(new Error('handler called cb twice'))
					}
					cb(0)
				},
			})

			client.on('error', (err) => errors.push(err.message))
			client.on('message', (topic) => messages.push(topic))

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	it(
		'puback handling custom reason code',
		{
			// timeout: 15000,
		},
		function _test(t, done) {
			// this.timeout(15000)
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					let code = 0
					if (topic === 'a/b') {
						code = 128
					}
					cb(code)
				},
			}

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 1,
						messageId: 1,
					})
				})

				serverClient.on('puback', (packet) => {
					let failure: Error | undefined
					try {
						assert.strictEqual(packet.reasonCode, 128)
						assert.deepEqual(delivered, [])
					} catch (err) {
						failure = err as Error
					}
					client.end(true, (err1) => {
						serverThatSendsErrors.close((err2) => {
							done(failure || err1 || err2)
						})
					})
				})
			})

			const client = mqtt.connect(opts)
			// a refused message must not reach the application
			const delivered: string[] = []
			client.on('message', (topic) => delivered.push(`message ${topic}`))
			client.handleMessage = (packet, callback) => {
				delivered.push(`handleMessage ${packet.topic}`)
				callback()
			}
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})
		},
	)

	it('suback handling error codes', function _test(t, done) {
		serverThatSendsErrors.listen(ports.PORTAND117)

		serverThatSendsErrors.once('client', (serverClient) => {
			serverClient.on('subscribe', (packet) => {
				serverClient.suback({
					messageId: packet.messageId,
					granted: packet.subscriptions.map((e) => 135),
				})
			})
		})

		const client = mqtt.connect({
			protocolVersion: 5,
			port: ports.PORTAND117,
			host: 'localhost',
		})

		client.subscribe('$SYS/#', (subErr) => {
			client.end(true, (endErr) => {
				serverThatSendsErrors.close((err2) => {
					if (subErr) {
						assert.strictEqual(
							subErr.message,
							'Subscribe error: Not authorized',
						)
						return done(err2 || endErr)
					}
					done(new Error('Suback errors do NOT work'))
				})
			})
		})
	})

	it('sends user properties on unsubscribe', async function _test(t) {
		const client = mqtt.connect({
			protocolVersion: 5,
			port: config.port,
			host: 'localhost',
		})
		t.after(async () => {
			await client.endAsync(true)
		})
		const userProperties = { reason: 'finished' }
		let received
		server.once('client', (serverClient) => {
			serverClient.once('unsubscribe', (packet) => {
				received = packet.properties?.userProperties
			})
		})
		await client.unsubscribeAsync('test', {
			properties: { userProperties },
		})
		assert.deepEqual(received, userProperties)
	})

	// An UNSUBACK code of 0x80 or more is a failure (MQTT 5 3.11.3)
	it('unsuback handling error codes', async function _test(t) {
		const codes: Record<string, number> = { denied: 0x87, gone: 0x11 }
		const server2 = new MqttServer((serverClient) => {
			serverClient.on('connect', () => {
				serverClient.connack({ reasonCode: 0 })
			})
			serverClient.on('unsubscribe', (packet) => {
				serverClient.unsuback({
					messageId: packet.messageId,
					granted: packet.unsubscriptions.map(
						(topic) => codes[topic] ?? 0,
					),
				})
			})
		})
		await new Promise<void>((resolve) => {
			server2.listen(ports.PORTAND351, resolve)
		})
		const client = mqtt.connect({
			protocolVersion: 5,
			port: ports.PORTAND351,
			host: 'localhost',
		})
		t.after(async () => {
			await client.endAsync(true)
			await new Promise((resolve) => {
				server2.close(resolve)
			})
		})
		await new Promise((resolve) => {
			client.once('connect', resolve)
		})

		const [err, packet] = await new Promise<[Error, mqtt.Packet]>(
			(resolve) => {
				client.unsubscribe(['ok', 'denied'], (err2, packet2) => {
					resolve([err2, packet2])
				})
			},
		)
		assert.strictEqual(err?.message, 'Unsubscribe error: Not authorized')
		assert.strictEqual((err as ErrorWithReasonCode).code, 0x87)
		assert.deepStrictEqual((packet as IUnsubackPacket).granted, [0, 0x87])

		const asyncErr = await client.unsubscribeAsync('denied').then(
			() => null,
			(err2: ErrorWithReasonCode) => err2,
		)
		assert.strictEqual(asyncErr?.code, 0x87)
		// 0x11 No subscription existed is not a failure
		const unsuback = await client.unsubscribeAsync(['ok', 'gone'])
		assert.deepStrictEqual((unsuback as IUnsubackPacket).granted, [0, 0x11])
	})

	it(
		'server side disconnect',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({
						reasonCode: 0,
					})
					serverClient.disconnect({ reasonCode: 128 })
					server2.close()
				})
			})
			server2.listen(ports.PORTAND327)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND327,
				protocolVersion: 5,
			}

			const client = mqtt.connect(opts)
			client.once(
				'disconnect',
				(disconnectPacket: mqtt.IDisconnectPacket) => {
					assert.strictEqual(disconnectPacket.reasonCode, 128)
					client.end(true, (err) => done(err))
				},
			)
		},
	)

	it(
		'pubrec handling custom reason code',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					let code = 0
					if (topic === 'a/b') {
						code = 128
					}
					cb(code)
				},
			}
			const client = mqtt.connect(opts)
			// a refused message must not reach the application
			const delivered: string[] = []
			client.on('message', (topic) => delivered.push(`message ${topic}`))
			client.handleMessage = (packet, callback) => {
				delivered.push(`handleMessage ${packet.topic}`)
				callback()
			}
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 2,
						messageId: 1,
					})
				})

				serverClient.on('pubrec', (packet) => {
					let failure: Error | undefined
					try {
						assert.strictEqual(packet.reasonCode, 128)
						assert.deepEqual(delivered, [])
					} catch (err) {
						failure = err as Error
					}
					client.end(true, (err1) => {
						serverThatSendsErrors.close((err2) => {
							done(failure || err1 || err2)
						})
					})
				})
			})
		},
	)

	it(
		'puback handling custom reason code with error',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					const code = 0
					if (topic === 'a/b') {
						cb(new Error('a/b is not valid'))
						return
					}
					cb(code)
				},
			}

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 1,
						messageId: 1,
					})
				})
			})

			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.strictEqual(error.message, 'a/b is not valid')
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})
		},
	)

	it(
		'pubrec handling custom reason code with error',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					const code = 0
					if (topic === 'a/b') {
						cb(new Error('a/b is not valid'))
						return
					}
					cb(code)
				},
			}

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 2,
						messageId: 1,
					})
				})
			})

			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.strictEqual(error.message, 'a/b is not valid')
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})
		},
	)

	it(
		'puback handling custom invalid reason code',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					let code = 0
					if (topic === 'a/b') {
						code = 124124
					}
					cb(code)
				},
			}

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 1,
						messageId: 1,
					})
				})
			})

			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.strictEqual(
					error.message,
					'Wrong reason code for puback',
				)
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})
		},
	)

	// MQTT-3.2.2-5: with Clean Start 0 and Session Present 0, the client
	// discards its session state. Section 4.1 counts the QoS 1/2 messages sent
	// but not completely acknowledged in it, not the ones never sent.
	describe('session lost on reconnect (Session Present 0)', () => {
		const lostSessionClient = (clientId: string) =>
			mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				clean: false,
				clientId,
				reconnectPeriod: 100,
				properties: { sessionExpiryInterval: 300 },
			})

		const storedPackets = (client: mqtt.MqttClient) =>
			client.outgoingStore.createStream().toArray()

		const dropsSentPublish = (qos: 1 | 2) =>
			function _test(t, done) {
				const client = lostSessionClient(`session-lost-qos${qos}`)
				const secondConnectionPublishes: IPublishPacket[] = []
				const sentCallbackErrors: (Error | undefined)[] = []
				let sentId: number | undefined
				let connections = 0
				let finished = false

				const finish = (err?: Error) => {
					if (finished) return
					finished = true
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err || err1 || err2)
						})
					})
				}

				const server2 = new MqttServer((serverClient) => {
					connections++
					const connection = connections
					serverClient.on('connect', () => {
						serverClient.connack({
							reasonCode: 0,
							sessionPresent: false,
						})
					})
					serverClient.on('publish', (packet) => {
						if (connection === 1) {
							sentId = packet.messageId
							// Drop the connection before the PUBACK or PUBREC.
							serverClient.destroy()
							return
						}
						secondConnectionPublishes.push(packet)
						serverClient.puback({ messageId: packet.messageId })
					})
				}).listen(ports.PORTAND103)

				t.after(() => {
					if (!finished) {
						client.end(true)
						server2.close()
					}
				})

				client.on('error', () => {})
				client.once('connect', () => {
					client.publish('sent', 'a', { qos }, (err) => {
						sentCallbackErrors.push(err)
					})
				})
				client.once('offline', () => {
					client.publish('offline', 'b', { qos: 1 }, async (err) => {
						try {
							assert.ifError(err)
							assert.lengthOf(
								sentCallbackErrors,
								1,
								'the callback of the discarded publish runs once',
							)
							assert.match(
								sentCallbackErrors[0]?.message,
								/Session lost/,
							)
							assert.deepEqual(
								secondConnectionPublishes.map((p) => [
									p.topic,
									p.dup,
								]),
								[['offline', false]],
								'only the never-sent publish goes out, as a first delivery',
							)
							assert.deepEqual(
								await storedPackets(client),
								[],
								'the discarded publish is removed from the store',
							)
							assert.notProperty(
								client['outgoing'],
								String(sentId),
								'the discarded publish has no pending callback left',
							)
						} catch (assertErr) {
							return finish(assertErr as Error)
						}
						finish()
					})
				})
			}

		it(
			'should not resend a sent QoS 1 publish, and should send a publish made while offline',
			{ timeout: 15000 },
			dropsSentPublish(1),
		)

		it(
			'should not resend a sent QoS 2 publish, and should send a publish made while offline',
			{ timeout: 15000 },
			dropsSentPublish(2),
		)

		it(
			'should resend with DUP 1 a publish made while offline once it was sent',
			{ timeout: 15000 },
			function _test(t, done) {
				const client = lostSessionClient('session-lost-offline-resend')
				const thirdConnectionPublishes: IPublishPacket[] = []
				let connections = 0
				let finished = false

				const finish = (err?: Error) => {
					if (finished) return
					finished = true
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err || err1 || err2)
						})
					})
				}

				const server2 = new MqttServer((serverClient) => {
					connections++
					const connection = connections
					serverClient.on('connect', () => {
						// Session lost on the second connection, kept on the third.
						serverClient.connack({
							reasonCode: 0,
							sessionPresent: connection === 3,
						})
					})
					serverClient.on('publish', (packet) => {
						if (connection < 3) {
							// Drop the connection before the PUBACK.
							serverClient.destroy()
							return
						}
						thirdConnectionPublishes.push(packet)
						serverClient.puback({ messageId: packet.messageId })
					})
				}).listen(ports.PORTAND103)

				t.after(() => {
					if (!finished) {
						client.end(true)
						server2.close()
					}
				})

				client.on('error', () => {})
				client.once('connect', () => {
					client.publish('sent', 'a', { qos: 1 }, () => {})
				})
				client.once('offline', () => {
					client.publish('offline', 'b', { qos: 1 }, (err) => {
						try {
							assert.ifError(err)
							assert.strictEqual(connections, 3)
							assert.deepEqual(
								thirdConnectionPublishes.map((p) => [
									p.topic,
									p.dup,
								]),
								[['offline', true]],
								'a publish sent once is resent with DUP 1',
							)
						} catch (assertErr) {
							return finish(assertErr as Error)
						}
						finish()
					})
				})
			},
		)

		it(
			'should drop thousands of stored sent publishes without overflowing the stack',
			{ timeout: 15000 },
			function _test(t, done) {
				const count = 5000
				const outgoingStore = new mqtt.Store()
				for (let messageId = 1; messageId <= count; messageId++) {
					outgoingStore.put(
						{
							cmd: 'publish',
							topic: 'sent',
							payload: Buffer.from('a'),
							qos: 1,
							dup: true,
							retain: false,
							messageId,
						},
						() => {},
					)
				}
				const received: IPublishPacket[] = []
				const server2 = new MqttServer((serverClient) => {
					serverClient.on('connect', () => {
						serverClient.connack({
							reasonCode: 0,
							sessionPresent: false,
						})
					})
					serverClient.on('publish', (packet) => {
						received.push(packet)
					})
				}).listen(ports.PORTAND103)

				const client = mqtt.connect({
					host: 'localhost',
					port: ports.PORTAND103,
					protocolVersion: 5,
					clean: false,
					clientId: 'session-lost-bulk',
					reconnectPeriod: 0,
					outgoingStore,
				})
				client.on('error', () => {})
				client.once('connect', async () => {
					let err: Error | undefined
					try {
						assert.lengthOf(received, 0)
						assert.deepEqual(await storedPackets(client), [])
					} catch (assertErr) {
						err = assertErr as Error
					}
					client.end(true, () => {
						server2.close(() => done(err))
					})
				})
			},
		)

		it(
			'should not resend a stored PUBREL, and should fail its callback',
			{ timeout: 15000 },
			function _test(t, done) {
				const client = lostSessionClient('session-lost-pubrel')
				let connections = 0
				let finished = false

				const finish = (err?: Error) => {
					if (finished) return
					finished = true
					client.end(true, (err1) => {
						server2.close((err2) => {
							done(err || err1 || err2)
						})
					})
				}

				const server2 = new MqttServer((serverClient) => {
					connections++
					const connection = connections
					serverClient.on('connect', () => {
						serverClient.connack({
							reasonCode: 0,
							sessionPresent: false,
						})
					})
					serverClient.on('publish', (packet) => {
						serverClient.pubrec({ messageId: packet.messageId })
					})
					serverClient.on('pubrel', (packet) => {
						if (connection === 1) {
							// Drop the connection before the PUBCOMP.
							serverClient.destroy()
							return
						}
						serverClient.pubcomp({ messageId: packet.messageId })
					})
				}).listen(ports.PORTAND103)

				t.after(() => {
					if (!finished) {
						client.end(true)
						server2.close()
					}
				})

				client.on('error', () => {})
				client.once('connect', () => {
					client.publish(
						'topic',
						'payload',
						{ qos: 2 },
						async (err) => {
							try {
								assert.strictEqual(
									connections,
									2,
									'the callback runs on the second connection',
								)
								assert.instanceOf(
									err,
									Error,
									'the callback of the discarded PUBREL must fail',
								)
								assert.match(err.message, /outcome .* unknown/)
								assert.deepEqual(
									await storedPackets(client),
									[],
									'the discarded PUBREL is removed from the store',
								)
							} catch (assertErr) {
								return finish(assertErr as Error)
							}
							finish()
						},
					)
				})
			},
		)
	})

	// The receiveMaximum and inbound QoS 2 tests below cover GHSA-h8jm-hm87-fqw3.
	const qos2Publish = (messageId: number) => ({
		messageId,
		topic: 'test',
		payload: 'Message',
		qos: 2 as const,
	})

	// The client used to retain inbound QoS 2 messages in its incoming store
	// without enforcing the Receive Maximum it advertised, letting a broker grow
	// client-side state past the bound.
	it(
		'should enforce the advertised receiveMaximum for inbound QoS 2 messages',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				reconnectPeriod: 100,
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			let pubrecCount = 0
			let connections = 0
			let quotaError: ErrorWithReasonCode
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				connections++
				const connection = connections
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					if (connection > 1) {
						// Getting a second connection at all is the assertion for
						// the teardown policy: `end()` would have made the 0x93
						// terminal for the lifetime of the client.
						try {
							assert.isDefined(
								quotaError,
								'the third message must be refused',
							)
							assert.strictEqual(quotaError.code, 0x93)
							assert.include(
								quotaError.message,
								'Receive Maximum exceeded',
							)
							assert.include(
								quotaError.message,
								'receiveMaximum is 2',
								'the error names the limit it hit',
							)
							assert.strictEqual(
								pubrecCount,
								2,
								'only the messages within the quota were acknowledged',
							)
						} catch (err) {
							return finish(err as Error)
						}
						return finish()
					}
					// Send 3 distinct QoS 2 publishes and never send PUBREL, so
					// they stay in-flight in the client's incoming store. With a
					// receiveMaximum of 2 the third one must be refused.
					for (let i = 1; i <= 3; i++) {
						serverClient.publish(qos2Publish(i))
					}
				})
				serverClient.on('pubrec', () => {
					pubrecCount++
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				if ((err as ErrorWithReasonCode).code === 0x93) {
					quotaError = err as ErrorWithReasonCode
				}
			})
		},
	)

	// `_write` parses the whole TCP chunk into the pump queue before the first
	// packet is handled, so the quota teardown has to throw the rest of that
	// chunk away. Without it the pump keeps running the packets of a broker we
	// just declared in violation against a destroyed stream.
	it(
		'should drop the rest of the chunk after a receiveMaximum teardown',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const client = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND342,
				protocolVersion: 5,
				// one connection only: everything asserted here is about the
				// packets that follow the refused one in the same chunk
				reconnectPeriod: 0,
				properties: { receiveMaximum: 1 },
			})

			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const errors: ErrorWithReasonCode[] = []
			const messages: string[] = []

			// the signal below only arrives if the teardown happened at all; a
			// regression to a wedged pump would otherwise hang until the test
			// timeout with nothing said about why
			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the connection was never torn down (errors: ${errors.length}, messages: ${messages.length})`,
					),
				)
			}, 2000)

			const server2 = new MqttServer((serverClient) => {
				// The client's teardown destroys its socket, and the FIN
				// arriving here is strictly later than anything the pump could
				// still do with the rest of the chunk: a leaked `message` is
				// emitted from the nextTick queue, which drains in full before
				// the event loop ever polls I/O. So this is the deterministic
				// "the pump has had its chance" signal, in place of a sleep.
				serverClient.on('close', () => {
					try {
						assert.deepStrictEqual(
							messages,
							[],
							'no message may be emitted after the teardown',
						)
						assert.strictEqual(
							errors.length,
							1,
							`expected exactly one error, got ${errors
								.map((e) => e.message)
								.join(', ')}`,
						)
						assert.strictEqual(errors[0].code, 0x93)
						assert.include(
							errors[0].message,
							'2 inbound QoS 2 messages in flight, receiveMaximum is 1',
							'the error counts the message that broke the quota',
						)
					} catch (assertErr) {
						return finish(assertErr as Error)
					}
					finish()
				})

				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					// written back to back so they reach the client as one
					// chunk: the second one exhausts the quota and tears the
					// connection down, the third must never be handled
					serverClient.publish(qos2Publish(1))
					serverClient.publish(qos2Publish(2))
					serverClient.publish({
						messageId: 0,
						topic: 'after-teardown',
						payload: 'Message',
						qos: 0,
					})
				})
			}).listen(ports.PORTAND342)

			client.on('error', (err) => errors.push(err as ErrorWithReasonCode))
			client.on('message', (topic) => messages.push(topic))

			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})
		},
	)

	// The client used to put the raw user option on the wire while enforcing a
	// clamped one, so a rejected value made the broker enforce a different limit
	// than the client did - and `receiveMaximum: 0` is itself a protocol error
	// (MQTT 5 3.2.2.3.3) that the broker blames the client for.
	it(
		'should advertise the receiveMaximum it enforces and leave the caller options alone',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const properties: mqtt.IClientOptions['properties'] = {
				receiveMaximum: 0,
			}
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				reconnectPeriod: 0,
				properties,
			}
			const client = mqtt.connect(opts)

			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					try {
						assert.strictEqual(
							packet.properties.receiveMaximum,
							0xffff,
							'the advertised limit is the enforced one',
						)
						assert.strictEqual(
							properties.receiveMaximum,
							0,
							'the options object the caller passed in is untouched',
						)
					} catch (err) {
						return finish(err as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				finish(err)
			})
		},
	)

	// The quota used to be reset on every `close` while the incoming store
	// entries it is meant to bound survived the reconnect, so a broker could
	// clear the counter by dropping the socket and grow the store one connection
	// at a time, up to the 65535 message id ceiling. The session is resumed here,
	// which is the only case where those entries legitimately outlive the socket.
	it(
		'should keep the receiveMaximum quota across a dropped connection',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				clean: false,
				clientId: 'ghsa-h8jm-quota-across-drop',
				reconnectPeriod: 100,
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			let firstConnectionPubrecs = 0
			let connections = 0
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				connections++
				const connection = connections
				serverClient.on('connect', () => {
					serverClient.connack({
						reasonCode: 0,
						// The broker resumed the session, so the client keeps
						// the messages it stored for it.
						sessionPresent: connection > 1,
					})
					if (connection === 1) {
						// Fill the quota and never send PUBREL: both packets stay
						// in the client's incoming store.
						serverClient.publish(qos2Publish(1))
						serverClient.publish(qos2Publish(2))
					} else {
						// A message id the client has never seen. The two entries
						// stored before the socket dropped are still there, so it
						// must be refused.
						serverClient.publish(qos2Publish(3))
					}
				})
				serverClient.on('pubrec', () => {
					if (connection > 1) {
						return finish(
							new Error(
								'the quota was reset by dropping the connection',
							),
						)
					}
					firstConnectionPubrecs++
					if (firstConnectionPubrecs === 2) {
						// Drop the TCP connection without a DISCONNECT.
						serverClient.destroy()
					}
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				if ((err as ErrorWithReasonCode).code !== 0x93) return
				try {
					assert.strictEqual(
						connections,
						2,
						'the refusal happened on the second connection',
					)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				finish()
			})
		},
	)

	// The slot used to be released when the PUBREL arrived rather than when the
	// store entry went away. Erroring from `handleMessage` is the documented
	// backpressure signal and deliberately keeps the packet stored, so a broker
	// that can make the application error could cycle new message ids forever.
	it(
		'should hold the receiveMaximum slot while the packet stays in the incoming store',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			const handled: number[] = []
			let pubrecCount = 0
			let finished = false
			let serverClient: any

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// Always fail: erroring here means "I could not take this message",
			// and leaves it in the incoming store.
			client.handleMessage = (packet, cb) => {
				handled.push(packet.messageId)
				cb(new Error('application handler failure'))
				// One more distinct id than the quota allows.
				serverClient.publish(qos2Publish(handled.length + 1))
			}

			const server2 = new MqttServer((client2) => {
				serverClient = client2
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.publish(qos2Publish(1))
				})
				serverClient.on('pubrec', (packet) => {
					pubrecCount++
					if (pubrecCount > 2) {
						return finish(
							new Error(
								'a stored packet released its receiveMaximum slot',
							),
						)
					}
					serverClient.pubrel({ messageId: packet.messageId })
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				if ((err as ErrorWithReasonCode).code !== 0x93) {
					return finish(err)
				}
				try {
					assert.deepEqual(
						handled,
						[1, 2],
						'both stored messages reached handleMessage',
					)
					assert.strictEqual(pubrecCount, 2)
				} catch (assertErr) {
					return finish(assertErr as Error)
				}
				finish()
			})
		},
	)

	// The other half of the same invariant: once the store entry is dropped the
	// slot has to come back, including on the retry after a `handleMessage`
	// error. Otherwise the quota leaks and the client tears down its own healthy
	// connection with 0x93.
	it(
		'should release the receiveMaximum slot when the incoming store entry is dropped',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const total = 5
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				// deliberately smaller than `total`: every message has to give
				// its slot back for the run to complete
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			const completed: number[] = []
			const failedOnce = new Set<number>()
			let finished = false
			let serverClient: any

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			// Error on the first delivery of each id, accept the retry.
			client.handleMessage = (packet, cb) => {
				const { messageId } = packet
				if (failedOnce.has(messageId)) {
					return cb()
				}
				failedOnce.add(messageId)
				cb(new Error('application handler failure'))
				// A real broker retransmits the unacknowledged PUBREL.
				serverClient.pubrel({ messageId })
			}

			const server2 = new MqttServer((client2) => {
				serverClient = client2
				serverClient.on('connect', () => {
					serverClient.connack({ reasonCode: 0 })
					serverClient.publish(qos2Publish(1))
				})
				serverClient.on('pubrec', (packet) => {
					serverClient.pubrel({ messageId: packet.messageId })
				})
				serverClient.on('pubcomp', (packet) => {
					completed.push(packet.messageId)
					if (completed.length < total) {
						serverClient.publish(qos2Publish(completed.length + 1))
						return
					}
					try {
						assert.deepEqual(completed, [1, 2, 3, 4, 5])
						assert.isTrue(
							client.connected,
							'the client must still be connected',
						)
					} catch (err) {
						return finish(err as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				finish(err)
			})
		},
	)

	// The PUBRELs for a session the broker throws away are never coming, so the
	// inbound QoS 2 messages waiting for them are dead. The client used to keep
	// both the store entries and the Receive Maximum slots they hold, for its
	// whole lifetime: a broker could PUBREC-then-drop its way through the quota
	// and leave QoS 2 reception permanently refused with 0x93.
	it(
		'should discard inbound QoS 2 state when the broker does not resume the session',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const rounds = 3
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				reconnectPeriod: 100,
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			let connections = 0
			let nextMessageId = 1
			const pubrecsPerConnection: number[] = []
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				connections++
				const connection = connections
				pubrecsPerConnection[connection - 1] = 0
				serverClient.on('connect', () => {
					// The client connects with the default `clean: true`, so the
					// broker keeps no session and says so.
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: false,
					})
					// Two message ids the client has never seen, filling the
					// quota exactly.
					serverClient.publish(qos2Publish(nextMessageId++))
					serverClient.publish(qos2Publish(nextMessageId++))
				})
				serverClient.on('pubrec', () => {
					pubrecsPerConnection[connection - 1]++
					if (pubrecsPerConnection[connection - 1] < 2) {
						return
					}
					if (connection < rounds) {
						// Drop the socket without ever sending PUBREL, so both
						// messages stay in the client's incoming store.
						serverClient.destroy()
						return
					}
					try {
						assert.deepEqual(
							pubrecsPerConnection,
							new Array(rounds).fill(2),
							'every connection acknowledged both messages',
						)
					} catch (err) {
						return finish(err as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('error', (err) => {
				// Dropping the socket is how the test gets to the next round.
				if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
					return
				}
				finish(err)
			})
		},
	)

	// The other side of the same rule: a session the broker does resume still
	// owes us its PUBRELs, and they must find their stored packets.
	it(
		'should keep inbound QoS 2 state when the broker resumes the session',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND103,
				protocolVersion: 5,
				clean: false,
				clientId: 'ghsa-h8jm-resumed-session',
				reconnectPeriod: 100,
				properties: { receiveMaximum: 2 },
			}
			const client = mqtt.connect(opts)

			const messageIds: number[] = []
			let connections = 0
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				client.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const server2 = new MqttServer((serverClient) => {
				connections++
				const connection = connections
				serverClient.on('connect', () => {
					if (connection === 1) {
						serverClient.connack({
							reasonCode: 0,
							sessionPresent: false,
						})
						serverClient.publish(qos2Publish(1))
						return
					}
					// The session is back, so the PUBLISH stored before the
					// socket dropped has to still be there for the redelivered
					// PUBREL to complete.
					serverClient.connack({
						reasonCode: 0,
						sessionPresent: true,
					})
					serverClient.pubrel({ messageId: 1 })
				})
				serverClient.on('pubrec', () => {
					// Drop the socket before the PUBREL, leaving the message in
					// the client's incoming store.
					serverClient.destroy()
				})
				serverClient.on('pubcomp', (packet) => {
					try {
						assert.strictEqual(
							connection,
							2,
							'the message completed on the resumed connection',
						)
						assert.strictEqual(packet.messageId, 1)
						assert.deepEqual(
							messageIds,
							[1],
							'the stored message was delivered to the application',
						)
					} catch (err) {
						return finish(err as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND103)

			// A test that times out never reaches `finish`, and would otherwise
			// leave the port bound and cascade EADDRINUSE into the next ones.
			t.after(() => {
				if (!finished) {
					client.end(true)
					server2.close()
				}
			})

			client.on('message', (topic, payload, packet) => {
				messageIds.push(packet.messageId)
			})

			client.on('error', (err) => {
				if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
					return
				}
				finish(err)
			})
		},
	)

	it(
		'pubrec handling custom invalid reason code',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			serverThatSendsErrors.listen(ports.PORTAND117)
			const opts: mqtt.IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND117,
				protocolVersion: 5,
				customHandleAcks(topic, message, packet, cb) {
					let code = 0
					if (topic === 'a/b') {
						code = 34535
					}
					cb(code)
				},
			}

			serverThatSendsErrors.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: 'a/b',
						payload: 'payload',
						qos: 2,
						messageId: 1,
					})
				})
			})

			const client = mqtt.connect(opts)
			client.on('error', (error) => {
				assert.strictEqual(
					error.message,
					'Wrong reason code for pubrec',
				)
				client.end(true, (err1) => {
					serverThatSendsErrors.close((err2) => {
						done(err1 || err2)
					})
				})
			})
			client.once('connect', () => {
				client.subscribe('a/b', { qos: 1 })
			})
		},
	)
})
