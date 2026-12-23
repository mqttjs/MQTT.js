/**
 * Testing dependencies
 */
import { assert } from 'chai'
import sinon from 'sinon'
import fs from 'fs'
import { once } from 'events'
import { Readable } from 'stream'
import levelStore from 'mqtt-level-store'
import {
	generate,
	type IConnackPacket,
	type IPublishPacket,
	type IPubrelPacket,
	type ISubackPacket,
	type QoS,
} from 'mqtt-packet'
import { type DoneCallback, ErrorWithReasonCode } from 'src/lib/shared'
import { fail } from 'assert'
import { describe, it, beforeEach, afterEach, after } from 'node:test'
import type Connection from 'mqtt-connection'
import type { AddressInfo } from 'net'
import Store from '../../src/lib/store'
import serverBuilderFn from './server_helpers_for_client_tests'
import handlePubrel from '../../src/lib/handlers/pubrel'
import TeardownHelper from './helpers/TeardownHelper'
import handle from '../../src/lib/handlers/index'
import handlePublish from '../../src/lib/handlers/publish'
import mqtt, {
	type IClientOptions,
	type IClientPublishOptions,
	type IClientSubscribeOptions,
	type ISubscriptionMap,
	type ISubscriptionRequest,
} from '../../src'

/**
 * These tests try to be consistent with names for servers (brokers) and clients,
 * but it can be confusing. To make it easier, here is a handy translation
 * chart:
 *
 * name           | meaning
 * ---------------|--------
 * client         | The MQTT.js client object being tested. A new instance is created for each test (by calling the `connect` function.)
 * server         | A mock broker that you can control. The same server instance is used for all tests, so only use this if you plan to clean up when you're done.
 * serverBuilder  | A factory that can make mock test servers (MQTT brokers). Useful if you need to do things that you can't (or don't want to) clean up after your test is done.
 * server2        | The name used for mock brokers that are created for an individual test and then destroyed.
 * serverClient   | An socket on the mock broker. This gets created when your client connects and gets collected when you're done with it.
 *
 * Also worth noting:
 *
 * `serverClient.disconnect()` does not disconnect that socket. Instead, it sends an MQTT disconnect packet.
 * If you want to disconnect the socket from the broker side, you probably want to use `serverClient.destroy()`
 * or `serverClient.stream.destroy()`.
 *
 */

const fakeTimersOptions = {
	shouldClearNativeTimers: true,
}

