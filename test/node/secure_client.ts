import path from 'path'
import fs from 'fs'
import dns from 'dns'
import net from 'net'
import os from 'os'
import { pipeline } from 'stream'
import { assert } from 'chai'
import { describe, it, after, afterEach } from 'node:test'
import mqtt, { type IClientOptions } from '../../src'
import abstractClientTests from './abstract_client'
import { MqttSecureServer, type MqttServerListener } from './server'
import 'should'
import getPorts from './helpers/port_list'
import MockServer5 from './helpers/socks5_server'

const ports = getPorts(5)

const port = ports.PORT
const sniPort = ports.PORTAND40
const closingPort = ports.PORTAND41
const ipSanPort = ports.PORTAND42
const KEY = path.join(__dirname, 'helpers', 'tls-key.pem')
const CERT = path.join(__dirname, 'helpers', 'tls-cert.pem')
const WRONG_CERT = path.join(__dirname, 'helpers', 'wrong-cert.pem')
// Certificate valid only for `mqtt.example.test` (not localhost / 127.0.0.1).
const SNI_KEY = path.join(__dirname, 'helpers', 'sni-key.pem')
const SNI_CERT = path.join(__dirname, 'helpers', 'sni-cert.pem')
const SNI_HOSTNAME = 'mqtt.example.test'
// Certificate valid only for the IP 127.0.0.1 (SAN `IP:127.0.0.1`).
const IP_SAN_KEY = path.join(__dirname, 'helpers', 'ip-key.pem')
const IP_SAN_CERT = path.join(__dirname, 'helpers', 'ip-cert.pem')

const serverListener: MqttServerListener = (client) => {
	// this is the Server's MQTT Client
	client.on('connect', (packet) => {
		if (packet.clientId === 'invalid') {
			client.connack({ returnCode: 2 })
		} else {
			server.emit('connect', client)
			client.connack({ returnCode: 0 })
		}
	})

	client.on('publish', (packet) => {
		setImmediate(() => {
			/* jshint -W027 */
			/* eslint default-case:0 */
			switch (packet.qos) {
				case 0:
					break
				case 1:
					client.puback(packet)
					break
				case 2:
					client.pubrec(packet)
					break
			}
			/* jshint +W027 */
		})
	})

	client.on('pubrel', (packet) => {
		client.pubcomp(packet)
	})

	client.on('pubrec', (packet) => {
		client.pubrel(packet)
	})

	client.on('pubcomp', () => {
		// Nothing to be done
	})

	client.on('subscribe', (packet) => {
		client.suback({
			messageId: packet.messageId,
			granted: packet.subscriptions.map((e) => e.qos),
		})
	})

	client.on('unsubscribe', (packet) => {
		client.unsuback(packet)
	})

	client.on('pingreq', () => {
		client.pingresp()
	})
}

const server = new MqttSecureServer(
	{
		key: fs.readFileSync(KEY),
		cert: fs.readFileSync(CERT),
	},
	serverListener,
).listen(port)

const sniServer = new MqttSecureServer(
	{
		key: fs.readFileSync(SNI_KEY),
		cert: fs.readFileSync(SNI_CERT),
	},
	serverListener,
).listen(sniPort)

const ipSanServer = new MqttSecureServer(
	{
		key: fs.readFileSync(IP_SAN_KEY),
		cert: fs.readFileSync(IP_SAN_CERT),
	},
	serverListener,
).listen(ipSanPort)

