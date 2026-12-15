import { useFakeTimers } from 'sinon'
import { assert } from 'chai'
import { fork } from 'child_process'
import path from 'path'
import net from 'net'
import eos from 'end-of-stream'
import mqttPacket from 'mqtt-packet'
import { Duplex } from 'readable-stream'
import Connection from 'mqtt-connection'
import util from 'util'
import _debug from 'debug'
import { type IClientOptions } from 'src/lib/client'
import { describe, it, after } from 'node:test'
import getPorts from './helpers/port_list'
import serverBuilder from './server_helpers_for_client_tests'
import { MqttServer } from './server'
import abstractClientTests from './abstract_client'
import mqtt, { MQTTJS_VERSION, Store, UniqueMessageIdProvider } from '../../src'

const debug = _debug('mqttjs:client-test')

const ports = getPorts(2)

describe('MqttClient', () => {
	let client: mqtt.MqttClient
	const server = serverBuilder('mqtt')
	const config: IClientOptions = {
		protocol: 'mqtt',
		port: ports.PORT,
	}
	server.listen(ports.PORT)

	after(() => {
		// clean up and make sure the server is no longer listening...
		if (server.listening) {
			server.close()
		}

		process.exit(0)
	})

	it('should have static VERSION set', function _test(t) {
		assert.equal(mqtt.MqttClient.VERSION, MQTTJS_VERSION)
	})

	abstractClientTests(server, config, ports)

	describe('creating', () => {
		it('should allow instantiation of MqttClient', function _test(t, done) {
			try {
				client = new mqtt.MqttClient(() => {
					throw Error('break')
				}, {})
				client.end()
			} catch (err) {
				assert.strictEqual(err.message, 'break')
				done()
			}
		})

		it('should disable number cache if specified in options', function _test(t, done) {
			try {
				assert.isTrue(mqttPacket.writeToStream.cacheNumbers)
				client = new mqtt.MqttClient(
					() => {
						throw Error('break')
					},
					{ writeCache: false },
				)
				client.end()
			} catch {
				assert.isFalse(mqttPacket.writeToStream.cacheNumbers)
				done()
			}
		})
	})

	describe('message ids', () => {
		it('should increment the message id', function _test(t, done) {
			client = mqtt.connect(config)
			const currentId = client['_nextId']()

			assert.equal(client['_nextId'](), currentId + 1)
			client.end((err) => done(err))
		})

		it('should skip an id that is still in flight when the id wraps to 1', function _test(t, done) {
			client = mqtt.connect(config)
			client.messageIdProvider['nextId'] = 65535
			client.outgoing[1] = { volatile: false, cmd: 'publish', cb() {} }

			assert.equal(client['_nextId'](), 65535)
			assert.equal(client['_nextId'](), 2)
			client.end(true, (err) => done(err))
		})

		it('should release the ids it skips in a tracking provider', function _test(t, done) {
			const messageIdProvider = new UniqueMessageIdProvider()
			client = mqtt.connect({ ...config, messageIdProvider })
			client.outgoing[1] = { volatile: false, cmd: 'publish', cb() {} }

			assert.equal(client['_nextId'](), 2)
			assert.isTrue(messageIdProvider.register(1))
			client.end(true, (err) => done(err))
		})

		it('should find a free id on the last of the 65535 attempts', function _test(t, done) {
			client = mqtt.connect(config)
			const freeId = 42
			for (let id = 1; id <= 65535; id++) {
				if (id !== freeId) {
					client.outgoing[id] = {
						volatile: false,
						cmd: 'publish',
						cb() {},
					}
				}
			}
			// one past freeId, so the scan wraps and reaches it last
			client.messageIdProvider['nextId'] = freeId + 1

			assert.equal(client['_nextId'](), freeId)
			client.end(true, (err) => done(err))
		})

		it('should queue a publish until an id is free when every id is in flight', function _test(t, done) {
			client = mqtt.connect(config)
			// pinned: if publish ignored in-flight ids, a random start of 42
			// would still pass
			client.messageIdProvider['nextId'] = 1
			client.on('connect', () => {
				for (let id = 1; id <= 65535; id++) {
					client.outgoing[id] = {
						volatile: false,
						cmd: 'publish',
						cb() {},
					}
				}
				const freeId = 42

				client.on('packetsend', (packet) => {
					if (packet.cmd === 'publish') {
						const wrongId =
							packet.messageId === freeId
								? undefined
								: new Error(`sent id ${packet.messageId}`)
						client.end(true, (err) => done(err || wrongId))
					}
				})
				client.publish('a', 'b', { qos: 1 })
				assert.lengthOf(client['_storeProcessingQueue'], 1)

				client.removeOutgoingMessage(freeId)
			})
		})

		it("should not throw an error if packet's messageId is not found when receiving a pubrel packet", function _test(t, done) {
			const server2 = new MqttServer((serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack({ returnCode: 0 })
					serverClient.pubrel({
						messageId: Math.floor(Math.random() * 9000) + 1000,
					})
				})
			})

			server2.listen(ports.PORTAND49, () => {
				client = mqtt.connect({
					port: ports.PORTAND49,
					host: 'localhost',
				})

				client.on('packetsend', (packet) => {
					if (packet.cmd === 'pubcomp') {
						client.end((err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					}
				})
			})
		})

		it('should not go overflow if the TCP frame contains a lot of PUBLISH packets', function _test(t, done) {
			const parser = mqttPacket.parser()
			const max = 1000
			let count = 0
			const duplex = new Duplex({
				read(n) {},
				write(chunk, enc, cb) {
					parser.parse(chunk)
					cb() // nothing to do
				},
			})
			client = new mqtt.MqttClient(() => duplex, {})

			client.on('message', (topic, p, packet) => {
				if (++count === max) {
					// BUGBUG: the client.end callback never gets called here
					// client.end((err) => done(err))
					client.end()
					done()
				}
			})

			parser.on('packet', (packet) => {
				const packets = []

				if (packet.cmd === 'connect') {
					duplex.push(
						mqttPacket.generate({
							cmd: 'connack',
							sessionPresent: false,
							returnCode: 0,
						}),
					)

					for (let i = 0; i < max; i++) {
						packets.push(
							mqttPacket.generate({
								cmd: 'publish',
								topic: 'hello',
								payload: Buffer.from('world'),
								retain: false,
								dup: false,
								messageId: i + 1,
								qos: 1,
							}),
						)
					}

					duplex.push(Buffer.concat(packets))
				}
			})
		})
	})

	describe('flushing', () => {
		it(
			'should attempt to complete pending unsub and send on ping timeout',
			{
				timeout: 10000,
			},
			function _test(t, done) {
				const server2 = new MqttServer((serverClient) => {
					serverClient.on('connect', (packet) => {
						serverClient.connack({ returnCode: 0 })
					})
				}).listen(ports.PORTAND72)

				let pubCallbackCalled = false
				let unsubscribeCallbackCalled = false
				client = mqtt.connect({
					port: ports.PORTAND72,
					host: 'localhost',
					keepalive: 1,
					connectTimeout: 350,
					reconnectPeriod: 0, // disable reconnect
				})
				client.once('connect', () => {
					client.publish(
						'fakeTopic',
						'fakeMessage',
						{ qos: 1 },
						(err) => {
							// connection closed
							assert.exists(err)
							pubCallbackCalled = true
						},
					)
					client.unsubscribe('fakeTopic', (err, result) => {
						// connection closed
						assert.exists(err)
						unsubscribeCallbackCalled = true
					})

					client.once('error', (err) => {
						assert.equal(err.message, 'Keepalive timeout')
						// a keepalive timeout tears the connection down before
						// it emits, so `_cleanUp` has already flushed the
						// pending callbacks by the time we get here
						assert.strictEqual(
							pubCallbackCalled && unsubscribeCallbackCalled,
							true,
							'callbacks should be invoked with error',
						)
						client.end((err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					})
				})
			},
		)
	})

	describe('reconnecting', () => {
		it(
			'should attempt to reconnect once server is down',
			{
				timeout: 5000,
			},
			function _test(t, done) {
				const args = ['-r', 'ts-node/register']

				if (process.env.DEBUG_SERVER) {
					args.unshift('--inspect')
				}
				const innerServer = fork(
					path.join(__dirname, 'helpers', 'server_process.ts'),
					{
						execArgv: args,
					},
				)
				innerServer.on('close', (code) => {
					if (code) {
						done(
							util.format(
								'child process closed with code %d',
								code,
							),
						)
					}
				})

				innerServer.on('exit', (code) => {
					if (code) {
						done(
							util.format(
								'child process exited with code %d',
								code,
							),
						)
					}
				})

				client = mqtt.connect({
					port: 3481,
					host: 'localhost',
					keepalive: 1,
				})
				client.once('connect', () => {
					innerServer.kill('SIGINT') // mocks server shutdown
					client.once('close', () => {
						assert.exists(client['reconnectTimer'])
						client.end(true, (err) => done(err))
					})
				})
			},
		)

		it(
			'should reconnect if a connack is not received in an interval',
			{
				timeout: 2000,
			},
			function _test(t, done) {
				const server2 = net.createServer().listen(ports.PORTAND43)

				server2.on('connection', (c) => {
					eos(c, () => {
						server2.close()
					})
				})

				server2.on('listening', () => {
					client = mqtt.connect({
						servers: [
							{ port: ports.PORTAND43, host: 'localhost_fake' },
							{ port: ports.PORT, host: 'localhost' },
						],
						connectTimeout: 500,
					})

					server.once('client', () => {
						client.end(false, (err) => {
							done(err)
						})
					})

					client.once('connect', () => {
						client.stream.destroy()
					})
				})
			},
		)

		it(
			'should not be cleared by the connack timer',
			{
				timeout: 4000,
			},
			function _test(t, done) {
				const server2 = net.createServer().listen(ports.PORTAND44)

				server2.on('connection', (c) => {
					c.destroy()
				})

				server2.once('listening', () => {
					const connectTimeout = 1000
					const reconnectPeriod = 100
					const expectedReconnects = Math.floor(
						connectTimeout / reconnectPeriod,
					)
					let reconnects = 0
					client = mqtt.connect({
						port: ports.PORTAND44,
						host: 'localhost',
						connectTimeout,
						reconnectPeriod,
					})

					client.on('reconnect', () => {
						reconnects++
						if (reconnects >= expectedReconnects) {
							client.end(true, (err) => done(err))
						}
					})
				})
			},
		)

		it(
			'should not keep requeueing the first message when offline',
			{
				timeout: 1000,
			},
			function _test(t, done) {
				const server2 = serverBuilder('mqtt').listen(ports.PORTAND45)
				client = mqtt.connect({
					port: ports.PORTAND45,
					host: 'localhost',
					connectTimeout: 350,
					reconnectPeriod: 300,
				})

				server2.on('client', (serverClient) => {
					client.publish('hello', 'world', { qos: 1 }, () => {
						serverClient.destroy()
						server2.close(() => {
							debug('now publishing message in an offline state')
							client.publish('hello', 'world', { qos: 1 })
						})
					})
				})

				let reconnections = 0

				client.on('reconnect', () => {
					reconnections++
					if (reconnections === 2) {
						if (client.queue.length === 0) {
							debug('calling final client.end()')
							client.end(true, (err) => done(err))
						} else {
							debug('calling client.end()')
							// Do not call done. We want to trigger a reconnect here.
							client.end(true)
							done(Error('client queue not empty'))
						}
					}
				})
			},
		)

		it(
			'should not send the same subscribe multiple times on a flaky connection',
			{
				timeout: 3500,
			},
			function _test(t, done) {
				const KILL_COUNT = 4
				const subIds = {}
				let killedConnections = 0
				client = mqtt.connect({
					port: ports.PORTAND46,
					host: 'localhost',
					connectTimeout: 350,
					reconnectPeriod: 300,
				})

				const server2 = new MqttServer((serverClient) => {
					debug('client received on server2.')
					debug('subscribing to topic `topic`')
					client.subscribe('topic', () => {
						debug(
							'once subscribed to topic, end client, destroy serverClient, and close server.',
						)
						serverClient.destroy()
						server2.close(() => {
							client.end(true, (err) => done(err))
						})
					})

					serverClient.on('subscribe', (packet) => {
						if (killedConnections < KILL_COUNT) {
							// Kill the first few sub attempts to simulate a flaky connection
							killedConnections++
							serverClient.destroy()
						} else {
							// Keep track of acks
							if (!subIds[packet.messageId]) {
								subIds[packet.messageId] = 0
							}
							subIds[packet.messageId]++
							if (subIds[packet.messageId] > 1) {
								done(
									new Error(
										`Multiple duplicate acked subscriptions received for messageId ${packet.messageId}`,
									),
								)
								client.end(true)
								serverClient.end()
								server2.close()
							}

							serverClient.suback({
								messageId: packet.messageId,
								granted: packet.subscriptions.map((e) => e.qos),
							})
						}
					})
				}).listen(ports.PORTAND46)
			},
		)

		it(
			'should not fill the queue of subscribes if it cannot connect',
			{
				timeout: 2500,
			},
			function _test(t, done) {
				const server2 = net.createServer((stream) => {
					const serverClient = new Connection(stream)

					serverClient.on('error', (e) => {
						/* do nothing */
					})
					serverClient.on('connect', (packet) => {
						serverClient.connack({ returnCode: 0 })
						serverClient.destroy()
					})
				})

				server2.listen(ports.PORTAND48, () => {
					client = mqtt.connect({
						port: ports.PORTAND48,
						host: 'localhost',
						connectTimeout: 350,
						reconnectPeriod: 300,
					})

					client.subscribe('hello')

					setTimeout(() => {
						assert.equal(client.queue.length, 1)
						client.end(true, (err) => done(err))
					}, 1000)
				})
			},
		)

		it(
			'should not send the same publish multiple times on a flaky connection',
			{
				timeout: 3500,
			},
			function _test(t, done) {
				const KILL_COUNT = 4
				let killedConnections = 0
				const pubIds = {}
				client = mqtt.connect({
					port: ports.PORTAND47,
					host: 'localhost',
					connectTimeout: 350,
					reconnectPeriod: 300,
				})

				const server2 = net
					.createServer((stream) => {
						const serverClient = new Connection(stream)
						serverClient.on('error', () => {})
						serverClient.on('connect', (packet) => {
							if (packet.clientId === 'invalid') {
								serverClient.connack({ returnCode: 2 })
							} else {
								serverClient.connack({ returnCode: 0 })
							}
						})

						server2.emit('client', serverClient)
					})
					.listen(ports.PORTAND47)

				server2.on('client', (serverClient) => {
					client.publish('topic', 'data', { qos: 1 }, () => {
						client.end(true, (err1) => {
							server2.close((err2) => {
								done(err1 || err2)
							})
						})
					})

					serverClient.on('publish', function onPublish(packet) {
						if (killedConnections < KILL_COUNT) {
							// Kill the first few pub attempts to simulate a flaky connection
							killedConnections++
							serverClient.destroy()

							// to avoid receiving inflight messages
							serverClient.removeListener('publish', onPublish)
						} else {
							// Keep track of acks
							if (!pubIds[packet.messageId]) {
								pubIds[packet.messageId] = 0
							}

							pubIds[packet.messageId]++

							if (pubIds[packet.messageId] > 1) {
								done(
									new Error(
										`Multiple duplicate acked publishes received for messageId ${packet.messageId}`,
									),
								)
								client.end(true)
								serverClient.destroy()
								server2.close()
							}

							serverClient.puback(packet)
						}
					})
				})
			},
		)
	})

	it(
		'check emit error on checkDisconnection w/o callback',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const server2 = new MqttServer((c) => {
				c.on('connect', (packet) => {
					c.connack({
						reasonCode: 0,
					})
				})
				c.on('publish', (packet) => {
					setImmediate(() => {
						packet.reasonCode = 0
						c.puback(packet)
					})
				})
			}).listen(ports.PORTAND118)

			const opts: IClientOptions = {
				host: 'localhost',
				port: ports.PORTAND118,
				protocolVersion: 5,
			}
			client = mqtt.connect(opts)

			// wait for the client to receive an error...
			client.on('error', (error) => {
				assert.equal(error.message, 'client disconnecting')
				server2.close((err) => done(err))
			})
			client.on('connect', () => {
				client.end(() => {
					client['_checkDisconnecting']()
				})
			})
		},
	)

	// MQTT 3.1 has no Session Present flag, so `clean` is the only thing that
	// says whether the session survived. Every other harness runs v4 or v5, so
	// without this the `protocolVersion < 4` arm of `_onConnect`'s
	// `sessionResumed` is never executed (GHSA-h8jm-hm87-fqw3).
	it(
		'should keep the incoming qos 2 state across a v3.1 reconnect with clean false',
		{
			timeout: 15000,
		},
		function _test(t, done) {
			const messageId = 1
			const staleTopic = 'v31-session'
			const messages: string[] = []
			let connections = 0
			let finished = false

			const finish = (err?: Error) => {
				if (finished) return
				finished = true
				clearTimeout(deadline)
				client2.end(true, (err1) => {
					server2.close((err2) => {
						done(err || err1 || err2)
					})
				})
			}

			const deadline = setTimeout(() => {
				finish(
					new Error(
						`the second session never completed (connections: ${connections}, messages: ${messages.length})`,
					),
				)
			}, 5000)

			const server2 = new MqttServer((serverClient) => {
				connections += 1
				const connection = connections
				serverClient.on('connect', () => {
					// No sessionPresent to give: the flag does not exist in 3.1.
					serverClient.connack({ returnCode: 0 })
					if (connection === 1) {
						serverClient.publish({
							messageId,
							topic: staleTopic,
							payload: 'Message',
							qos: 2,
						})
					} else {
						serverClient.pubrel({ messageId })
					}
				})
				serverClient.on('pubrec', () => {
					// Drop the socket before PUBREL, leaving the message in the
					// client's incoming store.
					serverClient.destroy()
				})
				serverClient.on('pubcomp', () => {
					try {
						assert.deepStrictEqual(
							messages,
							[staleTopic],
							'the session was not clean, so the stored message is still ours to deliver',
						)
					} catch (err) {
						return finish(err as Error)
					}
					finish()
				})
			}).listen(ports.PORTAND346)

			const client2 = mqtt.connect({
				host: 'localhost',
				port: ports.PORTAND346,
				protocolId: 'MQIsdp',
				protocolVersion: 3,
				// an unclean session needs a stable id to come back to
				clientId: 'v31-unclean-session',
				clean: false,
				reconnectPeriod: 100,
			})
			client2.on('message', (topic) => messages.push(topic))
			// Dropping the socket is how the test gets to connection 2, so the
			// transport errors that follow it are expected noise.
			client2.on('error', () => {})
		},
	)

	describe('connect manually', () => {
		it(
			'should not throw an error when publish after second connect',
			{
				timeout: 10000,
			},
			async function _test(t) {
				const clock = useFakeTimers({
					shouldClearNativeTimers: true,
					toFake: ['setTimeout'],
				})

				t.after(async () => {
					clock.restore()
					if (client) {
						await client.endAsync(true)
					}
				})

				const fail = await new Promise<boolean>((resolveParent) => {
					let countConnects = 0

					const publishInterval = (
						repetible: number,
						timeout: number,
						callback: (threwError: boolean) => void,
					): void => {
						const method = () =>
							new Promise<boolean>((resolve) => {
								client.publish('test', 'test', (err) => {
									if (
										err?.message.toLocaleLowerCase() ===
										'client disconnecting'
									) {
										resolve(true)
									} else {
										resolve(false)
									}
								})
							})

						if (repetible <= 0) {
							callback(false)
							return
						}

						method().then((threwError) => {
							clock.tick(timeout)

							if (threwError) {
								callback(true)
								return
							}

							publishInterval(repetible - 1, timeout, callback)
						})
					}

					client = mqtt.connect(config)

					client.on('connect', () => {
						++countConnects

						const intervalRepetible = 4
						const intervalTimeout = 250
						const connectTimeout =
							intervalRepetible * intervalTimeout

						publishInterval(
							intervalRepetible,
							intervalTimeout,
							(threwError) => {
								if (countConnects === 2) {
									resolveParent(threwError)
								}
							},
						)

						if (countConnects === 1) {
							clock.setTimeout(() => {
								client.end(() => client.connect())
							}, connectTimeout)
						}
					})
				})

				assert.isFalse(fail, 'disconnecting variable was not reset')
			},
		)

		it(
			'reset disconnecting variable to false after disconnect when option reconnectPeriod=0',
			{
				timeout: 10000,
			},
			async function _test(t) {
				client = await mqtt.connectAsync({
					...config,
					reconnectPeriod: 0,
				})

				assert.isFalse(
					client.disconnecting,
					'disconnecting should be false after connect',
				)

				const endPromise = client.endAsync()

				assert.isTrue(
					client.disconnecting,
					'disconnecting should be true processing end',
				)

				await endPromise

				assert.isFalse(
					client.disconnecting,
					'disconnecting should be false after end',
				)
			},
		)

		it(
			'reset disconnecting variable to false after disconnect when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test(t) {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				await new Promise((resolve, reject) => {
					client
						.connect()
						.on('error', (err) => {
							reject(err)
						})
						.once('connect', () => {
							resolve(undefined)
						})
				})

				assert.isFalse(
					client.disconnecting,
					'disconnecting should be false after connect',
				)

				const endPromise = client.endAsync()

				assert.isTrue(
					client.disconnecting,
					'disconnecting should be true processing end',
				)

				await endPromise

				assert.isFalse(
					client.disconnecting,
					'disconnecting should be false after end',
				)
			},
		)

		it(
			'should resolve endAsync() before connect() when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				await client.endAsync()

				assert.isTrue(
					client.disconnected,
					'client should be disconnected',
				)
				assert.isFalse(
					client.disconnecting,
					'disconnecting should be false after end',
				)
			},
		)

		it(
			'should call the callback of end(true) before connect() when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				await new Promise<void>((resolve, reject) => {
					client.end(true, (err) => (err ? reject(err) : resolve()))
				})

				assert.isTrue(
					client.disconnected,
					'client should be disconnected',
				)
			},
		)

		it(
			'should call the callback of a QoS 1 publish queued before connect() on end(true) when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				const published = new Promise<Error | undefined>((resolve) => {
					client.publish('hello', 'world', { qos: 1 }, (err) =>
						resolve(err),
					)
				})

				const [err] = await Promise.all([
					published,
					client.endAsync(true),
				])
				assert.instanceOf(err, Error)
				assert.equal(err.message, 'Connection closed')
			},
		)

		it(
			'should call the callback of end() before connect() with a QoS 1 publish queued when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				const published = new Promise<Error | undefined>((resolve) => {
					client.publish('hello', 'world', { qos: 1 }, (err) =>
						resolve(err),
					)
				})

				await new Promise<void>((resolve, reject) => {
					client.end((err) => (err ? reject(err) : resolve()))
				})

				const err = await published
				assert.instanceOf(err, Error)
				assert.equal(err.message, 'Connection closed')
				assert.isTrue(
					client.disconnected,
					'client should be disconnected',
				)
			},
		)

		it(
			'should not send a DISCONNECT queued by end() before connect() when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				client.publish('hello', 'world', { qos: 1 }, () => {})
				await client.endAsync()
				assert.lengthOf(client.queue, 0, 'nothing should be queued')

				const received: string[] = []
				server.once('client', (serverClient) => {
					serverClient.on('publish', () => received.push('publish'))
					serverClient.on('disconnect', () =>
						received.push('disconnect'),
					)
				})
				await new Promise<void>((resolve) => {
					client.once('connect', () => resolve())
					client.connect()
				})
				await client.endAsync()

				// the only DISCONNECT is the one of the second end()
				assert.deepEqual(received, ['disconnect'])
			},
		)

		it(
			'should fail a QoS 0 publish and a subscribe queued before connect() on end() when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				const published = new Promise<Error | undefined>((resolve) => {
					client.publish('hello', 'world', { qos: 0 }, (err) =>
						resolve(err),
					)
				})
				const subscribed = new Promise<Error | null>((resolve) => {
					client.subscribe(['topic', 'topic2'], (err) => resolve(err))
				})

				const [pubErr, subErr] = await Promise.all([
					published,
					subscribed,
					client.endAsync(),
				])
				assert.equal(pubErr?.message, 'Connection closed')
				assert.equal(subErr?.message, 'Connection closed')
				assert.lengthOf(client.queue, 0, 'nothing should be queued')
				// _resubscribe() skips the first connection, so check the map
				assert.isEmpty(
					Object.keys(client['_resubscribeTopics']),
					'the failed subscribe should not be resubscribed',
				)
				assert.isEmpty(client.messageIdToTopic)

				// neither the failed publish nor the failed subscribe is sent
				const received: string[] = []
				server.once('client', (serverClient) => {
					serverClient.on('publish', () => received.push('publish'))
					serverClient.on('subscribe', () =>
						received.push('subscribe'),
					)
					serverClient.on('disconnect', () =>
						received.push('disconnect'),
					)
				})
				await new Promise<void>((resolve) => {
					client.once('connect', () => resolve())
					client.connect()
				})
				await client.endAsync()

				assert.deepEqual(received, ['disconnect'])
			},
		)

		it(
			'should not fail what a live connection is still delivering on an end() from the connect handler when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
				})

				const serverClosed = new Promise<void>((resolve) => {
					server.once('client', (serverClient) => {
						serverClient.on('close', () => resolve())
					})
				})
				// big enough that delivering the queue spans several ticks
				const payload = Buffer.alloc(200 * 1024)
				const errors: (Error | undefined)[] = []
				for (let i = 0; i < 20; i++) {
					client.publish('hello', payload, (err) => errors.push(err))
				}
				const ended = new Promise<void>((resolve) => {
					client.once('connect', () => client.end(() => resolve()))
				})
				client.connect()
				await ended
				await serverClosed

				assert.isNotEmpty(errors, 'some publishes should be delivered')
				assert.deepEqual(errors, Array(errors.length).fill(undefined))
			},
		)

		it(
			'should drop a QoS 1 publish failed by end() before connect() from a persistent store and free its id when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				const outgoingStore = new Store({ clean: false })
				const messageIdProvider = new UniqueMessageIdProvider()
				client = mqtt.connect({
					...config,
					manualConnect: true,
					outgoingStore,
					messageIdProvider,
				})

				const published = new Promise<Error | undefined>((resolve) => {
					client.publish('hello', 'world', { qos: 1 }, (err) =>
						resolve(err),
					)
				})
				const messageId = client.getLastMessageId()

				const [err] = await Promise.all([published, client.endAsync()])
				assert.equal(err?.message, 'Connection closed')

				const storeErr = await new Promise<Error | null>((resolve) => {
					outgoingStore.get({ messageId }, (e) => resolve(e))
				})
				assert.equal(storeErr?.message, 'missing packet')
				assert.isTrue(
					messageIdProvider.register(messageId),
					'the message id should be free',
				)
			},
		)

		it(
			'should fail a QoS 0 publish and a subscribe queued while offline on end() when option manualConnect=true',
			{
				timeout: 10000,
			},
			async function _test() {
				client = mqtt.connect({
					...config,
					manualConnect: true,
					// stay offline after the server drops the connection
					reconnectPeriod: 60000,
				})

				const firstClient = new Promise<Connection>((resolve) => {
					server.once('client', resolve)
				})
				await new Promise<void>((resolve) => {
					client.once('connect', () => resolve())
					client.connect()
				})
				const offline = new Promise<void>((resolve) => {
					client.once('offline', () => resolve())
				})
				;(await firstClient).destroy()
				await offline

				const published = new Promise<Error | undefined>((resolve) => {
					client.publish('hello', 'world', { qos: 0 }, (err) =>
						resolve(err),
					)
				})
				const subscribed = new Promise<Error | null>((resolve) => {
					client.subscribe(['topic', 'topic2'], (err) => resolve(err))
				})

				const [pubErr, subErr] = await Promise.all([
					published,
					subscribed,
					client.endAsync(),
				])
				assert.equal(pubErr?.message, 'Connection closed')
				assert.equal(subErr?.message, 'Connection closed')
				assert.lengthOf(client.queue, 0, 'nothing should be queued')
				assert.isEmpty(
					Object.keys(client['_resubscribeTopics']),
					'the failed subscribe should not be resubscribed',
				)

				const received: string[] = []
				const serverClosed = new Promise<void>((resolve) => {
					server.once('client', (serverClient) => {
						serverClient.on('publish', () =>
							received.push('publish'),
						)
						serverClient.on('subscribe', () =>
							received.push('subscribe'),
						)
						serverClient.on('disconnect', () =>
							received.push('disconnect'),
						)
						serverClient.on('close', () => resolve())
					})
				})
				// reconnect(): connect() after an end() while reconnecting
				// leaves the client marked disconnected
				await new Promise<void>((resolve) => {
					client.once('connect', () => resolve())
					client.reconnect()
				})
				await client.endAsync()
				await serverClosed

				assert.deepEqual(received, ['disconnect'])
			},
		)
	})

	describe('async methods', () => {
		it(
			'connect-subscribe-unsubscribe-end',
			{
				timeout: 15000,
			},
			function _test(t) {
				return new Promise<void>(async (resolve, reject) => {
					server.once('client', (serverClient) => {
						serverClient.on('publish', async (packet) => {
							assert.equal(packet.topic, 'hello')
							assert.equal(packet.payload.toString(), 'world')
							await client.unsubscribeAsync('hello')
							await client.endAsync()
							resolve()
						})
					})

					client = await mqtt.connectAsync(config)

					const sub = await client.subscribeAsync('hello')

					assert.equal(sub[0].topic, 'hello')
					assert.equal(sub[0].qos, 0)

					await client.publishAsync('hello', 'world')
				})
			},
		)

		it(
			'connect should throw error',
			{
				timeout: 5000,
			},
			async function _test(t) {
				let error = false

				try {
					await mqtt.connectAsync({
						port: 1000,
						host: '127.0.0.1',
						reconnectPeriod: 0,
					})
				} catch (err) {
					error = true
					assert.isTrue(err.message.includes('ECONNREFUSED'))
				}

				assert.isTrue(error)
			},
		)

		it(
			'publish should throw error',
			{
				timeout: 5000,
			},
			async function _test(t) {
				let error = false

				try {
					client = await mqtt.connectAsync(config)
					client.disconnecting = true
					await client.publishAsync('#/#', 'world')
				} catch (err) {
					error = true
					client.disconnecting = false
					assert.equal(err.message, 'client disconnecting')
				}

				await client.endAsync()

				assert.isTrue(error)
			},
		)
	})
})