export default function abstractTest(server, config, ports) {
	const version = config.protocolVersion || 4
	const teardownHelper = new TeardownHelper()

	function connect(opts?: IClientOptions | string) {
		if (typeof opts === 'string') {
			opts = { host: opts }
		}
		opts = { ...config, ...opts } as IClientOptions
		const instance = mqtt.connect(opts)
		teardownHelper.addClient(instance)
		return instance
	}

	function serverBuilder(...args: Parameters<typeof serverBuilderFn>) {
		const instance = serverBuilderFn(...args)
		teardownHelper.addServer(instance)
		return instance
	}

	/**
	 * Assertions in the tests below run inside client and server event
	 * handlers, outside the test's own stack: a throw there would never reach
	 * `done` and the test would hang to its timeout instead of failing
	 * readably. `check` routes the failure to `done`, `finish` ends the test,
	 * `deadline` fails it with a named message if the event it waits for never
	 * arrives, and all of them are guarded so only the first one wins.
	 */
	const guardDone = (done: DoneCallback) => {
		let finished = false
		let timer: NodeJS.Timeout
		const finish = (err?: Error) => {
			if (finished) return
			finished = true
			clearTimeout(timer)
			done(err)
		}
		return {
			finish,
			deadline(ms: number, regression: string) {
				clearTimeout(timer)
				timer = setTimeout(() => finish(new Error(regression)), ms)
			},
			check(fn: () => void) {
				if (finished) return
				try {
					fn()
				} catch (err) {
					finish(err as Error)
				}
			},
		}
	}

	/** CONNACK with Session Present 1 from the second connection on, if `keepsSession`. */
	const resumedConnack = (connection: number, keepsSession = true) => {
		const sessionPresent = keepsSession && connection > 1
		return version === 5
			? { reasonCode: 0, sessionPresent }
			: { returnCode: 0, sessionPresent }
	}

	async function beforeEachExec() {
		await teardownHelper.runAll()
		teardownHelper.reset({ removeOnce: true })
	}

	async function afterExec() {
		await teardownHelper.runAll()
		teardownHelper.reset()
	}

	after(afterExec)

	describe('closing', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should emit close if stream closes', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				client.stream.end()
			})
			client.once('close', () => {
				client.end((err) => done(err))
			})
		})

		it('should mark the client as disconnected', function _test(t, done) {
			const client = connect()

			client.once('close', () => {
				client.end((err) => {
					if (!client.connected) {
						done(err)
					} else {
						done(new Error('Not marked as disconnected'))
					}
				})
				assert.isFalse(client.connected)
			})
			client.once('connect', () => {
				client.stream.end()
			})
		})

		it('should destroy keepalive manager if stream closes', function _test(t, done) {
			const client = connect()

			client.once('close', () => {
				assert.notExists(client.keepaliveManager)

				client.end(true, (err) => done(err))
			})

			client.once('connect', () => {
				assert.exists(client.keepaliveManager)

				client.stream.end()
			})
		})

		it('should emit close after end called', function _test(t, done) {
			const client = connect()

			client.once('close', () => {
				done()
			})

			client.once('connect', () => {
				client.end()
			})
		})

		it('should call the forced end callback only after close', function _test(t, done) {
			const { check, finish } = guardDone(done)
			const client = connect()
			let closed = false

			client.once('close', () => {
				closed = true
			})

			client.once('connect', () => {
				client.end(true, (err) => {
					check(() => {
						assert.isTrue(closed, 'end callback ran before close')
					})
					finish(err)
				})
			})
		})

		it('should emit end after end called and client must be disconnected', function _test(t, done) {
			const client = connect()

			client.once('end', () => {
				if (client.disconnected) {
					return done()
				}
				done(new Error('client must be disconnected'))
			})

			client.once('connect', () => {
				client.end()
			})
		})

		it('should pass store close error to end callback but not to end listeners (incomingStore)', function _test(t, done) {
			const store = new Store()
			const client = connect({ incomingStore: store })

			store.close = (cb) => {
				cb(new Error('test'))
			}
			client.once('end', (...args) => {
				if (args.length === 0) {
					return
				}
				throw new Error('no argument should be passed to event')
			})

			client.once('connect', () => {
				client.end((testError) => {
					if (testError && testError.message === 'test') {
						return done()
					}
					throw new Error('bad argument passed to callback')
				})
			})
		})

		it('should pass store close error to end callback but not to end listeners (outgoingStore)', function _test(t, done) {
			const store = new Store()
			const client = connect({ outgoingStore: store })

			store.close = (cb) => {
				cb(new Error('test'))
			}
			client.once('end', (...args) => {
				if (args.length === 0) {
					return
				}
				throw new Error('no argument should be passed to event')
			})

			client.once('connect', () => {
				client.end((testError) => {
					if (testError && testError.message === 'test') {
						return done()
					}
					throw new Error('bad argument passed to callback')
				})
			})
		})

		it('should return `this` if end called twice', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				client.end()
				const value = client.end()
				if (value === client) {
					done()
				} else {
					done(new Error('Not returning client.'))
				}
			})
		})

		it('should emit end only on first client end', function _test(t, done) {
			const client = connect()

			client.once('end', () => {
				const timeout = setTimeout(() => done(), 200)
				client.once('end', () => {
					clearTimeout(timeout)
					done(new Error('end was emitted twice'))
				})
				client.end()
			})

			client.once('connect', () => {
				client.end()
			})
		})

		it('should destroy keepalive manager after end called', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				assert.exists(client.keepaliveManager)
				client.end((err) => {
					assert.notExists(client.keepaliveManager)
					done(err)
				})
			})
		})

		it('should be able to end even on a failed connection', function _test(t, done) {
			const client = connect({ host: 'this_hostname_should_not_exist' })

			const timeout = setTimeout(() => {
				done(new Error('Failed to end a disconnected client'))
			}, 500)

			setTimeout(() => {
				client.end((err) => {
					clearTimeout(timeout)
					done(err)
				})
			}, 200)
		})

		it('should emit end even on a failed connection', function _test(t, done) {
			const client = connect({ host: 'this_hostname_should_not_exist' })
			let timeoutEmitted = false

			const timeout = setTimeout(() => {
				timeoutEmitted = true
				done(new Error('Disconnected client has failed to emit end'))
			}, 500)

			client.once('end', () => {
				// Prevent hanging test if `end` is not emitted before timeout
				if (!timeoutEmitted) {
					clearTimeout(timeout)
					done()
				}
			})

			// after 200ms manually invoke client.end
			setTimeout(() => {
				client.end.call(client)
			}, 200)
		})

		it.skip('should emit end only once for a reconnecting client', function _test(t, done) {
			// I want to fix this test, but it will take signficant work, so I am marking it as a skipping test right now.
			// Reason for it is that there are overlaps in the reconnectTimer and connectTimer. In the PR for this code
			// there will be gists showing the difference between a successful test here and a failed test. For now we
			// will add the retries syntax because of the flakiness.
			const client = connect({
				host: 'this_hostname_should_not_exist',
				connectTimeout: 10,
				reconnectPeriod: 20,
			})
			setTimeout(() => done(), 1000)
			const endCallback = () => {
				assert.strictEqual(
					spy.callCount,
					1,
					'end was emitted more than once for reconnecting client',
				)
			}

			const spy = sinon.spy(endCallback)
			client.on('end', spy)
			setTimeout(() => {
				client.end.call(client)
			}, 300)
		})
	})

	describe('connecting', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should connect to the broker', function _test(t, done) {
			const client = connect()
			client.on('error', done)

			server.once('client', () => {
				client.end((err) => done(err))
			})
		})

		it('should send a default client id', function _test(t, done) {
			const client = connect()
			client.on('error', done)

			server.once('client', (serverClient) => {
				serverClient.once('connect', (packet) => {
					assert.include(packet.clientId, 'mqttjs')
					client.end((err) => done(err))
				})
			})
		})

		it('should send be clean by default', function _test(t, done) {
			const client = connect()
			client.on('error', done)

			server.once('client', (serverClient) => {
				serverClient.once('connect', (packet) => {
					assert.strictEqual(packet.clean, true)
					client.end((err) => done(err))
				})
			})
		})

		it('should connect with the given client id', function _test(t, done) {
			const client = connect({ clientId: 'testclient' })
			client.on('error', (err) => {
				throw err
			})

			server.once('client', (serverClient) => {
				serverClient.once('connect', (packet) => {
					assert.include(packet.clientId, 'testclient')
					client.end((err) => done(err))
				})
			})
		})

		it('should connect with the client id and unclean state', function _test(t, done) {
			const client = connect({ clientId: 'testclient', clean: false })
			client.on('error', (err) => {
				throw err
			})

			server.once('client', (serverClient) => {
				serverClient.once('connect', (packet) => {
					assert.include(packet.clientId, 'testclient')
					assert.isFalse(packet.clean)
					client.end(false, (err) => done(err))
				})
			})
		})

		it('should require a clientId with clean=false', function _test(t, done) {
			let errorCaught = false

			try {
				const client = connect({ clean: false })
				client.on('error', (err) => {
					done(err)
				})
			} catch (err) {
				errorCaught = true
				assert.strictEqual(
					err.message,
					'Missing clientId for unclean clients',
				)
				done()
			} finally {
				if (!errorCaught) {
					done(new Error('Client should have thrown an error'))
				}
			}
		})

		it('should default to localhost', function _test(t, done) {
			const client = connect({ clientId: 'testclient' })
			client.on('error', (err) => {
				throw err
			})

			server.once('client', (serverClient) => {
				serverClient.once('connect', (packet) => {
					assert.include(packet.clientId, 'testclient')
					client.end((err) => done(err))
				})
			})
		})

		it('should emit connect', function _test(t, done) {
			const client = connect()
			client.once('connect', (packet: mqtt.IConnackPacket) => {
				assert.equal(packet.cmd, 'connack')
				client.end(true, (err) => done(err))
			})
			client.once('error', done)
		})

		it('should provide connack packet with connect event', function _test(t, done) {
			const connack =
				version === 5
					? { reasonCode: 0, sessionPresent: undefined }
					: { returnCode: 0, sessionPresent: undefined }
			server.once('client', (serverClient) => {
				connack.sessionPresent = true
				serverClient.connack(connack)
				server.once('client', (serverClient2) => {
					connack.sessionPresent = false
					serverClient2.connack(connack)
				})
			})

			const client = connect()
			client.once('connect', (packet) => {
				assert.strictEqual(packet.sessionPresent, true)
				client.once('connect', (packet2) => {
					assert.strictEqual(packet2.sessionPresent, false)
					client.end((err) => done(err))
				})
			})
		})

		it('should mark the client as connected', function _test(t, done) {
			const client = connect()
			client.once('connect', () => {
				assert.isTrue(client.connected)
				client.end((err) => done(err))
			})
		})

		it('should emit error on invalid clientId', function _test(t, done) {
			const client = connect({ clientId: 'invalid' })
			client.once('connect', () => {
				done(new Error('Should not emit connect'))
			})
			client.once('error', (error: ErrorWithReasonCode) => {
				const value = version === 5 ? 128 : 2
				assert.strictEqual(error.code, value) // code for clientID identifer rejected
				client.end((err) => done(err))
			})
		})

		it('should emit error event if the socket refuses the connection', function _test(t, done) {
			// fake a port
			const client = connect({ port: 4557 })

			client.on('error', (e: any) => {
				assert.equal(e.code, 'ECONNREFUSED')
				client.end((err) => done(err))
			})
		})

		it('should have different client ids', function _test(t, done) {
			// bug identified in this test: the client.end callback is invoked twice, once when the `end`
			// method completes closing the stores and invokes the callback, and another time when the
			// stream is closed. When the stream is closed, for some reason the closeStores method is called
			// a second time.
			const client1 = connect()
			const client2 = connect()

			assert.notStrictEqual(
				client1.options.clientId,
				client2.options.clientId,
			)
			client1.end(true, () => {
				client2.end(true, () => {
					done()
				})
			})
		})
	})

	describe('duplicate connack', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		const connackFor = (rc = 0) =>
			version === 5 ? { reasonCode: rc } : { returnCode: rc }

		/**
		 * `serverClient.connack()` / `.publish()` write one packet each, so
		 * whether they land in the client as one TCP chunk is up to the
		 * kernel. These build the bytes by hand so a test can write a whole
		 * attack chunk with a single `serverClient.stream.write`, which is what
		 * makes the "rest of the chunk" part of these regressions reproducible:
		 * the client parses the whole chunk into its queue before handling the
		 * first packet of it.
		 */
		const rawConnack = (rc = 0) =>
			generate(
				{
					cmd: 'connack',
					sessionPresent: false,
					...connackFor(rc),
				} as IConnackPacket,
				{ protocolVersion: version },
			)

		const rawPublish = (topic: string, qos: QoS = 0, messageId?: number) =>
			generate(
				{
					cmd: 'publish',
					topic,
					payload: Buffer.from('LEAKED'),
					qos,
					dup: false,
					retain: false,
					messageId,
				} as IPublishPacket,
				{ protocolVersion: version },
			)

		it(
			'should reject a second connack on an established connection',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish } = guardDone(done)
				let connectEvents = 0
				let subscribes = 0
				let publishes = 0
				// the unique provider is the one whose occupancy `clear()` really wipes
				const messageIdProvider = new mqtt.UniqueMessageIdProvider()
				let inflightId: number
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () => {
							serverClient.connack(connackFor())
						})
						serverClient.on('subscribe', (packet) => {
							subscribes++
							if (subscribes > 1) {
								check(() => {
									assert.fail(
										'a duplicate connack must not resubscribe',
									)
								})
								return
							}
							serverClient.suback({
								messageId: packet.messageId,
								granted: packet.subscriptions.map((e) => e.qos),
							})
						})
						serverClient.on('publish', () => {
							publishes++
							if (publishes > 1) {
								check(() => {
									assert.fail(
										'a duplicate connack must not replay the stored publish',
									)
								})
								return
							}
							// never puback: the qos 1 message stays in the outgoing store,
							// which is what a duplicate connack would replay
							// [MQTT-3.2.0-2] violation
							serverClient.connack(connackFor())
						})
					},
				)
				teardownHelper.addServer(server2)

				server2.listen(ports.PORTAND51, () => {
					const client = connect({
						port: ports.PORTAND51,
						host: 'localhost',
						reconnectPeriod: 0,
						messageIdProvider,
					})
					teardownHelper.addClient(client)

					client.on('connect', () => {
						connectEvents++
						if (connectEvents > 1) {
							// fail here rather than on a settle timeout, so a
							// regression reads as an assertion and not a hang
							check(() => {
								assert.fail(
									'a duplicate connack must not re-emit connect',
								)
							})
							return
						}
						client.subscribe('dup/connack', { qos: 1 })
						client.publish('dup/connack', 'payload', { qos: 1 })
						inflightId = client.getLastMessageId()
					})

					client.on('error', (err: ErrorWithReasonCode) => {
						check(() => {
							assert.strictEqual(err.code, 130)
							assert.include(err.message, 'duplicate CONNACK')
							// the id of the still unacked publish must stay occupied:
							// `register` only succeeds on a vacant id
							assert.isFalse(
								messageIdProvider.register(inflightId),
							)
						})
					})

					// reaching `close` at all is the teardown, and nothing the
					// client might still have replayed can reach the server
					// past it. Anything it wrongly did before has already
					// tripped one of the handlers above.
					client.on('close', () => {
						check(() => {
							assert.isFalse(client.connected)
						})
						client.end(true, (err2) => finish(err2))
					})
				})
			},
		)

		it(
			'should drop the rest of the chunk a duplicate connack arrived in',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				const qos2Id = 7
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () => {
							// The whole attack in one chunk. The client parses
							// all four packets into its queue before handling
							// the first, so the teardown the duplicate connack
							// triggers arrives with two publishes still queued
							// behind it.
							serverClient.stream.write(
								Buffer.concat([
									rawConnack(),
									rawConnack(),
									rawPublish('after/teardown'),
									rawPublish('after/teardown', 2, qos2Id),
								]),
							)
						})
					},
				)
				teardownHelper.addServer(server2)

				server2.listen(ports.PORTAND56, () => {
					const client = connect({
						port: ports.PORTAND56,
						host: 'localhost',
						reconnectPeriod: 0,
					})
					teardownHelper.addClient(client)

					client.on('message', (topic) => {
						// fail here rather than on the close assertions, so a
						// regression names the packet that got through
						check(() => {
							assert.fail(
								`a publish behind the duplicate connack was delivered after the teardown: ${topic}`,
							)
						})
					})

					client.on('error', (err: ErrorWithReasonCode) => {
						check(() => {
							assert.strictEqual(err.code, 130)
							assert.include(err.message, 'duplicate CONNACK')
						})
					})

					client.on('close', () => {
						check(() => {
							client.incomingStore.get(
								{ messageId: qos2Id },
								(err) => {
									assert.instanceOf(
										err,
										Error,
										'a qos 2 publish behind the duplicate connack was stored: its message id stays occupied and the store entry is replayed on every reconnect',
									)
								},
							)
						})
						client.end(true, (err2) => finish(err2))
					})

					deadline(
						3000,
						'the client never closed the connection after a duplicate connack',
					)
				})
			},
		)

		it(
			'should reject an accepting connack that follows a refused one',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				const rcNotAuthorized = 135
				let connectEvents = 0
				const errors: ErrorWithReasonCode[] = []
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () => {
							// One chunk: the refusal tears the connection down,
							// but the accepting connack is already parsed into
							// the client's queue by then, so the wire is closed
							// too late to help. Only dropping the rest of the
							// chunk -- and, behind it, the `connackReceived`
							// gate -- can stop it from connecting the client.
							serverClient.stream.write(
								Buffer.concat([
									rawConnack(rcNotAuthorized),
									rawConnack(),
								]),
							)
						})
					},
				)
				teardownHelper.addServer(server2)

				server2.listen(ports.PORTAND53, () => {
					const client = connect({
						port: ports.PORTAND53,
						host: 'localhost',
						reconnectPeriod: 0,
					})
					teardownHelper.addClient(client)

					client.on('connect', () => {
						connectEvents++
						// fail here rather than on the settle timeout, so a
						// regression reads as an assertion and not a hang
						check(() => {
							assert.fail(
								'a connack following a refused one must not connect the client',
							)
						})
					})

					client.on('error', (err: ErrorWithReasonCode) => {
						errors.push(err)
						check(() => {
							assert.deepEqual(
								errors.map((e) => e.message),
								['Connection refused: Not authorized'],
								'the connack that followed the refused one was handled: the rest of the chunk was not dropped',
							)
							assert.strictEqual(err.code, rcNotAuthorized)
							// the refused connack never set `connected`, so a
							// gate on that property would have let the second
							// one through
							assert.isFalse(client.connected)
						})
					})

					// the refused connack closed the connection; the `connect`
					// handler above has already failed the test if the client
					// ever came up on this socket
					client.on('close', () => {
						check(() => {
							assert.strictEqual(connectEvents, 0)
							assert.strictEqual(errors.length, 1)
						})
						client.end(true, (err2) => finish(err2))
					})

					deadline(
						3000,
						'the client never closed the connection after a refused connack',
					)
				})
			},
		)

		it(
			'should close the connection and drop the chunk on a refused connack',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				const rcNotAuthorized = 135
				let connections = 0
				let socketClosed = false
				const messages: string[] = []
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						// writing to a destroyed socket comes back as a stream
						// error, and an unhandled `error` on the connection
						// would take the run down
						serverClient.on('error', () => {})
						serverClient.on('connect', () => {
							connections++
							// the refusal and a publish in one chunk, then more
							// publishes afterwards: a broker that was never
							// told the client went away keeps streaming
							serverClient.stream.write(
								Buffer.concat([
									rawConnack(rcNotAuthorized),
									rawPublish('after/refusal'),
								]),
							)
							const timer = setInterval(() => {
								serverClient.stream.write(
									rawPublish('after/refusal'),
								)
							}, 20)
							teardownHelper.add({}, () => clearInterval(timer))
							serverClient.on('close', () => clearInterval(timer))
						})
					},
				)
				teardownHelper.addServer(server2)

				server2.on('connection', (socket) => {
					socket.on('close', () => {
						socketClosed = true
					})
				})

				server2.listen(ports.PORTAND55, () => {
					const client = connect({
						port: ports.PORTAND55,
						host: 'localhost',
						// `reconnectOnConnackError` is off (the default), so
						// the teardown must not retry a connection the broker
						// actively denied -- but the period has to be short
						// enough that a regression would have retried by the
						// time the assertions run
						reconnectPeriod: 30,
					})
					teardownHelper.addClient(client)

					client.on('message', (topic) => {
						messages.push(topic)
					})

					client.on('error', (err: ErrorWithReasonCode) => {
						check(() => {
							assert.strictEqual(err.code, rcNotAuthorized)
						})
					})

					client.on('close', () => {
						// let the broker's post-refusal publishes arrive, if
						// the socket is somehow still open, before asserting
						const settle = setTimeout(() => {
							check(() => {
								assert.deepEqual(
									messages,
									[],
									'a refused connack delivered messages to the application it just refused',
								)
								assert.isTrue(
									socketClosed,
									'the broker still sees the socket open after a refused connack',
								)
								assert.strictEqual(
									connections,
									1,
									'`reconnectOnConnackError` is off: a denied connection must not be retried',
								)
							})
							client.end(true, (err) => finish(err))
						}, 200)
						teardownHelper.add({}, () => clearTimeout(settle))
					})

					deadline(
						3000,
						'the client never closed the connection after a refused connack: the socket stayed open with no timers and no reconnect',
					)
				})
			},
		)

		it(
			'should accept the connack of a new connection after a disconnect',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				let connectEvents = 0
				let subscribes = 0
				let client: mqtt.MqttClient | null = null
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () => {
							serverClient.connack(connackFor())
						})
						serverClient.on('subscribe', (packet) => {
							subscribes++
							serverClient.suback({
								messageId: packet.messageId,
								granted: packet.subscriptions.map((e) => e.qos),
							})

							if (subscribes === 1) {
								// drop the connection, the client must reconnect
								serverClient.stream.destroy()
							} else {
								// resubscribed on the new connection
								check(() => {
									assert.strictEqual(connectEvents, 2)
								})
								client.end(true, (err) => finish(err))
							}
						})
					},
				)
				teardownHelper.addServer(server2)

				server2.listen(ports.PORTAND52, () => {
					client = connect({
						port: ports.PORTAND52,
						host: 'localhost',
						reconnectPeriod: 100,
					})
					teardownHelper.addClient(client)

					client.on('error', (err) => finish(err))

					client.on('connect', () => {
						connectEvents++
						if (connectEvents === 1) {
							client.subscribe('dup/connack/reconnect', {
								qos: 1,
							})
						}
					})

					// This is the no-regression test for reconnection: if the
					// duplicate-CONNACK gate ever rejected the CONNACK of a new
					// network connection, nothing here would throw -- the
					// resubscribe would simply never arrive and the test would
					// hang to its timeout with nothing said about why.
					deadline(
						3000,
						'the client never resubscribed on the new connection: the connack of a reconnect was rejected',
					)
				})
			},
		)
	})

	describe('malformed packet', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		const rawPublish = (topic: string, payload: Buffer, qos: QoS = 0) =>
			generate(
				{
					cmd: 'publish',
					topic,
					payload,
					qos,
					messageId: qos ? 1 : undefined,
					dup: false,
					retain: false,
				} as IPublishPacket,
				{ protocolVersion: version },
			)

		// a PUBREL with header flags 0 instead of 2: malformed in both 3.1.1
		// and 5.0
		const malformed = Buffer.from([0x60, 0x02, 0x00, 0x01])

		it(
			'should close the connection on a malformed packet and reconnect',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				// a PUBLISH whose payload is itself a whole PUBLISH: a client
				// that parses on at the wrong offset reads the inner one
				const inner = rawPublish('forged', Buffer.from('x'))
				const outer = rawPublish('outer', inner)
				const innerStart = outer.length - inner.length
				// Three chunks while the client is still handling `slow`, so
				// the last two wait in its write buffer: the malformed packet
				// (behind a publish of the same chunk) and then bytes that
				// only parse as a packet from the wrong offset.
				const attack = [
					rawPublish('slow', Buffer.from('x'), 1),
					Buffer.concat([
						rawPublish('before', Buffer.from('x')),
						malformed,
						outer.subarray(0, innerStart),
					]),
					outer.subarray(innerStart),
				]
				let connections = 0
				let disconnect: { reasonCode?: number } | undefined
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('error', () => {})
						serverClient.stream.on('error', () => {})
						serverClient.on('disconnect', (packet) => {
							disconnect = packet
						})
						serverClient.on('connect', () => {
							connections++
							if (connections === 1) {
								serverClient.connack(
									version === 5
										? { reasonCode: 0 }
										: { returnCode: 0 },
								)
								attack.forEach((chunk, i) => {
									setTimeout(
										() => serverClient.stream.write(chunk),
										50 * (i + 1),
									)
								})
								return
							}
							// reconnect was not disabled by the teardown
							check(() => {
								if (version === 5) {
									assert.strictEqual(
										disconnect?.reasonCode,
										0x81,
									)
								} else {
									assert.isUndefined(disconnect)
								}
							})
							client.end(true, (err) => finish(err))
						})
					},
				)

				const errors: Error[] = []
				let client: mqtt.MqttClient
				server2.listen(ports.PORTAND352, () => {
					client = connect({
						port: ports.PORTAND352,
						host: 'localhost',
						reconnectPeriod: 200,
					})
					// outlasts the attack writes (50-150ms) so they buffer
					client.handleMessage = (packet, callback) => {
						setTimeout(callback, 300)
					}

					client.on('message', (topic) => {
						if (topic === 'slow') return
						check(() => {
							assert.fail(
								`a publish was handled after a malformed packet: ${topic}`,
							)
						})
					})
					client.on('error', (err: ErrorWithReasonCode) => {
						errors.push(err)
						check(() => {
							assert.strictEqual(err.code, 0x81)
							assert.isTrue(
								client.stream.destroyed,
								'error emitted before the teardown',
							)
						})
					})
					client.once('close', () => {
						check(() =>
							assert.lengthOf(
								errors,
								1,
								'a second error before close',
							),
						)
					})

					deadline(
						3000,
						'the client did not reconnect after closing on a malformed packet',
					)
				})
			},
		)

		it(
			'should not send a DISCONNECT 0x81 on a malformed packet during end()',
			{ timeout: 5000 },
			function _test(t, done) {
				const { check, finish } = guardDone(done)
				const reasonCodes: (number | undefined)[] = []
				server.once('client', (serverClient) => {
					serverClient.on('disconnect', (packet) => {
						reasonCodes.push(packet.reasonCode)
					})
				})
				const client = connect()
				client.on('error', () => {})
				client.once('connect', () => {
					client.end((err) => {
						// give the server time to read what was flushed
						setTimeout(() => {
							check(() => assert.notInclude(reasonCodes, 0x81))
							finish(err)
						}, 100)
					})
					// inside the window between end()'s DISCONNECT and its
					// `stream.end()`
					client.stream.emit('data', malformed)
				})
			},
		)
	})

	describe('handling offline states', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should emit offline event once when the client transitions from connected states to disconnected ones', function _test(t, done) {
			const client = connect({ reconnectPeriod: 20 })

			client.on('connect', () => {
				client.stream.end()
			})

			client.on('offline', () => {
				client.end(true, done)
			})
		})

		it('should emit offline event once when the client (at first) can NOT connect to servers', function _test(t, done) {
			// fake a port
			const client = connect({ reconnectPeriod: 20, port: 4557 })

			client.on('error', () => {})

			client.on('offline', () => {
				client.end(true, done)
			})
		})
	})

	describe('topic validations when subscribing', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should be ok for well-formated topics', function _test(t, done) {
			const client = connect()
			client.subscribe(
				[
					'+',
					'+/event',
					'event/+',
					'#',
					'event/#',
					'system/event/+',
					'system/+/event',
					'system/registry/event/#',
					'system/+/event/#',
					'system/registry/event/new_device',
					'system/+/+/new_device',
				],
				(err) => {
					client.end(() => {
						if (err) {
							return done(err)
						}
						done()
					})
				},
			)
		})

		it('should return an error (via callbacks) for topic #/event', function _test(t, done) {
			const client = connect()
			client.subscribe(['#/event', 'event#', 'event+'], (err) => {
				client.end(false, () => {
					if (err) {
						return done()
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an empty array for duplicate subs', function _test(t, done) {
			const client = connect()
			client.subscribe('event', (err, granted1) => {
				if (err) {
					return done(err)
				}
				client.subscribe('event', (err2, granted2) => {
					if (err2) {
						return done(err2)
					}
					assert.isArray(granted2)
					assert.isEmpty(granted2)
					client.end((err3) => done(err3))
				})
			})
		})

		it('should return an error (via callbacks) for topic #/event', function _test(t, done) {
			const client = connect()
			client.subscribe('#/event', (err) => {
				client.end(() => {
					if (err) {
						return done()
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an error (via callbacks) for topic event#', function _test(t, done) {
			const client = connect()
			client.subscribe('event#', (err) => {
				client.end(() => {
					if (err) {
						return done()
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an error (via callbacks) for topic system/#/event', function _test(t, done) {
			const client = connect()
			client.subscribe('system/#/event', (err) => {
				client.end(() => {
					if (err) {
						return done()
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an error (via callbacks) for empty topic list', function _test(t, done) {
			const client = connect()
			client.subscribe([], (subErr) => {
				client.end((endErr) => {
					if (subErr) {
						return done(endErr)
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an error (via callbacks) for topic system/+/#/event', function _test(t, done) {
			const client = connect()
			client.subscribe('system/+/#/event', (subErr) => {
				client.end(true, (endErr) => {
					if (subErr) {
						return done(endErr)
					}
					done(new Error('Validations do NOT work'))
				})
			})
		})

		it('should return an error (via callbacks) and send no SUBSCRIBE for an empty topic filter', function _test(t, done) {
			// [MQTT-4.7.3-1]: a topic filter is at least one character long
			const { check, finish } = guardDone(done)
			const client = connect()
			let sent = false
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'subscribe') sent = true
			})
			client.once('connect', () => {
				client.subscribe(['valid', ''], (subErr) => {
					check(() => {
						assert.instanceOf(subErr, Error)
						assert.strictEqual(subErr.message, "Invalid topic ''")
						assert.isFalse(sent, 'a SUBSCRIBE was sent')
						assert.notProperty(client['_resubscribeTopics'], '')
					})
					client.end(true, (endErr) => finish(endErr))
				})
			})
		})
	})

	describe('offline messages', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should queue message until connected', function _test(t, done) {
			const client = connect()

			client.publish('test', 'test')
			client.subscribe('test')
			client.unsubscribe('test')
			assert.strictEqual(client.queue.length, 3)

			client.once('connect', () => {
				assert.strictEqual(client.queue.length, 0)
				client.end((err) => done(err))
			})
		})

		it('should not queue qos 0 messages if queueQoSZero is false', function _test(t, done) {
			const client = connect({ queueQoSZero: false })

			client.publish('test', 'test', { qos: 0 })
			assert.strictEqual(client.queue.length, 0)
			client.on('connect', () => {
				client.end((err) => done(err))
			})
		})

		it('should queue qos != 0 messages', function _test(t, done) {
			const client = connect({ queueQoSZero: false })

			client.publish('test', 'test', { qos: 1 })
			client.publish('test', 'test', { qos: 2 })
			client.subscribe('test')
			client.unsubscribe('test')
			assert.strictEqual(client.queue.length, 2)
			client.on('connect', () => {
				client.end((err) => done(err))
			})
		})

		it('should not interrupt messages', function _test(t, done) {
			let client: mqtt.MqttClient | null = null
			let publishCount = 0
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('publish', (packet) => {
					if (packet.qos !== 0) {
						serverClient.puback({ messageId: packet.messageId })
					}
					switch (publishCount++) {
						case 0:
							assert.strictEqual(
								packet.payload.toString(),
								'payload1',
							)
							break
						case 1:
							assert.strictEqual(
								packet.payload.toString(),
								'payload2',
							)
							break
						case 2:
							assert.strictEqual(
								packet.payload.toString(),
								'payload3',
							)
							break
						case 3:
							assert.strictEqual(
								packet.payload.toString(),
								'payload4',
							)
							client.end(false, done)
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
					queueQoSZero: true,
				})
				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'connack') {
						setImmediate(() => {
							client.publish('test', 'payload3', { qos: 1 })
							client.publish('test', 'payload4', { qos: 0 })
						})
					}
				})
				client.publish('test', 'payload1', { qos: 2 })
				client.publish('test', 'payload2', { qos: 2 })
			})
		})

		it('should not overtake the messages stored in the level-db-store', function _test(t, done) {
			let connections = 0
			teardownHelper.add({ executeOnce: true }, async () => {
				await new Promise<void>((resolve) => {
					fs.rm(storePath, { recursive: true }, () => {
						resolve()
					})
				})
			})

			const storePath = fs.mkdtempSync('test-store_')
			const store = levelStore(storePath)
			let client: mqtt.MqttClient | null = null
			const incomingStore = store.incoming
			const outgoingStore = store.outgoing
			let publishCount = 0
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					if (packet.qos !== 0) {
						serverClient.puback({ messageId: packet.messageId })
					}

					switch (publishCount++) {
						case 0:
							assert.strictEqual(
								packet.payload.toString(),
								'payload1',
							)
							break
						case 1:
							assert.strictEqual(
								packet.payload.toString(),
								'payload2',
							)
							break
						case 2:
							assert.strictEqual(
								packet.payload.toString(),
								'payload3',
							)
							client.end(false, done)
							break
					}
				})
			})

			const clientOptions = {
				port: ports.PORTAND72,
				host: 'localhost',
				clean: false,
				clientId: 'cid1',
				reconnectPeriod: 0,
				incomingStore,
				outgoingStore,
				queueQoSZero: true,
			}

			server2.listen(ports.PORTAND72, () => {
				client = connect(clientOptions)

				client.once('close', () => {
					client.once('connect', () => {
						client.publish('test', 'payload2', { qos: 1 }, () => {
							client.publish('test', 'payload3', { qos: 1 })
						})
					})
					// reconecting
					client.reconnect(clientOptions)
				})

				// publish and close
				client.once('connect', () => {
					client.publish('test', 'payload1', {
						qos: 1,
						cbStorePut() {
							client.end(true)
						},
					})
				})
			})
		})

		/** A Store whose stream answers each read on a later tick, like one backed by a database. */
		const asyncOutgoingStore = (packets: any[]) => {
			const store = new Store({ clean: false })
			packets.forEach((packet) => store.put(packet, () => {}))
			store.createStream = () => {
				let i = 0
				return new Readable({
					objectMode: true,
					read() {
						setImmediate(() => {
							this.push(i < packets.length ? packets[i++] : null)
						})
					},
				}) as any
			}
			return store
		}

		/** Connects with `outgoingStore`, sends `new` and subscribes right after CONNACK, records what the server gets. */
		const sendAfterConnack = (
			outgoingStore: Store,
			expected: string[],
			done: DoneCallback,
		) => {
			const { check, finish, deadline } = guardDone(done)
			const received: string[] = []
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(resumedConnack(2))
				})
				serverClient.on('publish', (packet) => {
					serverClient.puback({ messageId: packet.messageId })
					received.push(`publish ${packet.payload.toString()}`)
				})
				serverClient.on('subscribe', (packet) => {
					serverClient.suback({
						messageId: packet.messageId,
						granted: [0],
					})
					received.push('subscribe')
				})
			})

			server2.listen(ports.PORTAND114, () => {
				const client = connect({
					port: ports.PORTAND114,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					outgoingStore,
				})
				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'connack') {
						setImmediate(() => {
							client.publish('test', 'new', { qos: 1 })
							client.subscribe('test', () => {
								client.end(false, (err) => {
									check(() => {
										assert.deepEqual(received, expected)
									})
									finish(err)
								})
							})
						})
					}
				})
				deadline(5000, `server got only ${received}`)
			})
		}

		it('should not let new packets overtake the replay of an asynchronous outgoing store', function _test(t, done) {
			const old = {
				cmd: 'publish',
				topic: 'test',
				payload: Buffer.from('old'),
				qos: 1,
				retain: false,
				dup: true,
				messageId: 1,
			}
			sendAfterConnack(
				asyncOutgoingStore([old]),
				['publish old', 'publish new', 'subscribe'],
				done,
			)
		})

		it('should release new packets once an empty asynchronous outgoing store ends', function _test(t, done) {
			sendAfterConnack(
				asyncOutgoingStore([]),
				['publish new', 'subscribe'],
				done,
			)
		})

		it('should call cb if an outgoing QoS 0 message is not sent', function _test(t, done) {
			const client = connect({ queueQoSZero: false })
			let called = false

			client.publish('test', 'test', { qos: 0 }, () => {
				called = true
			})

			client.on('connect', () => {
				assert.isTrue(called)
				client.end((err) => done(err))
			})
		})

		it('should delay ending up until all inflight messages are delivered', function _test(t, done) {
			const client = connect()
			let subscribeCalled = false

			client.on('connect', () => {
				client.subscribe('test', () => {
					subscribeCalled = true
				})
				client.publish('test', 'test', () => {
					client.end(false, () => {
						assert.strictEqual(subscribeCalled, true)
						done()
					})
				})
			})
		})

		it('wait QoS 1 publish messages', function _test(t, done) {
			const client = connect()
			let messageReceived = false

			client.on('connect', () => {
				client.subscribe('test')
				client.publish('test', 'test', { qos: 1 }, () => {
					client.end(false, () => {
						assert.strictEqual(messageReceived, true)
						done()
					})
				})
				client.on('message', () => {
					messageReceived = true
				})
			})

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.on('publish', (packet) => {
						serverClient.publish(packet)
					})
				})
			})
		})

		it('does not wait acks when force-closing', function _test(t, done) {
			// non-running broker
			const client = connect({ port: 8993 })
			client.publish('test', 'test', { qos: 1 })
			client.end(true, done)
		})

		it('settles a subscribe made after the connection closed', function _test(t, done) {
			// non-running broker
			const client = connect({
				host: 'localhost',
				port: 8993,
				reconnectPeriod: 0,
			})
			client.once('close', () => {
				client.subscribe('test', (err) => {
					assert.propertyVal(err, 'message', 'Connection closed')
					done()
				})
				client.end()
			})
		})

		it('removes its close listener once the acks arrive', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				const closeListeners = client.listenerCount('close')
				client.publish('test', 'test', { qos: 1 })
				client.end((err) => {
					assert.ifError(err)
					assert.equal(client.listenerCount('close'), closeListeners)
					done()
				})
			})
		})

		const endWithoutAckCases = [
			{
				name: 'when ended before the connack',
				onConnect: (serverClient, end) => end(),
			},
			{
				name: 'once the connection closes',
				onConnect: (serverClient) =>
					serverClient.connack(resumedConnack(1)),
				onPublish: (serverClient, end) => {
					end()
					serverClient.destroy()
				},
			},
			{
				name: 'when ended while offline',
				onConnect: (serverClient) =>
					serverClient.connack(resumedConnack(1)),
				onPublish: (serverClient, end, client) => {
					client.once('offline', end)
					serverClient.destroy()
				},
				reconnectPeriod: 1000,
			},
		]
		for (const {
			name,
			onConnect,
			onPublish,
			reconnectPeriod = 0,
		} of endWithoutAckCases) {
			it(`does not wait for acks ${name}`, function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				const outgoingStore = new Store({ clean: false })
				const publishCallback = sinon.spy()
				let client: mqtt.MqttClient | null = null
				let publishAsyncError: Error | undefined
				let messageIds: number[]
				const end = () => {
					client.endAsync().then(() => {
						check(() => {
							assert.equal(
								publishCallback.callCount,
								1,
								'QoS 1 callback count after shutdown',
							)
							assert.equal(
								client.listenerCount('outgoingEmpty'),
								0,
								'end() left its outgoingEmpty listener behind',
							)
							assert.notOk(
								client['reconnectTimer'],
								'end() left a reconnect timer running',
							)
							assert.propertyVal(
								publishCallback.firstCall.args[0],
								'message',
								'client disconnected before the message was acknowledged',
							)
							assert.propertyVal(
								publishAsyncError,
								'message',
								'client disconnected before the message was acknowledged',
							)
							for (const messageId of messageIds) {
								outgoingStore.get(
									{ messageId },
									(err, packet) => {
										assert.isNull(err)
										assert.equal(
											packet.messageId,
											messageId,
										)
									},
								)
							}
						})
						finish()
					}, finish)
				}

				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () =>
							onConnect(serverClient, end),
						)
						// never acks the publish
						serverClient.once('publish', () =>
							onPublish?.(serverClient, end, client),
						)
					},
				)

				server2.listen(0, () => {
					client = connect({
						host: 'localhost',
						port: (server2.address() as AddressInfo).port,
						reconnectPeriod,
						outgoingStore,
					})
					client.publish('test', 'test', { qos: 1 }, publishCallback)
					const qos1MessageId = client.getLastMessageId()
					client
						.publishAsync('test', 'test', { qos: 2 })
						.catch((err) => {
							publishAsyncError = err
						})
					messageIds = [qos1MessageId, client.getLastMessageId()]
					deadline(3000, 'end() is still waiting for an ack')
				})
			})
		}

		it('replays an unacknowledged PUBREL without calling the publish callback again', function _test(t, done) {
			const { check, deadline, finish } = guardDone(done)
			const outgoingStore = new Store({ clean: false })
			const publishCallback = sinon.spy()
			let client: mqtt.MqttClient
			let connections = 0
			let messageId: number
			let replayed = false

			const server2 = serverBuilder(config.protocol, (serverClient) => {
				const connection = ++connections
				serverClient.once('connect', () => {
					serverClient.connack(resumedConnack(connection))
				})
				serverClient.on('publish', (packet) => {
					check(() => assert.equal(connection, 1))
					messageId = packet.messageId
					serverClient.pubrec({ messageId })
				})
				serverClient.on('pubrel', (packet) => {
					if (connection === 1) {
						client.end((err) => {
							check(() => {
								assert.ifError(err)
								assert.isTrue(publishCallback.calledOnce)
								assert.propertyVal(
									publishCallback.firstCall.args[0],
									'message',
									'client disconnected before the message was acknowledged',
								)
							})
							client.once('connect', () => {
								check(() => {
									assert.isTrue(replayed)
									assert.isTrue(publishCallback.calledOnce)
								})
								finish()
							})
							client.reconnect({ outgoingStore })
						})
						serverClient.destroy()
						return
					}

					check(() => assert.equal(packet.messageId, messageId))
					replayed = true
					serverClient.pubcomp({ messageId: packet.messageId })
				})
			})

			deadline(
				3000,
				'the resumed session did not finish the QoS 2 handshake',
			)
			server2.listen(0, () => {
				client = connect({
					host: 'localhost',
					port: (server2.address() as AddressInfo).port,
					clean: false,
					clientId: 'resume-after-end',
					reconnectPeriod: 0,
					outgoingStore,
				})
				client.once('connect', () => {
					client.publish('test', 'test', { qos: 2 }, publishCallback)
				})
			})
		})

		it('should call cb if store.put fails', function _test(t, done) {
			const store = new Store()
			store.put = (packet, cb) => {
				process.nextTick(cb, new Error('oops there is an error'))
				return store
			}
			const client = connect({
				incomingStore: store,
				outgoingStore: store,
			})
			client.publish('test', 'test', { qos: 2 }, (err) => {
				if (err) {
					client.end(true, done)
				}
			})
		})

		it('calls back once when store.put fails and end() follows', function _test(t, done) {
			const store = new Store()
			store.put = (packet, cb) => {
				process.nextTick(cb, new Error('oops there is an error'))
				return store
			}
			const client = connect({ outgoingStore: store })
			const publishCallback = sinon.spy()
			client.publish('test', 'test', { qos: 1 }, (err) => {
				publishCallback(err)
				client.end(() => {
					assert.isTrue(publishCallback.calledOnce)
					done()
				})
			})
		})
	})

	describe('publishing', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should publish a message (offline)', function _test(t, done) {
			const client = connect()
			const payload = 'test'
			const topic = 'test'
			// don't wait on connect to send publish
			client.publish(topic, payload)

			server.on('client', onClient)

			function onClient(serverClient) {
				serverClient.once('connect', () => {
					server.removeListener('client', onClient)
				})

				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, 0)
					assert.strictEqual(packet.retain, false)
					client.end(true, done)
				})
			}
		})

		it('should publish a message (online)', function _test(t, done) {
			const client = connect()
			const payload = 'test'
			const topic = 'test'
			// block on connect before sending publish
			client.on('connect', () => {
				client.publish(topic, payload)
			})

			server.on('client', onClient)

			function onClient(serverClient) {
				serverClient.once('connect', () => {
					server.removeListener('client', onClient)
				})

				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, 0)
					assert.strictEqual(packet.retain, false)
					client.end(true, done)
				})
			}
		})

		it('should publish a message (retain, offline)', function _test(t, done) {
			const client = connect({ queueQoSZero: true })
			const payload = 'test'
			const topic = 'test'
			let called = false

			client.publish(topic, payload, { retain: true }, () => {
				called = true
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, 0)
					assert.strictEqual(packet.retain, true)
					assert.strictEqual(called, true)
					client.end(true, done)
				})
			})
		})

		it('should emit a packetsend event', function _test(t, done) {
			const client = connect()
			const payload = 'test_payload'
			const topic = 'testTopic'

			client.on('packetsend', (packet) => {
				if (packet.cmd === 'publish') {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, 0)
					assert.strictEqual(packet.retain, false)
					client.end(true, done)
				} else {
					done(new Error('packet.cmd was not publish!'))
				}
			})

			client.publish(topic, payload)
		})

		it('should accept options', function _test(t, done) {
			const client = connect()
			const payload = 'test'
			const topic = 'test'
			const opts: IClientPublishOptions = {
				retain: true,
				qos: 1,
			}
			let received = false

			client.once('connect', () => {
				client.publish(topic, payload, opts, (err) => {
					assert(received)
					client.end(() => {
						done(err)
					})
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, opts.qos, 'incorrect qos')
					assert.strictEqual(
						packet.retain,
						opts.retain,
						'incorrect ret',
					)
					assert.strictEqual(packet.dup, false, 'incorrect dup')
					received = true
				})
			})
		})

		it('should send DUP 0 for a QoS 0 publish even when dup is set', function _test(t, done) {
			const { check, finish } = guardDone(done)
			const client = connect()

			client.once('connect', () => {
				client.publish('test', 'test', { qos: 0, dup: true })
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					check(() => {
						assert.strictEqual(
							packet.dup,
							false,
							'a QoS 0 PUBLISH must have DUP 0',
						)
					})
					client.end(true, () => finish())
				})
			})
		})

		it('should publish with the default options for an empty parameter', function _test(t, done) {
			const client = connect()
			const payload = 'test'
			const topic = 'test'
			const defaultOpts = { qos: 0, retain: false, dup: false }

			client.once('connect', () => {
				client.publish(topic, payload, {})
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(
						packet.qos,
						defaultOpts.qos,
						'incorrect qos',
					)
					assert.strictEqual(
						packet.retain,
						defaultOpts.retain,
						'incorrect ret',
					)
					assert.strictEqual(
						packet.dup,
						defaultOpts.dup,
						'incorrect dup',
					)
					client.end(true, done)
				})
			})
		})

		it('should mark a message as duplicate when "dup" option is set', function _test(t, done) {
			const client = connect()
			const payload = 'duplicated-test'
			const topic = 'test'
			const opts: IClientPublishOptions = {
				retain: true,
				qos: 1,
				dup: true,
			}
			let received = false

			client.once('connect', () => {
				client.publish(topic, payload, opts, (err) => {
					assert(received)
					client.end(() => {
						done(err)
					})
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					assert.strictEqual(packet.topic, topic)
					assert.strictEqual(packet.payload.toString(), payload)
					assert.strictEqual(packet.qos, opts.qos, 'incorrect qos')
					assert.strictEqual(
						packet.retain,
						opts.retain,
						'incorrect ret',
					)
					assert.strictEqual(packet.dup, opts.dup, 'incorrect dup')
					received = true
				})
			})
		})

		it('should keep "dup" on a QoS 2 publish', function _test(t, done) {
			const { check, finish } = guardDone(done)
			const client = connect()

			client.once('connect', () => {
				client.publish('test', 'test', { qos: 2, dup: true }, (err) => {
					client.end(() => finish(err))
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('publish', (packet) => {
					check(() => {
						assert.strictEqual(packet.dup, true, 'incorrect dup')
					})
				})
			})
		})

		it('should return an error (via callback) and send nothing for a topic with a wildcard', function _test(t, done) {
			const { check, finish } = guardDone(done)
			const client = connect()
			const opts: IClientPublishOptions = { qos: 1 }

			client.on('packetsend', (packet) => {
				check(() => {
					assert.notStrictEqual(
						packet.cmd,
						'publish',
						'a PUBLISH with a wildcard in its topic was sent',
					)
				})
			})

			client.once('connect', () => {
				// Without a callback it is dropped as well
				client.publish('a/+/b', 'b', opts)
				client.publish('a/+', 'b', opts, (err1) => {
					client.publish('a/#', 'b', opts, (err2) => {
						check(() => {
							const refused =
								'Publish refused: Topic Name must not contain wildcard characters'
							assert.strictEqual(err1?.message, refused)
							assert.strictEqual(err2?.message, refused)
							assert.isEmpty(client.outgoing)
						})
						client.end((err) => finish(err))
					})
				})
			})
		})

		it('should drop a stored publish with a wildcard topic on replay and send the rest', function _test(t, done) {
			const { check, finish } = guardDone(done)
			// a store written before publish() refused wildcard topics
			const outgoingStore = new Store({ clean: false })
			const stored = ['a/+', 'ok'].map(
				(topic, i) =>
					({
						cmd: 'publish',
						topic,
						payload: 'x',
						qos: 1,
						dup: false,
						retain: false,
						messageId: i + 1,
					}) as IPublishPacket,
			)
			const sent: string[] = []
			let pending = stored.length
			const start = () => {
				const client = connect({
					clean: false,
					clientId: 'wildcard-replay',
					outgoingStore,
				})
				client.on('packetsend', (packet) => {
					if (packet.cmd !== 'publish') return
					sent.push(packet.topic)
					// 'ok' is stored last, so sending it ends the replay
					if (packet.topic !== 'ok') return
					outgoingStore.get(
						{ messageId: 1 } as IPublishPacket,
						(err) => {
							client.end(true, (endErr) => {
								check(() => {
									assert.deepEqual(sent, ['ok'])
									assert.instanceOf(
										err,
										Error,
										'still stored',
									)
								})
								finish(endErr)
							})
						},
					)
				})
			}
			for (const packet of stored) {
				outgoingStore.put(packet, () => {
					if (--pending === 0) start()
				})
			}
		})

		it('should fire a callback (qos 0)', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				// callback args can be typed
				client.publish('a', 'b', (_, packet?: mqtt.Packet) => {
					assert.isUndefined(packet)
					client.end((err) => done(err))
				})
			})
		})

		it('should fire a callback (qos 1)', function _test(t, done) {
			const client = connect()
			const opts: IClientPublishOptions = { qos: 1 }

			client.once('connect', () => {
				client.publish('a', 'b', opts, (_, packet?: mqtt.Packet) => {
					assert.exists(packet)
					client.end((err) => done(err))
				})
			})
		})

		it('should fire a callback (qos 1) on error', function _test(t, done) {
			// 145 = Packet Identifier in use
			const pubackReasonCode = 145
			const pubOpts: IClientPublishOptions = { qos: 1 }
			let client: mqtt.MqttClient | null = null

			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('publish', (packet) => {
					if (packet.qos === 1) {
						if (version === 5) {
							serverClient.puback({
								messageId: packet.messageId,
								reasonCode: pubackReasonCode,
							})
						} else {
							serverClient.puback({ messageId: packet.messageId })
						}
					}
				})
			})

			server2.listen(ports.PORTAND72, () => {
				client = connect({
					port: ports.PORTAND72,
					host: 'localhost',
					clean: true,
					clientId: 'cid1',
					reconnectPeriod: 0,
				})

				client.once('connect', () => {
					client.publish(
						'a',
						'b',
						pubOpts,
						(err, packet?: mqtt.Packet) => {
							assert.exists(packet)
							if (version === 5) {
								if (err instanceof ErrorWithReasonCode) {
									assert.strictEqual(
										err.code,
										pubackReasonCode,
									)
								} else {
									assert.instanceOf(err, ErrorWithReasonCode)
								}
							} else {
								assert.ifError(err)
							}
							done()
						},
					)
				})
			})
		})

		it('should fire a callback (qos 2)', function _test(t, done) {
			const client = connect()
			const opts: IClientPublishOptions = { qos: 2 }

			client.once('connect', () => {
				client.publish('a', 'b', opts, (_, packet?: mqtt.Packet) => {
					assert.exists(packet)
					client.end((err) => done(err))
				})
			})
		})

		it('should fire a callback (qos 2) on error', function _test(t, done) {
			// 145 = Packet Identifier in use
			const pubrecReasonCode = 145
			const pubOpts: IClientPublishOptions = { qos: 2 }
			let client: mqtt.MqttClient | null = null
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('publish', (packet) => {
					if (packet.qos === 2) {
						if (version === 5) {
							serverClient.pubrec({
								messageId: packet.messageId,
								reasonCode: pubrecReasonCode,
							})
						} else {
							serverClient.pubrec({ messageId: packet.messageId })
						}
					}
				})
				serverClient.on('pubrel', (packet) => {
					if (!serverClient.writable) return false
					serverClient.pubcomp(packet)
				})
			})

			server2.listen(ports.PORTAND103, () => {
				client = connect({
					port: ports.PORTAND103,
					host: 'localhost',
					clean: true,
					clientId: 'cid1',
					reconnectPeriod: 0,
				})

				client.once('connect', () => {
					client.publish(
						'a',
						'b',
						pubOpts,
						(err, packet?: mqtt.Packet) => {
							assert.exists(packet)
							if (version === 5) {
								if (err instanceof ErrorWithReasonCode) {
									assert.strictEqual(
										err.code,
										pubrecReasonCode,
									)
								} else {
									assert.instanceOf(err, ErrorWithReasonCode)
								}
							} else {
								assert.ifError(err)
							}
							done()
						},
					)
				})
			})
		})

		it('should support UTF-8 characters in topic', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				client.publish('中国', 'hello', () => {
					client.end((err) => done(err))
				})
			})
		})

		it('should support UTF-8 characters in payload', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				client.publish('hello', '中国', () => {
					client.end((err) => done(err))
				})
			})
		})

		it('should publish 10 QoS 2 and receive them', function _test(t, done) {
			const client = connect()
			let countSent = 0
			let countReceived = 0

			function publishNext() {
				client.publish('test', 'test', { qos: 2 }, (err) => {
					assert.ifError(err)
					countSent++
				})
			}

			client.on('connect', () => {
				client.subscribe('test', (err) => {
					assert.ifError(err)
					publishNext()
				})
			})

			client.on('message', () => {
				countReceived++
				if (countSent >= 10 && countReceived >= 10) {
					client.end(done)
				} else {
					publishNext()
				}
			})

			server.once('client', (serverClient) => {
				serverClient.on('offline', () => {
					client.end()
					done('error went offline... didnt see this happen')
				})

				serverClient.on('subscribe', () => {
					serverClient.on('publish', (packet) => {
						serverClient.publish(packet)
					})
				})
			})
		})

		function testQosHandleMessage(qos, done) {
			teardownHelper.add({ executeOnce: true, order: 1 }, () => {
				if (clock) {
					clock.restore()
				}
			})

			const clock = sinon.useFakeTimers({
				...fakeTimersOptions,
				toFake: ['setTimeout'],
			})

			const client = connect()

			let messageEventCount = 0
			let handleMessageCount = 0

			client.handleMessage = (packet, callback) => {
				setTimeout(() => {
					handleMessageCount++
					// next message event should not emit until handleMessage completes
					assert.strictEqual(handleMessageCount, messageEventCount)
					if (handleMessageCount === 10) {
						setTimeout(() => {
							client.end(true, done)
						}, 10)

						clock.tick(10)
					}
					callback()
				}, 10)

				clock.tick(10)
			}

			client.on('message', (topic, message, packet) => {
				messageEventCount++
			})

			client.on('connect', () => {
				client.subscribe('test')
			})

			server.once('client', (serverClient) => {
				serverClient.on('offline', () => {
					client.end(true, () => {
						done('error went offline... didnt see this happen')
					})
				})

				serverClient.on('subscribe', () => {
					for (let i = 0; i < 10; i++) {
						serverClient.publish({
							messageId: i,
							topic: 'test',
							payload: `test${i}`,
							qos,
						})
					}
				})
			})
		}

		const qosTests = [0, 1, 2]
		qosTests.forEach((qos) => {
			it(`should publish 10 QoS ${qos} and receive them only when \`handleMessage\` finishes`, function _test(t, done) {
				testQosHandleMessage(qos, done)
			})
		})

		it('should not send a `puback` if the execution of `handleMessage` fails for messages with QoS `1`', function _test(t, done) {
			const client = connect()

			client.handleMessage = (packet, callback) => {
				callback(new Error('Error thrown by the application'))
			}

			const sendSpy = sinon.spy()

			client['_sendPacket'] = sendSpy

			handlePublish(
				client,
				{
					cmd: 'publish',
					messageId: Math.floor(65535 * Math.random()),
					topic: 'test',
					payload: 'test',
					qos: 1,
					dup: false,
					retain: false,
				},
				(err) => {
					assert.exists(err)
				},
			)

			assert.strictEqual(sendSpy.callCount, 0)
			client.end((err) => done(err))
		})

		it(
			'should silently ignore errors thrown by `handleMessage` and return when no callback is passed ' +
				'into `handlePublish` method',
			function _test(t, done) {
				const client = connect()

				client.handleMessage = (packet, callback) => {
					callback(new Error('Error thrown by the application'))
				}

				try {
					handlePublish(client, {
						cmd: 'publish',
						messageId: Math.floor(65535 * Math.random()),
						topic: 'test',
						payload: 'test',
						qos: 1,
						dup: false,
						retain: false,
					})
					client.end(true, done)
				} catch (err) {
					client.end(true, () => {
						done(err)
					})
				}
			},
		)

		it('should handle error with async incoming store in QoS 1 `handlePublish` method', function _test(t, done) {
			class AsyncStore extends Store {
				put(packet, cb) {
					process.nextTick(() => {
						cb(null, 'Error')
					})

					return this
				}

				close(cb) {
					cb()
				}
			}

			const store = new AsyncStore()
			const client = connect({ incomingStore: store })

			handlePublish(
				client,
				{
					cmd: 'publish',
					messageId: 1,
					topic: 'test',
					payload: 'test',
					qos: 1,
					dup: false,
					retain: false,
				},
				() => {
					client.end((err) => done(err))
				},
			)
		})

		it('should handle error with async incoming store in QoS 2 `handlePublish` method', function _test(t, done) {
			class AsyncStore extends Store {
				put(packet, cb) {
					process.nextTick(() => {
						cb(null, 'Error')
					})

					return this
				}

				del(packet, cb) {
					process.nextTick(() => {
						cb(new Error('Error'))
					})

					return this
				}

				get(packet, cb) {
					process.nextTick(() => {
						cb(null, { cmd: 'publish' })
					})
					return this
				}

				close(cb) {
					cb()
				}
			}

			const store = new AsyncStore()
			const client = connect({ incomingStore: store })

			handlePublish(
				client,
				{
					cmd: 'publish',
					dup: false,
					retain: false,
					messageId: 1,
					topic: 'test',
					payload: 'test',
					qos: 2,
				},
				() => {
					client.end((err) => done(err))
				},
			)
		})

		it('should handle error with async incoming store in QoS 2 `handlePubrel` method', function _test(t, done) {
			class AsyncStore extends Store {
				put(packet, cb) {
					process.nextTick(() => {
						cb(null, 'Error')
					})

					return this
				}

				del(packet, cb) {
					process.nextTick(() => {
						cb(new Error('Error'))
					})

					return this
				}

				get(packet, cb) {
					process.nextTick(() => {
						cb(null, { cmd: 'publish' })
					})

					return this
				}

				close(cb) {
					cb()
				}
			}

			const store = new AsyncStore()
			const client = connect({ incomingStore: store })

			handlePubrel(
				client,
				{
					cmd: 'pubrel',
					messageId: 1,
					// qos: 2,
				},
				() => {
					client.end(true, (err) => done(err))
				},
			)
		})

		it('should handle success with async incoming store in QoS 2 `handlePubrel` method', function _test(t, done) {
			let delComplete = false
			class AsyncStore extends Store {
				put(packet, cb) {
					process.nextTick(() => {
						cb(null, 'Error')
					})

					return this
				}

				del(packet, cb) {
					process.nextTick(() => {
						delComplete = true
						cb(null)
					})

					return this
				}

				get(packet, cb) {
					process.nextTick(() => {
						cb(null, { cmd: 'publish' })
					})
					return this
				}

				close(cb) {
					cb()
				}
			}

			const store = new AsyncStore()
			const client = connect({ incomingStore: store })

			handlePubrel(
				client,
				{
					cmd: 'pubrel',
					messageId: 1,
					// qos: 2,
				},
				() => {
					assert.isTrue(delComplete)
					client.end(true, done)
				},
			)
		})

		it('should not send a `pubcomp` if the execution of `handleMessage` fails for messages with QoS `2`', function _test(t, done) {
			const store = new Store()
			const client = connect({ incomingStore: store })

			const messageId = Math.floor(65535 * Math.random())
			const topic = 'testTopic'
			const payload = 'testPayload'
			const qos = 2

			client.handleMessage = (packet, callback) => {
				callback(new Error('Error thrown by the application'))
			}

			client.once('connect', () => {
				client.subscribe(topic, { qos: 2 })

				store.put(
					{
						messageId,
						topic,
						payload,
						qos,
						cmd: 'publish',
						dup: false,
						retain: false,
					},
					() => {
						const spy = sinon.spy()
						// cleans up the client
						client['_sendPacket'] = spy
						handlePubrel(
							client,
							{ cmd: 'pubrel', messageId },
							(err) => {
								assert.exists(err)
								assert.strictEqual(spy.callCount, 0)
								client.end(true, done)
							},
						)
					},
				)
			})
		})

		it(
			'should silently ignore errors thrown by `handleMessage` and return when no callback is passed ' +
				'into `handlePubrel` method',
			function _test(t, done) {
				const store = new Store()
				const client = connect({ incomingStore: store })

				const messageId = Math.floor(65535 * Math.random())
				const topic = 'test'
				const payload = 'test'
				const qos = 2

				client.handleMessage = (packet, callback) => {
					callback(new Error('Error thrown by the application'))
				}

				client.once('connect', () => {
					client.subscribe(topic, { qos: 2 })

					store.put(
						{
							messageId,
							topic,
							payload,
							qos,
							cmd: 'publish',
							dup: false,
							retain: false,
						},
						() => {
							try {
								handlePubrel(client, {
									cmd: 'pubrel',
									messageId,
								})
								client.end(true, done)
							} catch (err) {
								client.end(true, () => {
									done(err)
								})
							}
						},
					)
				})
			},
		)

		it('should keep message order', function _test(t, done) {
			let connections = 0
			let publishCount = 0
			let reconnect = false
			let client: mqtt.MqttClient
			const incomingStore = new Store({ clean: false })
			const outgoingStore = new Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				// errors are not interesting for this test
				// but they might happen on some platforms
				serverClient.on('error', () => {})

				serverClient.on('connect', (packet) => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					serverClient.puback({ messageId: packet.messageId })
					if (reconnect) {
						switch (publishCount++) {
							case 0:
								assert.strictEqual(
									packet.payload.toString(),
									'payload1',
								)
								break
							case 1:
								assert.strictEqual(
									packet.payload.toString(),
									'payload2',
								)
								break
							case 2:
								assert.strictEqual(
									packet.payload.toString(),
									'payload3',
								)
								done()
								break
						}
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client.on('connect', () => {
					if (!reconnect) {
						client.publish('topic', 'payload1', { qos: 1 })
						client.publish('topic', 'payload2', { qos: 1 })
						client.end(true)
					} else {
						client.publish('topic', 'payload3', { qos: 1 })
					}
				})
				client.on('close', () => {
					if (!reconnect) {
						client.reconnect({
							// clean: false, TODO: should we handle this?
							incomingStore,
							outgoingStore,
						})
						reconnect = true
					}
				})
			})
		})

		function testCallbackStorePutByQoS(
			qos: number,
			clean: boolean,
			expected: string[],
			done: DoneCallback,
		) {
			const client = connect({
				clean,
				clientId: 'testId',
			})

			const callbacks = []

			function cbStorePut() {
				callbacks.push('storeput')
			}

			client.on('connect', () => {
				client.publish(
					'test',
					'test',
					{ qos: qos as QoS, cbStorePut },
					(err) => {
						if (err) done(err)
						callbacks.push('publish')
						assert.deepEqual(callbacks, expected)
						client.end(true, done)
					},
				)
			})
		}

		const callbackStorePutByQoSParameters = [
			{ args: [0, true], expected: ['publish'] },
			{ args: [0, false], expected: ['publish'] },
			{ args: [1, true], expected: ['storeput', 'publish'] },
			{ args: [1, false], expected: ['storeput', 'publish'] },
			{ args: [2, true], expected: ['storeput', 'publish'] },
			{ args: [2, false], expected: ['storeput', 'publish'] },
		]

		callbackStorePutByQoSParameters.forEach((test) => {
			if (test.args[0] === 0) {
				// QoS 0
				it(`should not call cbStorePut when publishing message with QoS \`${test.args[0]}\` and clean \`${test.args[1]}\``, function _test(t, done) {
					testCallbackStorePutByQoS(
						test.args[0] as number,
						test.args[1] as boolean,
						test.expected,
						done,
					)
				})
			} else {
				// QoS 1 and 2
				it(`should call cbStorePut before publish completes when publishing message with QoS \`${test.args[0]}\` and clean \`${test.args[1]}\``, function _test(t, done) {
					testCallbackStorePutByQoS(
						test.args[0] as number,
						test.args[1] as boolean,
						test.expected,
						done,
					)
				})
			}
		})
	})

	describe('unsubscribing', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should return an error (via callbacks) and send no UNSUBSCRIBE for an empty topic filter', function _test(t, done) {
			// [MQTT-4.7.3-1]: a topic filter is at least one character long
			const { check, finish } = guardDone(done)
			const client = connect()
			let sent = false
			client.on('packetsend', (packet) => {
				if (packet.cmd === 'unsubscribe') sent = true
			})
			client.once('connect', () => {
				client.unsubscribe(['valid', ''], (err) => {
					check(() => {
						assert.instanceOf(err, Error)
						assert.strictEqual(err.message, "Invalid topic ''")
						assert.isFalse(sent, 'an UNSUBSCRIBE was sent')
					})
					client.end(true, (endErr) => finish(endErr))
				})
			})
		})

		it('should send an unsubscribe packet (offline)', function _test(t, done) {
			const client = connect()
			let received = false

			client.unsubscribe('test', (err) => {
				assert.ifError(err)
				assert(received)
				client.end(done)
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					assert.include(packet.unsubscriptions, 'test')
					received = true
				})
			})
		})

		it('should treat null options as no options', function _test(t, done) {
			const client = connect()
			let received = false

			client.unsubscribe('test', null, (err) => {
				assert.ifError(err)
				assert(received)
				client.end(done)
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					assert.include(packet.unsubscriptions, 'test')
					received = true
				})
			})
		})

		it('should send an unsubscribe packet', function _test(t, done) {
			const client = connect()
			const topic = 'topic'
			let received = false

			client.once('connect', () => {
				client.unsubscribe(topic, (err) => {
					assert.ifError(err)
					assert(received)
					client.end(done)
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					assert.include(packet.unsubscriptions, topic)
					received = true
				})
			})
		})

		it('should emit a packetsend event', function _test(t, done) {
			const client = connect()
			const testTopic = 'testTopic'

			client.once('connect', () => {
				client.subscribe(testTopic)
			})

			client.on('packetsend', (packet) => {
				if (packet.cmd === 'subscribe') {
					client.end(true, done)
				}
			})
		})

		it('should emit a packetreceive event', function _test(t, done) {
			const client = connect()
			const testTopic = 'testTopic'

			client.once('connect', () => {
				client.subscribe(testTopic)
			})

			client.on('packetreceive', (packet) => {
				if (packet.cmd === 'suback') {
					client.end(true, done)
				}
			})
		})

		it('should accept an array of unsubs', function _test(t, done) {
			const client = connect()
			const topics = ['topic1', 'topic2']
			let received = false

			client.once('connect', () => {
				client.unsubscribe(topics, (err) => {
					assert.ifError(err)
					assert(received)
					client.end(done)
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					assert.deepStrictEqual(packet.unsubscriptions, topics)
					received = true
				})
			})
		})

		it('should fire a callback on unsuback', function _test(t, done) {
			const client = connect()
			const topic = 'topic'

			client.once('connect', () => {
				// callback args can be typed
				client.unsubscribe(topic, (_, packet?: mqtt.Packet) => {
					assert.isDefined(packet)
					client.end(true, done)
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					serverClient.unsuback(packet)
				})
			})
		})

		// Acks are matched to the pending request by message id alone, so a
		// broker can answer an UNSUBSCRIBE with a SUBACK carrying that id. It
		// used to be reported to the application as a successful unsubscribe
		// even though the broker never sent an UNSUBACK.
		it('should drop a suback answering a pending unsubscribe', function _test(t, done) {
			let unsubscribeMessageId: number
			let ended = false
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 },
					)
				})
				serverClient.on('unsubscribe', (packet) => {
					unsubscribeMessageId = packet.messageId
					serverClient.suback({
						messageId: packet.messageId,
						granted: [0],
					})
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND131, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND131,
				})
				teardownHelper.addClient(client)
				client.once('connect', () => {
					client.unsubscribe('a/b', () => {
						// `end` below flushes it with `Connection closed`,
						// which is the only way it may be called here
						if (!ended) {
							done(
								new Error(
									'a suback must not complete a pending unsubscribe',
								),
							)
						}
					})
					client.once('error', (err) => {
						assert.strictEqual(
							err.message,
							`Protocol error: suback does not answer the unsubscribe pending on message id ${unsubscribeMessageId}`,
						)
						// still pending: the id was not freed for reuse
						assert.exists(client.outgoing[unsubscribeMessageId])
						ended = true
						client.end(true, done)
					})
				})
			})
		})

		it('should unsubscribe from a chinese topic', function _test(t, done) {
			const client = connect()
			const topic = '中国'

			client.once('connect', () => {
				client.unsubscribe(topic, () => {
					client.end((err) => {
						done(err)
					})
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('unsubscribe', (packet) => {
					assert.include(packet.unsubscriptions, topic)
				})
			})
		})
	})

	describe('keepalive', () => {
		let clock: sinon.SinonFakeTimers

		beforeEach(async () => {
			await beforeEachExec()
			clock = sinon.useFakeTimers(fakeTimersOptions)
		})

		afterEach(() => {
			clock.restore()
		})

		after(afterExec)

		it('should send ping at keepalive interval', function _test(t, done) {
			const interval = 3000
			const client = connect({ keepalive: interval / 1000 })

			const spy = sinon.spy(client, 'sendPing')

			client.on('error', (err) => {
				client.end(true, () => {
					done(err)
				})
			})

			let pingReceived = 0

			client.on('packetreceive', (packet) => {
				if (packet.cmd === 'pingresp') {
					process.nextTick(() => {
						pingReceived++
						assert.strictEqual(spy.callCount, pingReceived)

						if (pingReceived === 3) {
							client.end(true, done)
						} else {
							clock.tick(interval)
						}
					})
					clock.tick(1)
				}
			})

			client.once('connect', () => {
				clock.tick(interval)
			})
		})

		it('should not shift ping on publish', function _test(t, done) {
			const intervalMs = 3000

			const client = connect({ keepalive: intervalMs / 1000 })

			const spy = sinon.spy(client, '_reschedulePing' as any)

			let serverClient

			function fakePub() {
				client.publish('foo', 'bar')
				serverClient.publish({
					topic: 'foo',
					payload: 'bar',
				})
				clock.tick(1)
			}

			server.once('client', (_serverClient) => {
				// send fake packet to client
				serverClient = _serverClient

				serverClient.on('publish', () => {
					// needed to trigger the setImmediate inside server publish listener and send suback
					clock.tick(1)
				})
			})

			let received = 0

			client.on('packetreceive', (packet) => {
				if (packet.cmd === 'publish') {
					clock.tick(intervalMs)
					received++
					assert.strictEqual(spy.callCount, 0)
					if (received === 2) {
						client.end(true, done)
					}
				}
			})

			client.once('connect', () => {
				fakePub()
				fakePub()
			})
		})

		const reschedulePing = (reschedulePings: boolean) => {
			it(
				`should ${
					!reschedulePings ? 'not ' : ''
				}reschedule pings if publishing at a higher rate than keepalive and reschedulePings===${reschedulePings}`,
				{
					timeout: 4000,
				},
				function _test(t, done) {
					clock.restore()

					teardownHelper.add(
						{
							executeOnce: true,
							order: 1,
						},
						() => {
							if (localClock) {
								localClock.restore()
							}
						},
					)

					const localClock = sinon.useFakeTimers({
						...fakeTimersOptions,
						toFake: ['setTimeout'],
					})
					const intervalMs = 3000
					const client = connect({
						keepalive: intervalMs / 1000,
						reschedulePings,
					})

					const spyReschedule = sinon.spy(
						client,
						'_reschedulePing' as any,
					)

					let received = 0

					client.on('packetreceive', (packet) => {
						if (packet.cmd === 'puback') {
							process.nextTick(() => {
								localClock.tick(intervalMs)

								++received

								if (received === 2) {
									if (reschedulePings) {
										assert.strictEqual(
											spyReschedule.callCount,
											received,
										)
									} else {
										assert.strictEqual(
											spyReschedule.callCount,
											0,
										)
									}
									client.end((err) => done(err))
								}
							})
						}
					})

					client.once('connect', () => {
						// reset call count (it's called also on connack)
						spyReschedule.resetHistory()
						// use qos1 so the puback is received (to reschedule ping)
						client.publish('foo', 'bar', { qos: 1 })
						client.publish('foo', 'bar', { qos: 1 })
					})
				},
			)
		}

		reschedulePing(true)
		reschedulePing(false)

		const pingresp = (reschedulePings: boolean) => {
			it(`should shift ping on pingresp when reschedulePings===${reschedulePings}`, function _test(t, done) {
				const intervalMs = 3000

				const client = connect({
					keepalive: intervalMs / 1000,
					reschedulePings,
				})

				const spy = sinon.spy(client, '_reschedulePing' as any)

				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'pingresp') {
						process.nextTick(() => {
							assert.strictEqual(spy.callCount, 1)
							client.end(true, done)
						})
					}
				})

				client.on('error', (err) => {
					client.end(true, () => {
						done(err)
					})
				})

				client.once('connect', () => {
					clock.tick(intervalMs)
				})
			})
		}
		pingresp(true)
		pingresp(false)
	})

	describe('pinging', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should setup keepalive manager', function _test(t, done) {
			const client = connect({ keepalive: 3 })
			client.once('connect', () => {
				assert.exists(client.keepaliveManager)
				client.end(true, done)
			})
		})

		it('should not setup keepalive manager if keepalive=0', function _test(t, done) {
			const client = connect({ keepalive: 0 })
			client.on('connect', () => {
				assert.notExists(client.keepaliveManager)
				client.end(true, done)
			})
		})

		it(
			'should reconnect on keepalive timeout',
			{
				timeout: 10000,
			},
			function _test(t, done) {
				const clock = sinon.useFakeTimers(fakeTimersOptions)

				t.after(() => {
					clock.restore()
				})

				const options: IClientOptions = {
					keepalive: 60,
					reconnectPeriod: 5000,
				}

				const client = connect(options)

				client.once('connect', () => {
					client.once('error', (err) => {
						assert.equal(err.message, 'Keepalive timeout')
						client.once('connect', () => {
							client.end(true, done)
							clock.tick(100)
						})
					})

					client.once('close', () => {
						// Wait for the reconnect to happen
						clock.tick(client.options.reconnectPeriod)
					})

					const timeoutTimestamp =
						client.keepaliveManager.keepaliveTimeoutTimestamp

					clock.tick(timeoutTimestamp - Date.now())
				})
			},
		)

		it(
			'should not reconnect if pingresp is successful',
			{ timeout: 1000 },
			function _test(t, done) {
				const clock = sinon.useFakeTimers(fakeTimersOptions)

				t.after(() => {
					clock.restore()
				})

				const client = connect({ keepalive: 10 })
				client.once('close', () => {
					done(new Error('Client closed connection'))
				})

				client.once('connect', () => {
					setImmediate(() => {
						// make keepalive check trigger
						const timeoutTimestamp =
							client.keepaliveManager.keepaliveTimeoutTimestamp

						clock.tick(timeoutTimestamp - Date.now())
					})

					client.on('packetsend', (packet) => {
						if (packet.cmd === 'pingreq') {
							client.removeAllListeners('close')
							client.end(true, done)
							clock.tick(100)
						}
					})

					clock.tick(1)
				})
			},
		)
	})

	describe('subscribing', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should send a subscribe message (offline)', function _test(t, done) {
			const client = connect()

			client.subscribe('test')

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					client.end((err) => done(err))
				})
			})
		})

		it('should send a subscribe message', function _test(t, done) {
			const client = connect()
			const topic = 'test'

			client.once('connect', () => {
				client.subscribe(topic)
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					const result: ISubscriptionRequest = {
						topic,
						qos: 0,
					}
					if (version === 5) {
						result.nl = false
						result.rap = false
						result.rh = 0
					}
					assert.include(packet.subscriptions[0], result)
					client.end((err) => done(err))
				})
			})
		})

		it('should emit a packetsend event', function _test(t, done) {
			const client = connect()
			const testTopic = 'testTopic'

			client.once('connect', () => {
				client.subscribe(testTopic)
			})

			client.on('packetsend', (packet) => {
				if (packet.cmd === 'subscribe') {
					client.end((err) => done(err))
				}
			})
		})

		it('should emit a packetreceive event', function _test(t, done) {
			const client = connect()
			const testTopic = 'testTopic'

			client.once('connect', () => {
				client.subscribe(testTopic)
			})

			client.on('packetreceive', (packet) => {
				if (packet.cmd === 'suback') {
					client.end((err) => done(err))
				}
			})
		})

		it('should accept an array of subscriptions', function _test(t, done) {
			const client = connect()
			const subs = ['test1', 'test2']

			client.once('connect', () => {
				client.subscribe(subs)
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					// i.e. [{topic: 'a', qos: 0}, {topic: 'b', qos: 0}]
					const expected = subs.map((i) => {
						const result: ISubscriptionRequest = {
							topic: i,
							qos: 0,
						}
						if (version === 5) {
							result.nl = false
							result.rap = false
							result.rh = 0
						}
						return result
					})

					assert.deepStrictEqual(packet.subscriptions, expected)
					client.end(done)
				})
			})
		})

		it('should accept a hash of subscriptions', function _test(t, done) {
			const client = connect()
			const topics: ISubscriptionMap = {
				test1: { qos: 0 },
				test2: { qos: 1 },
			}

			client.once('connect', () => {
				client.subscribe(topics)
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					const expected = []

					for (const k in topics) {
						if (Object.prototype.hasOwnProperty.call(topics, k)) {
							const result: ISubscriptionRequest = {
								topic: k,
								qos: topics[k].qos,
							}
							if (version === 5) {
								result.nl = false
								result.rap = false
								result.rh = 0
							}
							expected.push(result)
						}
					}

					assert.deepStrictEqual(packet.subscriptions, expected)
					client.end(done)
				})
			})
		})

		it('should accept an options parameter', function _test(t, done) {
			const client = connect()
			const topic = 'test'
			const opts: IClientSubscribeOptions = { qos: 1 }

			client.once('connect', () => {
				client.subscribe(topic, opts)
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					const expected: ISubscriptionRequest[] = [
						{
							topic,
							qos: 1,
						},
					]

					if (version === 5) {
						expected[0].nl = false
						expected[0].rap = false
						expected[0].rh = 0
					}

					assert.deepStrictEqual(packet.subscriptions, expected)
					client.end((err) => done(err))
				})
			})
		})

		it('should subscribe with the default options for an empty options parameter', function _test(t, done) {
			const client = connect()
			const topic = 'test'
			const defaultOpts = { qos: 0 }

			client.once('connect', () => {
				client.subscribe(topic, {})
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					const result: ISubscriptionRequest = {
						topic,
						qos: defaultOpts.qos as QoS,
					}
					if (version === 5) {
						result.nl = false
						result.rap = false
						result.rh = 0
					}

					assert.include(packet.subscriptions[0], result)
					client.end((err) => done(err))
				})
			})
		})

		it('should fire a callback on suback', function _test(t, done) {
			const client = connect()
			const topic = 'test'

			client.once('connect', () => {
				client.subscribe(topic, { qos: 2 }, (err, granted, suback) => {
					if (err) {
						done(err)
					} else {
						assert.exists(granted, 'granted not given')
						const expectedResult: ISubscriptionRequest = {
							topic: 'test',
							qos: 2,
						}
						if (version === 5) {
							expectedResult.nl = false
							expectedResult.rap = false
							expectedResult.rh = 0
							expectedResult.properties = undefined
						}
						assert.include(granted[0], expectedResult)
						assert.exists(suback, 'suback not given')
						assert.deepStrictEqual(suback.granted, [2])
						client.end((err2) => done(err2))
					}
				})
			})
		})

		// A SUBACK carries exactly one reason code per topic filter sent. Extra
		// codes used to write past the end of the subscription array and throw
		// an uncaught TypeError, crashing the process.
		it('should error on a suback granting more reason codes than subscriptions sent', function _test(t, done) {
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 },
					)
				})
				serverClient.on('subscribe', (packet) => {
					serverClient.suback({
						messageId: packet.messageId,
						granted: [0, 0, 0],
					})
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND120, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND120,
				})
				teardownHelper.addClient(client)
				client.once('connect', () => {
					// A count mismatch is a protocol violation, and 3.1.1
					// makes closing mandatory for the client too
					// [MQTT-4.8.0-1]; MQTT 5 recommends it (4.13.1).
					//
					// The deadline is what makes this a real check: the
					// teardown helper ends the client once the test is over,
					// so `close` arrives either way and only its timing tells
					// the two behaviours apart.
					let subscribeErr: Error
					let settled = false
					const settle = (err?: Error) => {
						if (settled) return
						settled = true
						clearTimeout(deadline)
						done(err)
					}
					const deadline = setTimeout(
						() =>
							settle(
								new Error(
									'the connection was still up 2s after a suback protocol violation',
								),
							),
						2000,
					)
					client.once('close', () => {
						try {
							assert.exists(subscribeErr, 'no error given')
							assert.strictEqual(
								subscribeErr.message,
								'Protocol error: suback granted 3 reason code(s) for 1 subscription(s)',
							)
						} catch (assertErr) {
							return settle(assertErr as Error)
						}
						settle()
					})
					client.subscribe('a/b', (err) => {
						subscribeErr = err
					})
				})
			})
		})

		// Missing codes are just as bad: the unanswered topics used to be
		// reported back as granted at the qos asked for, so the application had
		// no way to tell that it was never subscribed to them.
		it('should error on a suback granting fewer reason codes than subscriptions sent', function _test(t, done) {
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 },
					)
				})
				serverClient.on('subscribe', (packet) => {
					serverClient.suback({
						messageId: packet.messageId,
						granted: [0],
					})
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND129, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND129,
				})
				teardownHelper.addClient(client)
				client.once('connect', () => {
					// without the check this resolved with err === null and
					// reported both topics granted, c/d included
					let subscribeErr: Error
					let settled = false
					const settle = (err?: Error) => {
						if (settled) return
						settled = true
						clearTimeout(deadline)
						done(err)
					}
					const deadline = setTimeout(
						() =>
							settle(
								new Error(
									'the connection was still up 2s after a suback protocol violation',
								),
							),
						2000,
					)
					client.once('close', () => {
						try {
							assert.exists(subscribeErr, 'no error given')
							assert.strictEqual(
								subscribeErr.message,
								'Protocol error: suback granted 1 reason code(s) for 2 subscription(s)',
							)
						} catch (assertErr) {
							return settle(assertErr as Error)
						}
						settle()
					})
					client.subscribe(['a/b', 'c/d'], (err) => {
						subscribeErr = err
					})
				})
			})
		})

		// Acks are matched to the pending request by message id alone, so a
		// broker can answer a SUBSCRIBE with an UNSUBACK carrying that id. An
		// UNSUBACK has no `granted`, and reading it threw a TypeError inside
		// the parser's write path, where no application can catch it.
		it('should drop an unsuback answering a pending subscribe', function _test(t, done) {
			let subscribeMessageId: number
			let ended = false
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 },
					)
				})
				serverClient.on('subscribe', (packet) => {
					subscribeMessageId = packet.messageId
					serverClient.unsuback({
						messageId: packet.messageId,
						// MQTT 5 UNSUBACKs carry a reason code vector, and
						// mqtt-packet refuses to write one without it
						granted: [0],
					})
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND130, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND130,
				})
				teardownHelper.addClient(client)
				client.once('connect', () => {
					client.subscribe('a/b', () => {
						// `end` below flushes it with `Connection closed`,
						// which is the only way it may be called here
						if (!ended) {
							done(
								new Error(
									'an unsuback must not complete a pending subscribe',
								),
							)
						}
					})
					client.once('error', (err) => {
						assert.strictEqual(
							err.message,
							`Protocol error: unsuback does not answer the subscribe pending on message id ${subscribeMessageId}`,
						)
						// still pending: the id was not freed for reuse
						assert.exists(client.outgoing[subscribeMessageId])
						ended = true
						client.end(true, done)
					})
				})
			})
		})

		it('should fire a callback with error if disconnected (options provided)', function _test(t, done) {
			const client = connect()
			const topic = 'test'
			client.once('connect', () => {
				client.end(true, () => {
					client.subscribe(topic, { qos: 2 }, (err, granted) => {
						assert.notExists(granted, 'granted given')
						assert.exists(err, 'no error given')
						done()
					})
				})
			})
		})

		it('should fire a callback with error if disconnected (options not provided)', function _test(t, done) {
			const client = connect()
			const topic = 'test'

			client.once('connect', () => {
				client.end(true, () => {
					client.subscribe(topic, (err, granted) => {
						assert.notExists(granted, 'granted given')
						assert.exists(err, 'no error given')
						done()
					})
				})
			})
		})

		it('should subscribe with a chinese topic', function _test(t, done) {
			const client = connect()
			const topic = '中国'

			client.once('connect', () => {
				client.subscribe(topic)
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', (packet) => {
					const result: ISubscriptionRequest = {
						topic,
						qos: 0,
					}
					if (version === 5) {
						result.nl = false
						result.rap = false
						result.rh = 0
					}
					assert.include(packet.subscriptions[0], result)
					client.end(done)
				})
			})
		})

		it('should send multiple subscribe packets when topic count exceeds batchSize', function _test(t, done) {
			const client = connect({ subscribeBatchSize: 2 })
			const subs = ['test1', 'test2', 'test3']
			client.once('connect', () => {
				client.subscribe(subs)
			})

			const spy = sinon.spy()
			server.once('client', (serverClient) => {
				serverClient.on('subscribe', spy)
			})
			client.on('end', () => {
				assert.strictEqual(spy.callCount, 2)
				for (let i = 0; i < 2; i++) {
					// i.e. [{topic: 'a', qos: 0}, {topic: 'b', qos: 0}]
					const expected = subs
						.slice(i * 2, i * 2 + 2)
						.map((topic) => {
							const result: ISubscriptionRequest = {
								topic,
								qos: 0,
							}
							if (version === 5) {
								result.nl = false
								result.rap = false
								result.rh = 0
							}
							return result
						})

					assert.deepStrictEqual(
						spy.getCall(i).args[0].subscriptions,
						expected,
					)
				}
				done()
			})
			setTimeout(() => {
				client.end()
			}, 300)
		})
	})

	/**
	 * `client.outgoing` is keyed by message id alone, so before the guard in
	 * `handleAck` any ack carrying a pending request's id ran that ack's
	 * branch against it. The two cases the guard was written for sit with the
	 * subscribe and unsubscribe tests above; these are the rest of the matrix,
	 * where the damage is worse because a PUBLISH also owns an `outgoingStore`
	 * entry that only the matching ack's path ever deletes.
	 */
	describe('ack matching', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		const connackFor = () =>
			version === 5 ? { reasonCode: 0 } : { returnCode: 0 }

		/**
		 * Publishes at QoS 1 against a broker that answers with `answerWith`
		 * instead of a PUBACK, and asserts that the ack was dropped: the
		 * publish callback must not run, the id must stay pending, and the
		 * outgoing store entry must still belong to the publish.
		 */
		const expectPublishAckDropped = (
			port: number,
			ackName: string,
			answerWith: (serverClient: any, messageId: number) => void,
			done: DoneCallback,
		) => {
			let publishMessageId: number
			let ended = false
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(connackFor())
				})
				serverClient.on('publish', (packet) => {
					publishMessageId = packet.messageId
					answerWith(serverClient, packet.messageId)
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(port, () => {
				const client = connect({ host: 'localhost', port })
				teardownHelper.addClient(client)
				client.once('connect', () => {
					client.publish('a/b', 'payload', { qos: 1 }, () => {
						// `end` below flushes it with `Connection closed`,
						// which is the only way it may be called here
						if (!ended) {
							done(
								new Error(
									`${ackName} must not complete a pending publish`,
								),
							)
						}
					})
					client.once('error', (err) => {
						assert.strictEqual(
							err.message,
							`Protocol error: ${ackName} does not answer the publish pending on message id ${publishMessageId}`,
						)
						// the id stays pending, so nothing else can allocate it
						// and overwrite the store entry it still owns
						assert.exists(client.outgoing[publishMessageId])
						client.outgoingStore.get(
							{ messageId: publishMessageId },
							(storeErr, stored) => {
								assert.notExists(storeErr)
								assert.strictEqual(stored.cmd, 'publish')
								ended = true
								client.end(true, done)
							},
						)
					})
				})
			})
		}

		it('should drop a suback answering a pending publish', function _test(t, done) {
			expectPublishAckDropped(
				ports.PORTAND132,
				'suback',
				(serverClient, messageId) =>
					serverClient.suback({ messageId, granted: [0] }),
				done,
			)
		})

		it('should drop an unsuback answering a pending publish', function _test(t, done) {
			expectPublishAckDropped(
				ports.PORTAND133,
				'unsuback',
				(serverClient, messageId) =>
					// MQTT 5 UNSUBACKs carry a reason code vector, and
					// mqtt-packet refuses to write one without it
					serverClient.unsuback({ messageId, granted: [0] }),
				done,
			)
		})

		it('should drop a puback answering a pending subscribe', function _test(t, done) {
			let subscribeMessageId: number
			let ended = false
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					serverClient.connack(connackFor())
				})
				serverClient.on('subscribe', (packet) => {
					subscribeMessageId = packet.messageId
					serverClient.puback({ messageId: packet.messageId })
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND134, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND134,
				})
				teardownHelper.addClient(client)
				client.once('connect', () => {
					client.subscribe('a/b', () => {
						// `end` below flushes it with `Connection closed`,
						// which is the only way it may be called here
						if (!ended) {
							done(
								new Error(
									'a puback must not complete a pending subscribe',
								),
							)
						}
					})
					client.once('error', (err) => {
						assert.strictEqual(
							err.message,
							`Protocol error: puback does not answer the subscribe pending on message id ${subscribeMessageId}`,
						)
						assert.exists(client.outgoing[subscribeMessageId])
						ended = true
						client.end(true, done)
					})
				})
			})
		})
	})

	describe('receiving messages', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should fire the message event', function _test(t, done) {
			const client = connect()
			const testPacket = {
				topic: 'test',
				payload: 'message',
				retain: true,
				qos: 1,
				messageId: 5,
			}

			//
			client.subscribe(testPacket.topic)
			client.once(
				'message',
				(topic, message, packet: mqtt.IPublishPacket) => {
					assert.strictEqual(topic, testPacket.topic)
					assert.strictEqual(message.toString(), testPacket.payload)
					assert.strictEqual(packet.cmd, 'publish')
					client.end(true, done)
				},
			)

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
				})
			})
		})

		it('should emit a packetreceive event', function _test(t, done) {
			const client = connect()
			const testPacket = {
				topic: 'test',
				payload: 'message',
				retain: true,
				qos: 1,
				messageId: 5,
			}

			client.subscribe(testPacket.topic)
			client.on('packetreceive', (packet: mqtt.Packet) => {
				if (packet.cmd === 'publish') {
					assert.strictEqual(packet.qos, 1)
					assert.strictEqual(packet.topic, testPacket.topic)
					assert.strictEqual(
						packet.payload.toString(),
						testPacket.payload,
					)
					assert.strictEqual(packet.retain, true)
					client.end(true, done)
				}
			})

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
				})
			})
		})

		it('should support binary data', function _test(t, done) {
			const client = connect({ encoding: 'binary' })
			const testPacket = {
				topic: 'test',
				payload: 'message',
				retain: true,
				qos: 1,
				messageId: 5,
			}

			client.subscribe(testPacket.topic)
			client.once('message', (topic, message, packet) => {
				assert.strictEqual(topic, testPacket.topic)
				assert.instanceOf(message, Buffer)
				assert.strictEqual(message.toString(), testPacket.payload)
				assert.strictEqual(packet.cmd, 'publish')
				client.end(true, done)
			})

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
				})
			})
		})

		it('should emit a message event (qos=2)', function _test(t, done) {
			const client = connect()
			const testPacket = {
				topic: 'test',
				payload: 'message',
				retain: true,
				qos: 2,
				messageId: 5,
			}

			server.testPublish = testPacket

			client.subscribe(testPacket.topic)
			client.once('message', (topic, message, packet) => {
				assert.strictEqual(topic, testPacket.topic)
				assert.strictEqual(message.toString(), testPacket.payload)
				assert.strictEqual(packet.messageId, testPacket.messageId)
				assert.strictEqual(packet.qos, testPacket.qos)
				client.end(true, done)
			})

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
				})
			})
		})

		it('should emit a message event (qos=2) - repeated publish', function _test(t, done) {
			const client = connect()
			const testPacket = {
				topic: 'test',
				payload: 'message',
				retain: true,
				qos: 2,
				messageId: 5,
			}

			server.testPublish = testPacket

			const messageHandler = (topic, message, packet) => {
				assert.strictEqual(topic, testPacket.topic)
				assert.strictEqual(message.toString(), testPacket.payload)
				assert.strictEqual(packet.messageId, testPacket.messageId)
				assert.strictEqual(packet.qos, testPacket.qos)

				assert.strictEqual(spiedMessageHandler.callCount, 1)
				client.end(true, done)
			}

			const spiedMessageHandler = sinon.spy(messageHandler)

			client.subscribe(testPacket.topic)
			client.on('message', spiedMessageHandler)

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
					// twice, should be ignored
					serverClient.publish(testPacket)
				})
			})
		})

		it('should support a chinese topic', function _test(t, done) {
			const client = connect({ encoding: 'binary' })
			const testPacket = {
				topic: '国',
				payload: 'message',
				retain: true,
				qos: 1,
				messageId: 5,
			}

			client.subscribe(testPacket.topic)
			client.once('message', (topic, message, packet) => {
				assert.strictEqual(topic, testPacket.topic)
				assert.instanceOf(message, Buffer)
				assert.strictEqual(message.toString(), testPacket.payload)
				assert.strictEqual(packet.messageId, testPacket.messageId)
				assert.strictEqual(packet.qos, testPacket.qos)
				client.end(true, done)
			})

			server.once('client', (serverClient) => {
				serverClient.on('subscribe', () => {
					serverClient.publish(testPacket)
				})
			})
		})
	})

	describe('qos handling', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should follow qos 0 semantics (trivial)', function _test(t, done) {
			const client = connect()
			const testTopic = 'test'
			const testMessage = 'message'

			client.once('connect', () => {
				client.subscribe(testTopic, { qos: 0 }, () => {
					client.end(true, done)
				})
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: testTopic,
						payload: testMessage,
						qos: 0,
						retain: false,
					})
				})
			})
		})

		it('should follow qos 1 semantics', function _test(t, done) {
			const client = connect()
			const testTopic = 'test'
			const testMessage = 'message'
			const mid = 50

			client.once('connect', () => {
				client.subscribe(testTopic, { qos: 1 })
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: testTopic,
						payload: testMessage,
						messageId: mid,
						qos: 1,
					})
				})

				serverClient.once('puback', (packet) => {
					assert.strictEqual(packet.messageId, mid)
					client.end(done)
				})
			})
		})

		it('should follow qos 2 semantics', function _test(t, done) {
			const client = connect()
			const testTopic = 'test'
			const testMessage = 'message'
			const mid = 253
			let publishReceived = 0
			let pubrecReceived = 0
			let pubrelReceived = 0

			client.once('connect', () => {
				client.subscribe(testTopic, { qos: 2 })
			})

			client.on('packetreceive', (packet) => {
				switch (packet.cmd) {
					case 'connack':
					case 'suback':
						// expected, but not specifically part of QOS 2 semantics
						break
					case 'publish':
						assert.strictEqual(
							pubrecReceived,
							0,
							'server received pubrec before client sent',
						)
						assert.strictEqual(
							pubrelReceived,
							0,
							'server received pubrec before client sent',
						)
						publishReceived += 1
						break
					case 'pubrel':
						assert.strictEqual(
							publishReceived,
							1,
							'only 1 publish must be received before a pubrel',
						)
						assert.strictEqual(
							pubrecReceived,
							1,
							'invalid number of PUBREC messages (not only 1)',
						)
						pubrelReceived += 1
						break
					default:
						fail()
				}
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: testTopic,
						payload: testMessage,
						qos: 2,
						messageId: mid,
					})
				})

				serverClient.on('pubrec', () => {
					assert.strictEqual(
						publishReceived,
						1,
						'invalid number of PUBLISH messages received',
					)
					assert.strictEqual(
						pubrecReceived,
						0,
						'invalid number of PUBREC messages recevied',
					)
					pubrecReceived += 1
				})

				serverClient.once('pubcomp', () => {
					client.removeAllListeners()
					serverClient.removeAllListeners()
					assert.strictEqual(
						publishReceived,
						1,
						'invalid number of PUBLISH messages',
					)
					assert.strictEqual(
						pubrecReceived,
						1,
						'invalid number of PUBREC messages',
					)
					assert.strictEqual(
						pubrelReceived,
						1,
						'invalid nubmer of PUBREL messages',
					)
					client.end(true, done)
				})
			})
		})

		it('should should empty the incoming store after a qos 2 handshake is completed', function _test(t, done) {
			const client = connect()
			const testTopic = 'test'
			const testMessage = 'message'
			const mid = 253

			client.once('connect', () => {
				client.subscribe(testTopic, { qos: 2 })
			})

			client.on('packetreceive', (packet) => {
				if (packet.cmd === 'pubrel') {
					assert.strictEqual(
						client.incomingStore['_inflights'].size,
						1,
					)
				}
			})

			server.once('client', (serverClient) => {
				serverClient.once('subscribe', () => {
					serverClient.publish({
						topic: testTopic,
						payload: testMessage,
						qos: 2,
						messageId: mid,
					})
				})

				serverClient.once('pubcomp', () => {
					assert.strictEqual(
						client.incomingStore['_inflights'].size,
						0,
					)
					client.removeAllListeners()
					client.end(true, done)
				})
			})
		})

		function testMultiplePubrel(shouldSendPubcompFail, done) {
			const client = connect()
			const testTopic = 'test'
			const testMessage = 'message'
			const mid = 253
			let pubcompCount = 0
			let pubrelCount = 0
			let handleMessageCount = 0
			let emitMessageCount = 0
			const origSendPacket = client['_sendPacket']
			let shouldSendFail

			client.handleMessage = (packet, callback) => {
				handleMessageCount++
				callback()
			}

			client.on('message', () => {
				emitMessageCount++
			})

			client['_sendPacket'] = (packet, sendDone) => {
				shouldSendFail =
					packet.cmd === 'pubcomp' && shouldSendPubcompFail
				if (sendDone) {
					sendDone(
						shouldSendFail
							? new Error('testing pubcomp failure')
							: undefined,
					)
				}

				// send the mocked response
				switch (packet.cmd) {
					case 'subscribe': {
						const suback: ISubackPacket = {
							cmd: 'suback',
							messageId: packet.messageId,
							granted: [2],
						}
						handle(client, suback, (err) => {
							assert.isNotOk(err)
						})
						break
					}
					case 'pubrec':
					case 'pubcomp': {
						// for both pubrec and pubcomp, reply with pubrel, simulating the server not receiving the pubcomp
						if (packet.cmd === 'pubcomp') {
							pubcompCount++
							if (pubcompCount === 2) {
								// end the test once the client has gone through two rounds of replying to pubrel messages
								assert.strictEqual(pubrelCount, 2)
								assert.strictEqual(handleMessageCount, 1)
								assert.strictEqual(emitMessageCount, 1)
								client['_sendPacket'] = origSendPacket
								client.end(true, done)
								break
							}
						}

						// simulate the pubrel message, either in response to pubrec or to mock pubcomp failing to be received
						const pubrel: IPubrelPacket = {
							cmd: 'pubrel',
							messageId: mid,
						}
						pubrelCount++
						handle(client, pubrel, (err) => {
							if (shouldSendFail) {
								assert.exists(err)
								assert.instanceOf(err, Error)
							} else {
								assert.notExists(err)
							}
						})
						break
					}
				}
			}

			client.once('connect', () => {
				client.subscribe(testTopic, { qos: 2 })
				const publish: IPublishPacket = {
					cmd: 'publish',
					topic: testTopic,
					payload: testMessage,
					qos: 2,
					messageId: mid,
					dup: false,
					retain: false,
				}
				handle(client, publish, (err) => {
					assert.notExists(err)
				})
			})
		}

		it('handle qos 2 messages exactly once when multiple pubrel received', function _test(t, done) {
			testMultiplePubrel(false, done)
		})

		it('handle qos 2 messages exactly once when multiple pubrel received and sending pubcomp fails on client', function _test(t, done) {
			testMultiplePubrel(true, done)
		})

		// The inbound QoS 2 message ids were only tracked on MQTT 5, so outside
		// v5 nothing told the client which incoming store entries belonged to a
		// session the broker had thrown away. They stayed there, and a PUBREL
		// carrying the same id on a fresh session delivered the old session's
		// message to the application (GHSA-h8jm-hm87-fqw3).
		it(
			'should not deliver a stored qos 2 message to a session the broker did not resume',
			{
				timeout: 15000,
			},
			function _test(t, done) {
				const messageId = 1
				const staleTopic = 'stale-session'
				const messages: string[] = []
				let connections = 0
				let finished = false
				let client: mqtt.MqttClient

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

				// node:test defaults to no timeout and the run script sets none, so a
				// regression that stops the reconnect instead of mis-delivering would
				// hang the whole suite. Fail with something readable instead.
				const deadline = setTimeout(() => {
					finish(
						new Error(
							`the second session never completed (connections: ${connections}, messages: ${messages.length})`,
						),
					)
				}, 5000)

				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						connections += 1
						const connection = connections
						serverClient.on('connect', () => {
							// The client connects with `clean: true`, so the broker
							// keeps no session and says so on both connections.
							serverClient.connack(
								version === 5
									? { reasonCode: 0, sessionPresent: false }
									: { returnCode: 0, sessionPresent: false },
							)
							if (connection === 1) {
								serverClient.publish({
									messageId,
									topic: staleTopic,
									payload: 'Message',
									qos: 2,
								})
							} else {
								// A PUBREL for the previous session's message id. The
								// client must have thrown that message away with the
								// session, so it answers PUBCOMP and emits nothing.
								serverClient.pubrel({ messageId })
							}
						})
						serverClient.on('pubrec', () => {
							// Drop the socket without ever sending PUBREL, so the
							// message stays in the client's incoming store.
							serverClient.destroy()
						})
						serverClient.on('pubcomp', () => {
							try {
								assert.deepStrictEqual(
									messages,
									[],
									"the previous session's message must not be delivered",
								)
							} catch (err) {
								return finish(err as Error)
							}
							finish()
						})
					},
				)
				server2.listen(ports.PORTAND341, () => {
					client = connect({
						host: 'localhost',
						port: ports.PORTAND341,
						clean: true,
						reconnectPeriod: 100,
					})
					client.on('message', (topic) => messages.push(topic))
					// Dropping the socket is how the test gets to connection 2, so
					// the transport errors that follow it are expected noise; the
					// assertion that matters runs on the second PUBCOMP.
					client.on('error', () => {})
				})
			},
		)

		// A clean start discards the previous session locally and
		// unconditionally (MQTT-3.1.2-6), so Session Present on the CONNACK does
		// not get a say. Trusting it let a broker that answers 1 to a clean start
		// keep the previous session's incoming store entries - and their Receive
		// Maximum slots - alive, re-opening the cross-session PUBREL replay
		// (GHSA-h8jm-hm87-fqw3).
		it(
			'should not resume a session on a clean start even if the broker claims it did',
			{
				timeout: 15000,
			},
			function _test(t, done) {
				const messageId = 1
				const staleTopic = 'stale-session'
				const messages: string[] = []
				let connections = 0
				let finished = false
				let client: mqtt.MqttClient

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
							`the second session never completed (connections: ${connections}, messages: ${messages.length})`,
						),
					)
				}, 5000)

				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						connections += 1
						const connection = connections
						serverClient.on('connect', () => {
							// The lie: the client asked for a clean start on both
							// connections, so there is no session to be present.
							serverClient.connack(
								version === 5
									? {
											reasonCode: 0,
											sessionPresent: connection > 1,
										}
									: {
											returnCode: 0,
											sessionPresent: connection > 1,
										},
							)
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
							// Drop the socket without ever sending PUBREL, so the
							// message stays in the client's incoming store.
							serverClient.destroy()
						})
						serverClient.on('pubcomp', () => {
							try {
								assert.deepStrictEqual(
									messages,
									[],
									"the previous session's message must not be delivered",
								)
								assert.strictEqual(
									client['_incomingQoS2Ids'].size,
									0,
									'the slot the dropped message held must be released',
								)
							} catch (err) {
								return finish(err as Error)
							}
							finish()
						})
					},
				)
				server2.listen(ports.PORTAND344, () => {
					client = connect({
						host: 'localhost',
						port: ports.PORTAND344,
						clean: true,
						reconnectPeriod: 100,
					})
					client.on('message', (topic) => messages.push(topic))
					// Dropping the socket is how the test gets to connection 2, so
					// the transport errors that follow it are expected noise.
					client.on('error', () => {})
				})
			},
		)
	})

	describe('auto reconnect', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should reconnect when the reconnect timer fires before the stream closes', function _test(t, done) {
			const { check, finish, deadline } = guardDone(done)
			const client = connect()

			client.once('connect', () => {
				// a stalled socket delays 'close' past `reconnectPeriod`
				client['_cleanUp'](true)
				client['_reconnect']()
				check(() => {
					assert.isFalse(
						client.disconnecting,
						'_reconnect() must not end() a destroyed connection',
					)
				})
				deadline(
					2000,
					'client did not reconnect after a forced clean up',
				)
				client.once('connect', () => {
					client.end(true, (err) => finish(err))
				})
			})
		})

		it('should mark the client disconnecting if #end called', function _test(t, done) {
			const client = connect()

			client.end(true, (err) => {
				assert.isTrue(client.disconnecting)
				done(err)
			})
		})

		it('should reconnect after stream disconnect', function _test(t, done) {
			const clock = sinon.useFakeTimers(fakeTimersOptions)

			t.after(() => {
				clock.restore()
			})

			const client = connect({ reconnectPeriod: 1000 })

			let tryReconnect = true

			client.on('connect', () => {
				if (tryReconnect) {
					client.stream.end()
					client.once('close', () => {
						clock.tick(client.options.reconnectPeriod)
					})
					tryReconnect = false
				} else {
					client.end(true, done)
					clock.tick(100)
				}
			})
		})

		it("should emit 'reconnect' when reconnecting", function _test(t, done) {
			const clock = sinon.useFakeTimers(fakeTimersOptions)

			t.after(() => {
				clock.restore()
			})

			const client = connect({
				reconnectPeriod: 1000,
			})
			let tryReconnect = true
			let reconnectEvent = false

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.stream.end()
					client.once('close', () => {
						clock.tick(client.options.reconnectPeriod)
					})
					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
					client.end(true, done)
					clock.tick(100)
				}
			})
		})

		it("should emit 'offline' after going offline", function _test(t, done) {
			const clock = sinon.useFakeTimers(fakeTimersOptions)

			t.after(() => {
				clock.restore()
			})
			const client = connect({
				reconnectPeriod: 1000,
			})

			let tryReconnect = true
			let offlineEvent = false

			client.on('offline', () => {
				offlineEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.stream.end()
					tryReconnect = false
					client.once('close', () => {
						clock.tick(client.options.reconnectPeriod)
					})
				} else {
					assert.isTrue(offlineEvent)
					client.end(true, done)
					clock.tick(100)
				}
			})
		})

		it('should not reconnect if it was ended by the user', function _test(t, done) {
			const client = connect()

			client.on('connect', () => {
				client.end((err) => done(err))
			})
		})

		it('should setup a reconnect timer on disconnect', function _test(t, done) {
			const client = connect()

			client.once('connect', () => {
				assert.notExists(client['reconnectTimer'])
				client.stream.end()
			})

			client.once('close', () => {
				assert.exists(client['reconnectTimer'])
				client.end(true, done)
			})
		})

		const reconnectPeriodTests = [
			{ period: 200 },
			{ period: 2000 },
			{ period: 4000 },
		]
		reconnectPeriodTests.forEach((test) => {
			it(
				`should allow specification of a reconnect period (${test.period}ms)`,
				{
					timeout: 10000,
				},
				function _test(t, done) {
					const clock = sinon.useFakeTimers(fakeTimersOptions)

					t.after(() => {
						clock.restore()
					})

					let end
					const reconnectSlushTime = 200
					const client = connect({ reconnectPeriod: test.period })
					let reconnect = false
					const start = clock.now

					client.on('connect', () => {
						if (!reconnect) {
							client.stream.end()
							client.once('close', () => {
								// ensure the tick is done after the reconnect timer is setup (on close)
								clock.tick(test.period)
							})
							reconnect = true
						} else {
							end = clock.now
							client.end(() => {
								const reconnectPeriodDuringTest = end - start
								if (
									reconnectPeriodDuringTest >=
										test.period - reconnectSlushTime &&
									reconnectPeriodDuringTest <=
										test.period + reconnectSlushTime
								) {
									// give the connection a 200 ms slush window
									done()
								} else {
									done(
										new Error(
											`Strange reconnect period: ${reconnectPeriodDuringTest}`,
										),
									)
								}
							})
							clock.tick(100)
						}
					})
				},
			)
		})

		it('should always cleanup successfully on reconnection', function _test(t, done) {
			teardownHelper.add({ executeOnce: true, order: 1 }, () => {
				if (clock) {
					clock.restore()
				}
			})

			const clock = sinon.useFakeTimers({
				...fakeTimersOptions,
				toFake: ['setTimeout'],
			})

			const client = connect({
				host: 'this_hostname_should_not_exist',
				connectTimeout: 0,
				reconnectPeriod: 1,
			})

			// bind client.end so that when it is called it is automatically passed in the done callback
			setTimeout(() => {
				setTimeout(() => {
					client.end(done)
				}, 10)

				clock.tick(10)
			}, 10)

			clock.tick(10)
		})

		it('should emit connack timeout error', function _test(t, done) {
			// Use fake timers to simulate the timeout. The setTimeout inside the client connection
			// will inactive by other tests (maybe) causing this test never ends.
			const clock = sinon.useFakeTimers({
				...fakeTimersOptions,
				toFake: ['setTimeout'],
			})

			const connectTimeout = 10

			t.after(() => {
				clock.restore()
			})

			const client = connect({
				connectTimeout,
				reconnectPeriod: 5000,
			})
				.on('connect', () => {
					clock.tick(connectTimeout)
				})
				.on('error', (err) => {
					assert.equal(err.message, 'connack timeout')
					client.end(true, done)
				})
		})

		it(
			'should tear the connection down before emitting a connack timeout',
			{ timeout: 10000 },
			function _test(t, done) {
				const { check, finish, deadline } = guardDone(done)
				let client: mqtt.MqttClient | null = null

				// the raw TCP socket is the one piece of state the client
				// cannot fake: a teardown skipped client side leaves it open
				// here, which is the wedge this test is the control for
				let socketClosed = false
				let onSocketClose: () => void

				// accepts the network connection and then answers the CONNECT
				// with nothing at all: the broker a connack timeout exists for
				const server2 = serverBuilder(
					config.protocol,
					(serverClient) => {
						serverClient.on('connect', () => {
							// standing in for the connack timer, so clear it:
							// nothing else does, and a pending 60s timer would
							// outlive the test
							clearTimeout(client['connackTimer'])

							// Negative control: with no `error` listener `emit`
							// itself throws, which is the state a directly
							// constructed `MqttClient` is in -- only
							// `mqtt.connect()` attaches one. node:test fails a test
							// on any uncaughtException, even with an own handler
							// installed, so the throw has to happen on a stack we
							// catch rather than inside the connack timer.
							client.removeAllListeners('error')
							check(() =>
								assert.throws(
									() => client['_onConnackTimeout'](),
									/connack timeout/,
								),
							)

							if (socketClosed) {
								return finish()
							}
							onSocketClose = () => finish()
							deadline(
								3000,
								'the broker still sees the socket open after a connack timeout: the client emitted before tearing down',
							)
						})
					},
				)

				server2.on('connection', (socket) => {
					socket.on('close', () => {
						socketClosed = true
						onSocketClose?.()
					})
				})

				server2.listen(ports.PORTAND54, () => {
					client = connect({
						host: 'localhost',
						port: ports.PORTAND54,
						// long enough that the real timer cannot race the
						// assertions above: a regression has to fail on them,
						// not by throwing out of a timer callback and taking
						// the whole run down with an uncaughtException
						connectTimeout: 60000,
						reconnectPeriod: 0,
					})
				})
			},
		)

		for (const force of [false, true]) {
			it(
				`should close the connection when ${force ? 'force-ended' : 'ended'} before the connack arrives`,
				{ timeout: 10000 },
				function _test(t, done) {
					const { check, finish, deadline } = guardDone(done)
					const reconnectPeriod = 100
					let client: mqtt.MqttClient | null = null
					let endCallbacks = 0
					let reconnects = 0
					// the broker sees its side of the socket close on its own schedule
					let socketClosed = false
					const maybeFinish = () => {
						if (endCallbacks === 0 || !socketClosed) return
						// long enough for a wrongly armed reconnect timer to fire
						setTimeout(() => {
							check(() => {
								assert.equal(
									endCallbacks,
									1,
									'end callback count',
								)
								assert.equal(
									reconnects,
									0,
									'reconnects after end',
								)
							})
							finish()
						}, reconnectPeriod * 3)
					}

					// never answers the CONNECT
					const server2 = serverBuilder(
						config.protocol,
						(serverClient) => {
							serverClient.on('connect', () => {
								deadline(3000, 'end() left the connection open')
								client.end(force, (err) => {
									check(() => assert.notOk(err))
									endCallbacks++
									maybeFinish()
								})
							})
						},
					)

					server2.on('connection', (socket) => {
						socket.on('close', () => {
							socketClosed = true
							maybeFinish()
						})
					})

					server2.listen(ports.PORTAND54, () => {
						client = connect({
							host: 'localhost',
							port: ports.PORTAND54,
							reconnectPeriod,
						})
						client.on('error', (err) => {
							check(() =>
								assert.fail(`unexpected error: ${err.message}`),
							)
						})
						client.on('reconnect', () => {
							reconnects++
						})
					})
				},
			)
		}

		// The first connection is ended, then a reconnect starts. Its socket's
		// 'close' must land before that, not on the next connection.
		const endThenReconnectCases: {
			name: string
			firstConnect: (
				serverClient: Connection,
				client: mqtt.MqttClient,
			) => void
		}[] = [
			{
				name: 'ended before its connack',
				firstConnect: (serverClient, client) => {
					client.end()
					client.reconnect()
				},
			},
			{
				// the refusal destroys the stream, its 'close' still pending
				name: 'refused and then ended',
				firstConnect: (serverClient, client) => {
					client.once('error', () => {
						client.end(() => client.reconnect())
					})
					const rcNotAuthorized = version === 5 ? 135 : 5
					serverClient.connack(
						version === 5
							? { reasonCode: rcNotAuthorized }
							: { returnCode: rcNotAuthorized },
					)
				},
			},
		]

		for (const { name, firstConnect } of endThenReconnectCases) {
			it(
				`should not let a connection ${name} disturb the next one`,
				{ timeout: 10000 },
				function _test(t, done) {
					const { check, finish, deadline } = guardDone(done)
					let client: mqtt.MqttClient | null = null
					let connections = 0
					let reconnected = false
					const lateEvents: string[] = []

					const server2 = serverBuilder(
						config.protocol,
						(serverClient) => {
							serverClient.on('connect', () => {
								connections++
								if (connections === 1) {
									deadline(
										3000,
										'the second connection never connected',
									)
									firstConnect(serverClient, client)
									return
								}
								serverClient.connack(
									version === 5
										? { reasonCode: 0 }
										: { returnCode: 0 },
								)
							})
						},
					)

					server2.listen(ports.PORTAND54, () => {
						client = connect({
							host: 'localhost',
							port: ports.PORTAND54,
							reconnectPeriod: 1000,
						})
						client.on('reconnect', () => {
							reconnected = true
						})
						client.on('close', () => {
							if (reconnected) lateEvents.push('close')
						})
						client.on('offline', () => {
							if (reconnected) lateEvents.push('offline')
						})
						client.on('connect', () => {
							check(() => {
								assert.equal(connections, 2)
								assert.deepEqual(lateEvents, [])
							})
							client.end((err) => finish(err))
						})
					})
				},
			)
		}

		it('should reconnect on connack error if requested', function _test(t, done) {
			let connackErrors = 0
			const rcNotAuthorized = 135
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', () => {
					const rc = connackErrors === 0 ? rcNotAuthorized : 0
					const connack =
						version === 5 ? { reasonCode: rc } : { returnCode: rc }
					serverClient.connack(connack)
				})
			})
			teardownHelper.addServer(server2)
			server2.listen(ports.PORTAND50, () => {
				const client = connect({
					host: 'localhost',
					port: ports.PORTAND50,
					reconnectPeriod: 10,
					reconnectOnConnackError: true,
				})
				teardownHelper.addClient(client)
				client.on('error', (err) => {
					assert.instanceOf(err, ErrorWithReasonCode)
					assert.equal(
						(err as ErrorWithReasonCode).code,
						rcNotAuthorized,
					)
					assert.equal(connackErrors, 0)
					connackErrors++
				})
				client.on('connect', () => {
					assert.equal(connackErrors, 1)
					done()
				})
			})
		})

		it(
			'should resend in-flight QoS 1 publish messages from the client',
			{
				timeout: 4000,
			},
			function _test(t, done) {
				const client = connect({ reconnectPeriod: 200 })
				let serverPublished = false
				let clientCalledBack = false

				// client is connected the first time
				server.once('client', (serverClient) => {
					// destroy the stream before the publish is acknowledged
					serverClient.once('connect', () => {
						setImmediate(() => {
							serverClient.stream.destroy()
						})
					})

					// after 200ms the client should reconnect
					server.once('client', (serverClientNew) => {
						serverClientNew.on('publish', () => {
							serverPublished = true
						})
					})
				})

				// ensure that on first reconnect the publish is still not acknowledged
				client.once('reconnect', () => {
					// client callback should not be triggered on first connection
					assert.isFalse(clientCalledBack)
				})

				client.publish('hello', 'world', { qos: 1 }, () => {
					clientCalledBack = true
				})

				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'puback') {
						assert.isTrue(serverPublished)
						setImmediate(() => {
							assert.isTrue(clientCalledBack)
							client.end(true, done)
						})
					}
				})
			},
		)

		it('should not resend in-flight publish messages if disconnecting', function _test(t, done) {
			const client = connect({ reconnectPeriod: 200 })
			let serverPublished = false
			let clientCalledBack = false
			server.once('client', (serverClient) => {
				serverClient.once('connect', () => {
					setImmediate(() => {
						serverClient.stream.destroy()
						client.end(true, (err) => {
							assert.isFalse(serverPublished)
							assert.isFalse(clientCalledBack)
							done(err)
						})
					})
				})
				server.once('client', (serverClientNew) => {
					serverClientNew.on('publish', () => {
						serverPublished = true
					})
				})
			})
			client.publish('hello', 'world', { qos: 1 }, () => {
				clientCalledBack = true
			})
		})

		it(
			'should resend in-flight QoS 2 publish messages from the client',
			{
				timeout: 4000,
			},
			function _test(t, done) {
				const client = connect({ reconnectPeriod: 200 })
				let serverPublished = false
				let clientCalledBack = false

				server.once('client', (serverClient) => {
					// ignore errors
					serverClient.on('error', () => {})
					serverClient.on('publish', () => {
						setImmediate(() => {
							serverClient.stream.destroy()
						})
					})

					server.once('client', (serverClientNew) => {
						serverClientNew.on('pubrel', () => {
							serverPublished = true
						})
					})
				})

				client.publish('hello', 'world', { qos: 2 }, () => {
					clientCalledBack = true
				})

				client.on('packetreceive', (packet) => {
					if (packet.cmd === 'pubcomp') {
						assert.isTrue(serverPublished)
						setImmediate(() => {
							assert.isTrue(clientCalledBack)
							client.end(true, done)
						})
					}
				})
			},
		)

		it('should not resend in-flight QoS 1 removed publish messages from the client', function _test(t, done) {
			const client = connect({ reconnectPeriod: 100 })
			let clientCalledBack = false

			server.once('client', (serverClient) => {
				serverClient.on('connect', () => {
					setImmediate(() => {
						serverClient.stream.destroy()
					})
				})

				server.once('client', (serverClientNew) => {
					serverClientNew.on('publish', () => {
						done(Error('should not have received publish'))
					})
				})
			})

			client.publish('hello', 'world', { qos: 1 }, (err) => {
				clientCalledBack = true
				assert.exists(err, 'error should exist')
				assert.strictEqual(
					err.message,
					'Message removed',
					'error message is incorrect',
				)
			})
			assert.strictEqual(Object.keys(client.outgoing).length, 1)
			assert.strictEqual(client['outgoingStore']['_inflights'].size, 1)
			client.removeOutgoingMessage(client.getLastMessageId())
			assert.strictEqual(Object.keys(client.outgoing).length, 0)
			assert.strictEqual(client['outgoingStore']['_inflights'].size, 0)
			assert.isTrue(clientCalledBack)
			client.end(true, (err) => {
				done(err)
			})
		})

		it('should not resend in-flight QoS 2 removed publish messages from the client', function _test(t, done) {
			const client = connect({ reconnectPeriod: 200 })
			let clientCalledBack = false

			server.once('client', (serverClient) => {
				serverClient.on('connect', () => {
					setImmediate(() => {
						serverClient.stream.destroy()
					})
				})

				server.once('client', (serverClientNew) => {
					serverClientNew.on('publish', () => {
						done(Error('should not have received publish'))
					})
				})
			})

			client.publish('hello', 'world', { qos: 2 }, (err) => {
				clientCalledBack = true
				assert.strictEqual(err.message, 'Message removed')
			})
			assert.strictEqual(Object.keys(client.outgoing).length, 1)
			assert.strictEqual(client['outgoingStore']['_inflights'].size, 1)
			client.removeOutgoingMessage(client.getLastMessageId())
			assert.strictEqual(Object.keys(client.outgoing).length, 0)
			assert.strictEqual(client['outgoingStore']['_inflights'].size, 0)
			assert.isTrue(clientCalledBack)
			client.end(true, done)
		})

		it('should resubscribe when reconnecting', function _test(t, done) {
			const client = connect({ reconnectPeriod: 100 })
			let tryReconnect = true
			let reconnectEvent = false

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.subscribe('hello', () => {
						client.stream.end()

						server.once('client', (serverClient) => {
							serverClient.on('subscribe', () => {
								client.end(done)
							})
						})
					})

					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
				}
			})
		})

		// MQTT 5 resubscribes with one SUBSCRIBE per topic, so collect `count` topics
		const nextSubscribedTopics = (count: number) =>
			new Promise<string[]>((resolve) => {
				server.once('client', (serverClient) => {
					const topics: string[] = []
					serverClient.on('subscribe', (packet) => {
						topics.push(
							...packet.subscriptions.map((sub) => sub.topic),
						)
						if (topics.length >= count) resolve(topics)
					})
				})
			})

		// `__proto__` used to change the prototype of the resubscribe map and
		// `resubscribe` collided with the internal force-resubscribe flag
		for (const reservedTopic of ['__proto__', 'resubscribe']) {
			for (const resetSubscriptions of [false, true]) {
				it(
					`should resubscribe to \`${reservedTopic}\` ${resetSubscriptions ? 'after resetting subscriptions' : 'when reconnecting'}`,
					{ timeout: 5000 },
					async function _test() {
						const client = connect({ reconnectPeriod: 100 })
						const topics = [reservedTopic, 'hello']
						try {
							await once(client, 'connect')
							await client.subscribeAsync(topics)
							if (resetSubscriptions) {
								client.options.resubscribe = false
								const reconnected = once(client, 'connect')
								client.stream.end()
								await reconnected
								client.options.resubscribe = true
								await client.subscribeAsync(topics)
							}
							const nextSubscribe = nextSubscribedTopics(
								topics.length,
							)
							client.stream.end()
							assert.deepEqual(await nextSubscribe, topics)
						} finally {
							await client.endAsync()
						}
					},
				)
			}

			it(
				`should not resubscribe to \`${reservedTopic}\` after unsubscribing it`,
				{ timeout: 5000 },
				async function _test() {
					const client = connect({ reconnectPeriod: 100 })
					try {
						await once(client, 'connect')
						await client.subscribeAsync([reservedTopic, 'hello'])
						await client.unsubscribeAsync(reservedTopic)
						const nextSubscribe = nextSubscribedTopics(1)
						client.stream.end()
						assert.deepEqual(await nextSubscribe, ['hello'])
					} finally {
						await client.endAsync()
					}
				},
			)
		}

		it('should reject a subscription map entry without a valid qos', function _test(t, done) {
			const client = connect()
			client.on('connect', () => {
				client.subscribe({ 'a/b': {} } as any, (err) => {
					assert.instanceOf(err, Error)
					assert.equal(err.message, 'Invalid qos for topic a/b')
					// the connection must survive a malformed map
					assert.isTrue(client.connected)
					client.end(true, done)
				})
			})
		})

		it('should resubscribe when clean=false and sessionPresent=false', function _test(t, done) {
			const client = connect({
				clientId: 'test',
				reconnectPeriod: 100,
				clean: false,
				protocolVersion: 4,
			})
			let tryReconnect = true
			let reconnectEvent = false

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.subscribe('hello', () => {
						client.stream.end()

						server.once('client', (serverClient) => {
							serverClient.on('subscribe', () => {
								client.end(done)
							})
						})
					})

					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
				}
			})
		})

		it('should not resubscribe when reconnecting if resubscribe is disabled', function _test(t, done) {
			const client = connect({ reconnectPeriod: 100, resubscribe: false })
			let tryReconnect = true
			let reconnectEvent = false

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.subscribe('hello', () => {
						client.stream.end()

						server.once('client', (serverClient) => {
							serverClient.on('subscribe', () => {
								fail()
							})
						})
					})

					tryReconnect = false
				} else {
					assert.isTrue(reconnectEvent)
					assert.strictEqual(
						Object.keys(client['_resubscribeTopics']).length,
						0,
					)
					client.end(true, done)
				}
			})
		})

		it('should not resubscribe when reconnecting if suback is error', function _test(t, done) {
			let tryReconnect = true
			let reconnectEvent = false
			let client: mqtt.MqttClient | null = null
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('subscribe', (packet) => {
					serverClient.suback({
						messageId: packet.messageId,
						granted: packet.subscriptions.map((e) => e.qos | 0x80),
					})
					serverClient.pubrel({
						messageId: Math.floor(Math.random() * 9000) + 1000,
					})
				})
			})

			server2.listen(ports.PORTAND49, () => {
				client = connect({
					port: ports.PORTAND49,
					host: 'localhost',
					reconnectPeriod: 100,
				})

				client.on('reconnect', () => {
					reconnectEvent = true
				})

				client.on('connect', () => {
					if (tryReconnect) {
						client.subscribe('hello', () => {
							client.stream.end()

							server.once('client', (serverClient) => {
								serverClient.on('subscribe', () => {
									fail()
								})
							})
						})
						tryReconnect = false
					} else {
						assert.isTrue(reconnectEvent)
						assert.strictEqual(
							Object.keys(client['_resubscribeTopics']).length,
							0,
						)
						done()
					}
				})
			})
		})

		// SUBACK codes follow the order of the topic filters [MQTT-3.9.3-1]
		it('should resubscribe only the granted topics of a partly refused suback', function _test(t, done) {
			let connections = 0
			let client: mqtt.MqttClient | null = null
			const resubscribed: string[] = []
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				connections += 1
				const connection = connections
				serverClient.on('connect', () => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('subscribe', (packet) => {
					const topics = packet.subscriptions.map((s) => s.topic)
					serverClient.suback({
						messageId: packet.messageId,
						granted: topics.map((topic) =>
							topic === 'b' ? 0x80 : 0,
						),
					})
					if (connection === 2) {
						// 3.1.1 resubscribes in one SUBSCRIBE, MQTT 5 in one per topic
						resubscribed.push(...topics)
						if (resubscribed.length >= 2) {
							assert.deepStrictEqual(resubscribed, ['a', 'c'])
							client.end(true, done)
						}
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					reconnectPeriod: 100,
				})

				client.once('connect', () => {
					client.subscribe(['a', 'b', 'c'], (err) => {
						assert.strictEqual(
							err?.message,
							'Subscribe error: Unspecified error',
						)
						assert.deepStrictEqual(
							Object.keys(client['_resubscribeTopics']),
							['a', 'c'],
						)
						// drop the connection to force a reconnect and resubscribe
						client.stream.end()
					})
				})
			})
		})

		it('should preserved incomingStore after disconnecting if clean is false', function _test(t, done) {
			let reconnect = false
			let client: mqtt.MqttClient | null = null
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
					if (reconnect) {
						serverClient.pubrel({ messageId: 1 })
					}
				})
				serverClient.on('subscribe', (packet) => {
					serverClient.suback({
						messageId: packet.messageId,
						granted: packet.subscriptions.map((e) => e.qos),
					})
					serverClient.publish({
						topic: 'topic',
						payload: 'payload',
						qos: 2,
						messageId: 1,
						retain: false,
					})
				})
				serverClient.on('pubrec', (packet) => {
					client.end(false, () => {
						client.reconnect({
							incomingStore,
							outgoingStore,
						})
					})
				})
				serverClient.on('pubcomp', (packet) => {
					done()
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client.on('connect', () => {
					if (!reconnect) {
						client.subscribe('test', { qos: 2 }, () => {})
						reconnect = true
					}
				})
				client.on('message', (topic, message) => {
					assert.strictEqual(topic, 'topic')
					assert.strictEqual(message.toString(), 'payload')
				})
			})
		})

		it('should clear outgoing if close from server', function _test(t, done) {
			let reconnect = false
			let client: mqtt.MqttClient | null = null
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					const connack =
						version === 5 ? { reasonCode: 0 } : { returnCode: 0 }
					serverClient.connack(connack)
				})
				serverClient.on('subscribe', (packet) => {
					if (reconnect) {
						serverClient.suback({
							messageId: packet.messageId,
							granted: packet.subscriptions.map((e) => e.qos),
						})
					} else {
						serverClient.destroy()
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: true,
					clientId: 'cid1',
					keepalive: 1,
					reconnectPeriod: 0,
				})

				client.on('connect', () => {
					client.subscribe('test', { qos: 2 }, (e) => {
						if (!e) {
							client.end()
						}
					})
				})

				client.on('close', () => {
					if (reconnect) {
						done()
					} else {
						assert.strictEqual(
							Object.keys(client.outgoing).length,
							0,
						)
						reconnect = true
						client.reconnect()
					}
				})
			})
		})

		it('should resend in-flight QoS 1 publish messages from the client if clean is false', function _test(t, done) {
			let connections = 0
			let reconnect = false
			let client: mqtt.MqttClient | null = null
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					if (reconnect) {
						done()
					} else {
						client.end(true, () => {
							client.reconnect({
								incomingStore,
								outgoingStore,
							})
							reconnect = true
						})
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client.on('connect', () => {
					if (!reconnect) {
						client.publish('topic', 'payload', { qos: 1 })
					}
				})
				client.on('error', () => {})
			})
		})

		// MQTT-3.3.1-1: a PUBLISH sent again has DUP 1 and the same Packet
		// Identifier. `sessionPresent` is what the broker answers on the
		// reconnect.
		const resendsWithDup = (done: DoneCallback, keepsSession: boolean) => {
			const { check, finish, deadline } = guardDone(done)
			let connections = 0
			let firstId: number | undefined
			let client: mqtt.MqttClient
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				const connection = ++connections
				serverClient.on('connect', () => {
					serverClient.connack(
						resumedConnack(connection, keepsSession),
					)
				})
				serverClient.on('publish', (packet) => {
					if (connection === 1) {
						check(() => assert.strictEqual(packet.dup, false))
						firstId = packet.messageId
						// Drop the connection before the PUBACK.
						client.end(true, () => {
							client.reconnect({ incomingStore, outgoingStore })
						})
						return
					}
					check(() => {
						assert.strictEqual(packet.messageId, firstId)
						assert.strictEqual(
							packet.dup,
							true,
							'a PUBLISH sent again must have DUP 1',
						)
					})
					serverClient.puback({ messageId: packet.messageId })
				})
			})
			deadline(
				5000,
				'the publish was not acknowledged after the reconnect',
			)

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})
				client.on('error', () => {})
				client.once('connect', () => {
					client.publish('topic', 'payload', { qos: 1 }, (err) => {
						check(() => assert.ifError(err))
						finish()
					})
				})
			})
		}

		it('should resend an unacknowledged QoS 1 publish with DUP 1 and the same id', function _test(t, done) {
			resendsWithDup(done, true)
		})

		it(
			'should resend an unacknowledged QoS 1 publish with DUP 1 on MQTT 3.1.1 even if Session Present is 0',
			{ skip: version === 5 },
			function _test(t, done) {
				resendsWithDup(done, false)
			},
		)

		it('should resend in-flight QoS 2 publish messages from the client if clean is false', function _test(t, done) {
			let connections = 0
			let reconnect = false
			let client: mqtt.MqttClient | null = null
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					if (reconnect) {
						done(
							packet.dup
								? undefined
								: new Error(
										'a PUBLISH sent again must have DUP 1',
									),
						)
					} else {
						client.end(true, () => {
							client.reconnect({
								incomingStore,
								outgoingStore,
							})
							reconnect = true
						})
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client.on('connect', () => {
					if (!reconnect) {
						client.publish('topic', 'payload', { qos: 2 })
					}
				})
				client.on('error', () => {})
			})
		})

		it('should resend in-flight QoS 2 pubrel messages from the client if clean is false', function _test(t, done) {
			let connections = 0
			let reconnect = false
			let client: mqtt.MqttClient | null = null
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				serverClient.on('connect', (packet) => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					if (!reconnect) {
						serverClient.pubrec({ messageId: packet.messageId })
					}
				})
				serverClient.on('pubrel', (packet) => {
					if (reconnect) {
						serverClient.pubcomp({ messageId: packet.messageId })
					} else {
						client.end(true, () => {
							client.reconnect({
								incomingStore,
								outgoingStore,
							})
							reconnect = true
						})
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client.on('connect', () => {
					if (!reconnect) {
						client.publish(
							'topic',
							'payload',
							{ qos: 2 },
							(err) => {
								assert(reconnect)
								assert.ifError(err)
								done()
							},
						)
					}
				})
				client.on('error', () => {})
			})
		})

		it('should resend in-flight publish messages by published order', function _test(t, done) {
			let connections = 0
			let publishCount = 0
			let reconnect = false
			let disconnectOnce = true
			let client: mqtt.MqttClient | null = null
			const incomingStore = new mqtt.Store({ clean: false })
			const outgoingStore = new mqtt.Store({ clean: false })
			const server2 = serverBuilder(config.protocol, (serverClient) => {
				// errors are not interesting for this test
				// but they might happen on some platforms
				serverClient.on('error', () => {})

				serverClient.on('connect', (packet) => {
					serverClient.connack(resumedConnack(++connections))
				})
				serverClient.on('publish', (packet) => {
					serverClient.puback({ messageId: packet.messageId })
					if (reconnect) {
						switch (publishCount++) {
							case 0:
								assert.strictEqual(
									packet.payload.toString(),
									'payload1',
								)
								break
							case 1:
								assert.strictEqual(
									packet.payload.toString(),
									'payload2',
								)
								break
							case 2:
								assert.strictEqual(
									packet.payload.toString(),
									'payload3',
								)
								done()
								break
						}
					} else if (disconnectOnce) {
						client.end(true, () => {
							reconnect = true
							client.reconnect({
								incomingStore,
								outgoingStore,
							})
						})
						disconnectOnce = false
					}
				})
			})

			server2.listen(ports.PORTAND50, () => {
				client = connect({
					port: ports.PORTAND50,
					host: 'localhost',
					clean: false,
					clientId: 'cid1',
					reconnectPeriod: 0,
					incomingStore,
					outgoingStore,
				})

				client['nextId'] = 65535

				client.on('connect', () => {
					if (!reconnect) {
						client.publish('topic', 'payload1', { qos: 1 })
						client.publish('topic', 'payload2', { qos: 1 })
						client.publish('topic', 'payload3', { qos: 1 })
					}
				})
				client.on('error', () => {})
			})
		})

		it('should be able to pub/sub if reconnect() is called at close handler', function _test(t, done) {
			const client = connect({ reconnectPeriod: 0 })
			let tryReconnect = true
			let reconnectEvent = false

			client.on('close', () => {
				if (tryReconnect) {
					tryReconnect = false
					client.reconnect()
				} else {
					assert.isTrue(reconnectEvent)
					done()
				}
			})

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.end()
				} else {
					client.subscribe('hello', () => {
						client.end()
					})
				}
			})
		})

		it('should be able to pub/sub if reconnect() is called at out of close handler', function _test(t, done) {
			teardownHelper.add({ executeOnce: true, order: 1 }, () => {
				if (clock) {
					clock.restore()
				}
			})

			const clock = sinon.useFakeTimers({
				...fakeTimersOptions,
				toFake: ['setTimeout'],
			})

			const client = connect({ reconnectPeriod: 0 })
			let tryReconnect = true
			let reconnectEvent = false

			client.on('close', () => {
				if (tryReconnect) {
					tryReconnect = false
					setTimeout(() => {
						client.reconnect()
					}, 100)

					clock.tick(100)
				} else {
					assert.isTrue(reconnectEvent)
					done()
				}
			})

			client.on('reconnect', () => {
				reconnectEvent = true
			})

			client.on('connect', () => {
				if (tryReconnect) {
					client.end()
				} else {
					client.subscribe('hello', () => {
						client.end()
					})
				}
			})
		})

		describe('with alternate server client', () => {
			let cachedClientListeners
			const connack =
				version === 5 ? { reasonCode: 0 } : { returnCode: 0 }

			beforeEach(async () => {
				await beforeEachExec()
				cachedClientListeners = server.listeners('client')
				server.removeAllListeners('client')
			})

			afterEach(() => {
				server.removeAllListeners('client')
				cachedClientListeners.forEach((listener) => {
					server.on('client', listener)
				})
			})

			after(afterExec)

			it('should resubscribe even if disconnect is before suback', function _test(t, done) {
				const client = connect({ reconnectPeriod: 100, ...config })
				let subscribeCount = 0
				let connectCount = 0

				server.on('client', (serverClient) => {
					serverClient.on('connect', () => {
						connectCount++
						serverClient.connack(connack)
					})

					serverClient.on('subscribe', () => {
						subscribeCount++

						// disconnect before sending the suback on the first subscribe
						if (subscribeCount === 1) {
							client.stream.end()
						}

						// after the second connection, confirm that the only two
						// subscribes have taken place, then cleanup and exit
						if (connectCount >= 2) {
							assert.strictEqual(subscribeCount, 2)
							client.end(true, done)
						}
					})
				})

				client.subscribe('hello')
			})

			it('should resubscribe exactly once', function _test(t, done) {
				const client = connect({ reconnectPeriod: 100, ...config })
				let subscribeCount = 0

				server.on('client', (serverClient) => {
					serverClient.on('connect', () => {
						serverClient.connack(connack)
					})

					serverClient.on('subscribe', () => {
						subscribeCount++

						// disconnect before sending the suback on the first subscribe
						if (subscribeCount === 1) {
							client.stream.end()
						}

						// after the second connection, only two subs
						// subscribes have taken place, then cleanup and exit
						if (subscribeCount === 2) {
							client.end(true, done)
						}
					})
				})

				client.subscribe('hello')
			})
		})
	})

	describe('message id to subscription topic mapping', () => {
		beforeEach(beforeEachExec)
		after(afterExec)

		it('should not create a mapping if resubscribe is disabled', function _test(t, done) {
			const client = connect({ resubscribe: false })
			client.subscribe('test1')
			client.subscribe('test2')
			assert.strictEqual(Object.keys(client.messageIdToTopic).length, 0)
			client.end(true, done)
		})

		it('should create a mapping for each subscribe call', function _test(t, done) {
			const client = connect()
			client.subscribe('test1')
			assert.strictEqual(Object.keys(client.messageIdToTopic).length, 1)
			client.subscribe('test2')
			assert.strictEqual(Object.keys(client.messageIdToTopic).length, 2)

			client.subscribe(['test3', 'test4'])
			assert.strictEqual(Object.keys(client.messageIdToTopic).length, 3)
			client.subscribe(['test5', 'test6'])
			assert.strictEqual(Object.keys(client.messageIdToTopic).length, 4)

			client.end(true, done)
		})

		it('should remove the mapping after suback', function _test(t, done) {
			const client = connect()
			client.once('connect', () => {
				client.subscribe('test1', { qos: 2 }, () => {
					assert.strictEqual(
						Object.keys(client.messageIdToTopic).length,
						0,
					)

					client.subscribe(['test2', 'test3'], { qos: 2 }, () => {
						assert.strictEqual(
							Object.keys(client.messageIdToTopic).length,
							0,
						)
						client.end(done)
					})
				})
			})
		})
	})
}