describe('MqttSecureClient', () => {
	const config = { protocol: 'mqtts', port, rejectUnauthorized: false }

	after(() => {
		// clean up and make sure the server is no longer listening...
		if (server.listening) {
			server.close()
		}

		if (sniServer.listening) {
			sniServer.close()
		}

		if (ipSanServer.listening) {
			ipSanServer.close()
		}
	})

	abstractClientTests(server, config, ports)

	describe('through a SOCKS proxy', () => {
		let proxy: MockServer5

		afterEach(() => proxy?.destroy())

		// Relays the one proxied connection to the TLS server on `target`.
		async function startProxy(target = port): Promise<string> {
			proxy = new MockServer5()
			const proxyPort = await proxy.start()
			proxy.connect.then((socket) => {
				const upstream = net.connect(target, '127.0.0.1')
				pipeline(socket, upstream, socket, () => {})
			})
			// socks5h: the proxy gets the name, so a `::1`-first localhost can't
			// produce an IPv6 address the mock does not parse
			return `socks5h://localhost:${proxyPort}`
		}

		it('should validate the CA of a broker given by hostname', async () => {
			const client = mqtt.connect(`mqtts://localhost:${port}`, {
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
				reconnectPeriod: 0,
				socksProxy: await startProxy(),
			})

			await new Promise<void>((resolve, reject) => {
				client.once('error', reject)
				client.once('connect', () => resolve())
			}).finally(() => client.end(true))
		})

		it('should check the certificate of a broker given by IP against that IP', async () => {
			// CERT is valid for localhost only, so 127.0.0.1 must be rejected.
			const client = mqtt.connect(`mqtts://127.0.0.1:${port}`, {
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
				reconnectPeriod: 0,
				socksProxy: await startProxy(),
			})

			const err = await new Promise<Error>((resolve, reject) => {
				client.once('error', resolve)
				client.once('connect', () =>
					reject(
						new Error('accepted a localhost cert for 127.0.0.1'),
					),
				)
			}).finally(() => client.end(true))

			assert.strictEqual(
				(err as NodeJS.ErrnoException).code,
				'ERR_TLS_CERT_ALTNAME_INVALID',
			)
		})

		it('should connect to a broker given by IP whose certificate lists that IP', async () => {
			const client = mqtt.connect(`mqtts://127.0.0.1:${ipSanPort}`, {
				ca: [fs.readFileSync(IP_SAN_CERT)],
				rejectUnauthorized: true,
				reconnectPeriod: 0,
				socksProxy: await startProxy(ipSanPort),
			})

			await new Promise<void>((resolve, reject) => {
				client.once('error', reject)
				client.once('connect', () => resolve())
			}).finally(() => client.end(true))
		})
	})

	describe('with secure parameters', () => {
		it('should validate successfully the CA', function _test(t, done) {
			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				done()
			})
		})

		it('should validate successfully the CA using URI', function _test(t, done) {
			const client = mqtt.connect(`mqtts://localhost:${port}`, {
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				done()
			})
		})

		it('should validate successfully the CA using URI with path', function _test(t, done) {
			const client = mqtt.connect(`mqtts://localhost:${port}/`, {
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				done()
			})
		})

		it('should validate unsuccessfully the CA', function _test(t, done) {
			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(WRONG_CERT)],
				rejectUnauthorized: true,
			})

			client.once('error', (err) => {
				err.should.be.instanceOf(Error)
				client.end((err2) => done(err2))
			})
		})

		it('should emit close on TLS error', function _test(t, done) {
			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(WRONG_CERT)],
				rejectUnauthorized: true,
			})

			client.on('error', () => {})

			client.once('close', () => {
				client.end((err) => done(err))
			})
		})

		it('should support SNI on the TLS connection', function _test(t, done) {
			const hostname = 'localhost'

			server.removeAllListeners('secureConnection') // clear eventHandler
			server.once('secureConnection', (tlsSocket) => {
				// one time eventHandler
				assert.equal((tlsSocket as any).servername, hostname) // validate SNI set
				server.setupConnection(tlsSocket)
			})

			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: true,
				host: hostname,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				server.on('secureConnection', server.setupConnection) // reset eventHandler
				client.end((err) => done(err))
			})
		})

		it('should use an explicit servername for SNI over the connect host', function _test(t, done) {
			const hostname = 'localhost'

			server.removeAllListeners('secureConnection') // clear eventHandler
			server.once('secureConnection', (tlsSocket) => {
				// SNI reflects the explicit servername, not the connect host
				assert.equal((tlsSocket as any).servername, SNI_HOSTNAME)
				server.setupConnection(tlsSocket)
			})

			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: false,
				host: hostname,
				servername: SNI_HOSTNAME,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				server.on('secureConnection', server.setupConnection) // reset eventHandler
				client.end((err) => done(err))
			})
		})

		it('should keep an explicit servername when connecting by IP', function _test(t, done) {
			server.removeAllListeners('secureConnection') // clear eventHandler
			server.once('secureConnection', (tlsSocket) => {
				// IP is never used as SNI (RFC 6066); servername is preserved
				assert.equal((tlsSocket as any).servername, SNI_HOSTNAME)
				server.setupConnection(tlsSocket)
			})

			const client = mqtt.connect({
				protocol: 'mqtts',
				port,
				ca: [fs.readFileSync(CERT)],
				rejectUnauthorized: false,
				host: '127.0.0.1',
				servername: SNI_HOSTNAME,
			})

			client.on('error', (err) => {
				done(err)
			})

			server.once('connect', () => {
				server.on('secureConnection', server.setupConnection) // reset eventHandler
				client.end((err) => done(err))
			})
		})

		// Connects with `servers`: the first host closes each socket, so the
		// client fails over to the second host, which is sniServer. Checks the
		// SNI that sniServer receives. Only the expected socket errors of the
		// first host are ignored: any other error fails the test.
		function testFailover(
			opts: {
				second: string
				servername?: string
				rejectUnauthorized: boolean
				expected: string | false
			},
			done: (err?: any) => void,
		) {
			let received: string | false | undefined
			const record = (tlsSocket: any) => {
				received = tlsSocket.servername
			}
			sniServer.on('secureConnection', record)

			const closing = net
				.createServer((socket) => {
					socket.destroy()
				})
				.listen(closingPort, () => {
					const client = mqtt.connect({
						protocol: 'mqtts',
						servers: [
							{
								host: 'mqtt-first.example.test',
								port: closingPort,
							},
							{ host: opts.second, port: sniPort },
						],
						servername: opts.servername,
						ca: [fs.readFileSync(SNI_CERT)],
						rejectUnauthorized: opts.rejectUnauthorized,
						reconnectPeriod: 100,
						// All test hosts resolve to the loopback address, with no DNS
						lookup: (_hostname, options, callback) =>
							dns.lookup('127.0.0.1', options, callback),
					} as IClientOptions)

					let finished = false
					const finish = (err?: Error) => {
						if (finished) return
						finished = true
						sniServer.removeListener('secureConnection', record)
						closing.close()
						client.end(true, () => done(err))
					}

					client.on('error', (err: NodeJS.ErrnoException) => {
						if (
							err.code !== 'ECONNRESET' &&
							err.code !== 'EPIPE' &&
							err.code !== 'ECONNREFUSED'
						) {
							finish(err)
						}
					})

					client.once('connect', () => {
						try {
							assert.strictEqual(received, opts.expected)
							finish()
						} catch (err) {
							finish(err)
						}
					})
				})
		}

		it('should use the servername of each host of servers after a failover', function _test(t, done) {
			// The certificate of the second host is valid only for SNI_HOSTNAME,
			// so the SNI of the first host must not stay.
			testFailover(
				{
					second: SNI_HOSTNAME,
					rejectUnauthorized: true,
					expected: SNI_HOSTNAME,
				},
				done,
			)
		})

		it('should send no SNI to an IP host of servers after a DNS host', function _test(t, done) {
			// An IP is never used as SNI (RFC 6066), also not the name of the
			// host before it.
			testFailover(
				{
					second: '127.0.0.1',
					rejectUnauthorized: false,
					expected: false,
				},
				done,
			)
		})

		it('should use an explicit servername for each host of servers after a failover', function _test(t, done) {
			// The second host does not match the certificate, but the explicit
			// servername does.
			testFailover(
				{
					second: 'mqtt-second.example.test',
					servername: SNI_HOSTNAME,
					rejectUnauthorized: true,
					expected: SNI_HOSTNAME,
				},
				done,
			)
		})

		it('should connect to the unix socket of mqtts+unix', function _test(t, done) {
			const socketPath =
				process.platform === 'win32'
					? `\\\\.\\pipe\\mqttjs-tls-${process.pid}`
					: path.join(os.tmpdir(), `mqttjs-tls-${process.pid}.sock`)
			if (process.platform !== 'win32') {
				fs.rmSync(socketPath, { force: true })
			}
			let servedByUnixServer = false
			const unixServer = new MqttSecureServer(
				{
					key: fs.readFileSync(KEY),
					cert: fs.readFileSync(CERT),
				},
				(serverClient) => {
					serverClient.on('connect', () => {
						servedByUnixServer = true
						serverClient.connack({ returnCode: 0 })
					})
				},
			)
			const finish = (err?: Error) => {
				unixServer.close(() => done(err))
			}
			unixServer.listen(socketPath, () => {
				const client = mqtt.connect({
					protocol: 'mqtts+unix',
					path: socketPath,
					rejectUnauthorized: false,
					reconnectPeriod: 0,
				})

				client.once('error', (err) => {
					client.end(true, () => finish(err))
				})

				client.once('connect', () => {
					assert.isTrue(
						servedByUnixServer,
						'CONNACK not from the socket',
					)
					client.end((err) => finish(err))
				})
			})
		})

		it('should drop a websocket path when servers switches to mqtts', function _test(t, done) {
			// connect() keeps `path` for ws, then `servers` connects over mqtts
			const client = mqtt.connect({
				protocol: 'wss',
				path: '/mqtt',
				servers: [{ protocol: 'mqtts', host: 'localhost', port }],
				rejectUnauthorized: false,
				reconnectPeriod: 0,
			} as IClientOptions)

			client.once('error', (err) => {
				client.end(true, () => done(err))
			})

			client.once('connect', () => {
				client.end((err) => done(err))
			})
		})

		it('should validate the certificate against an explicit servername', function _test(t, done) {
			// Connect host (localhost) mismatches the cert, but servername
			// (mqtt.example.test) matches, so verification must succeed.
			const client = mqtt.connect({
				protocol: 'mqtts',
				port: sniPort,
				host: 'localhost',
				servername: SNI_HOSTNAME,
				ca: [fs.readFileSync(SNI_CERT)],
				rejectUnauthorized: true,
			})

			client.on('error', (err) => {
				done(err)
			})

			client.once('connect', () => {
				client.end((err) => done(err))
			})
		})
	})
})
