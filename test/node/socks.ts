import assert from 'assert'
import { EventEmitter, once } from 'events'
import fs from 'fs'
import { type AddressInfo, createServer, type Server, type Socket } from 'net'
import { describe, it, mock, afterEach, beforeEach } from 'node:test'
import { networkInterfaces } from 'os'
import path from 'path'
import tls from 'tls'
import openSocks from 'src/lib/connect/socks'
import buildTlsStream from 'src/lib/connect/tls'
import MockServer5 from './helpers/socks5_server'

const KEY = path.join(__dirname, 'helpers', 'tls-key.pem')
const CERT = path.join(__dirname, 'helpers', 'tls-cert.pem')

const hasIPv6Loopback = Object.values(networkInterfaces())
	.flat()
	.some((info) => info?.address === '::1')

describe('SOCKS layer', { timeout: 1000 }, () => {
	let server5!: MockServer5
	let server4: Server | undefined

	beforeEach(() => {
		server5 = new MockServer5()
	})

	afterEach(() => {
		server5.destroy()
		server4?.close()
	})

	it('should resolve hostnames locally for socks5', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		await server5.connect

		stream.destroy()

		await new Promise((r) => {
			stream.once('close', r)
		})

		assert.strictEqual(lookup.mock.callCount(), 1)
		assert.strictEqual(lookup.mock.calls[0].arguments[0], 'foo.bar')
		assert.strictEqual(server5.destinationAddress(), '1.2.3.4')
		assert.strictEqual(server5.destinationPort(), 1883)
	})

	it('should resolve hostnames remotely for socks5h', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5h://localhost:${port}`,
			{
				lookup,
			},
		)

		await server5.connect

		stream.destroy()

		await new Promise((r) => {
			stream.once('close', r)
		})

		assert.strictEqual(lookup.mock.callCount(), 0)
		assert.strictEqual(server5.destinationAddress(), 'foo.bar')
		assert.strictEqual(server5.destinationPort(), 1883)
	})

	it('errors during name resolution should be emitted on stream', async () => {
		const ERROR = new Error()

		const lookup = mock.fn((address) => Promise.reject(ERROR))

		const stream = openSocks('foo.bar', 1883, 'socks5://localhost:6666', {
			lookup,
		})

		const error = await new Promise((r) => {
			stream.once('error', r)
		})

		assert.strictEqual(error, ERROR)
	})

	it('errors during SOCKS connect should be emitted on stream', async () => {
		const port = await server5.start()
		server5.responseID = Buffer.from([0x00, 0x00])

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		const err = await new Promise((r) => {
			stream.once('error', r)
		})

		stream.destroy()

		assert(err instanceof Error)
	})

	it('data flows through the stream after SOCKS has connected', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		const socket = await server5.connect

		socket.once('data', (chunk) => socket.write(`${chunk.toString()} pong`))

		const response = await new Promise((resolve, reject) => {
			stream.once('error', (err) => {
				reject(err)
			})

			stream.once('data', (chunk) => {
				resolve(chunk.toString())
			})

			stream.write('ping')
		})

		server5.destroy()
		stream.destroy()

		assert.strictEqual(response, 'ping pong')
	})

	it('data written to the stream is buffered until SOCKS has connected', async () => {
		const port = await server5.start()

		let startNameResolution!: () => undefined
		const resolutionPromise = new Promise<void>((r) => {
			startNameResolution = r as () => undefined
		})

		const lookup = mock.fn((_: string) =>
			resolutionPromise.then(() => ({
				address: '1.2.3.4',
			})),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		stream.write('ping')
		startNameResolution()

		const socket = await server5.connect

		socket.once('data', (chunk) => socket.write(`${chunk.toString()} pong`))

		const response = await new Promise((resolve, reject) => {
			stream.once('error', (err) => {
				reject(err)
			})

			stream.once('data', (chunk) => {
				resolve(chunk.toString())
			})
		})

		server5.destroy()
		stream.destroy()

		assert.strictEqual(response, 'ping pong')
	})

	it('closing the stream closes the connection', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		const socket = await server5.connect

		stream.destroy()

		await new Promise((r) => {
			socket.once('close', r)
		})
	})

	it('closing the connection closes the stream', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks5://localhost:${port}`,
			{
				lookup,
			},
		)

		const socket = await server5.connect
		socket.destroy()

		await new Promise((r) => {
			stream.once('close', r)
		})
	})

	it('an invalid protocol errors the stream', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks('foo.bar', 1883, `socks://localhost:${port}`, {
			lookup,
		})

		const error = await new Promise((r) => {
			stream.once('error', r)
		})

		assert(error instanceof Error)
	})

	it('an invalid URL errors the stream', async () => {
		const port = await server5.start()

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks('foo.bar', 1883, `socks:localhost:${port}`, {
			lookup,
		})

		const error = await new Promise((r) => {
			stream.once('error', r)
		})

		assert(error instanceof Error)
	})

	it('should resolve hostnames locally for socks4', async () => {
		let onConnect!: (socket: Socket) => void
		const connect = new Promise<Socket>((r) => {
			onConnect = mock.fn((socket: Socket) => {
				socket.destroy()
				r(socket)
			})
		})

		server4 = await new Promise<Server>((resolve, reject) => {
			const server = createServer(onConnect)

			server.on('listening', () => resolve(server))
			server.on('error', reject)

			server.listen()
		})

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks4://localhost:${(server4.address() as AddressInfo).port}`,
			{
				lookup,
			},
		)

		const socket = await connect

		socket.destroy()
		stream.destroy()

		assert.strictEqual(lookup.mock.callCount(), 1)
		assert.strictEqual(lookup.mock.calls[0].arguments[0], 'foo.bar')
	})

	it('should resolve hostnames remotely for socks4a', async () => {
		let onConnect!: (socket: Socket) => void
		const connect = new Promise<Socket>((r) => {
			onConnect = mock.fn((socket: Socket) => {
				socket.destroy()
				r(socket)
			})
		})

		server4 = await new Promise<Server>((resolve, reject) => {
			const server = createServer(onConnect)

			server.on('listening', () => resolve(server))
			server.on('error', reject)

			server.listen()
		})

		const lookup = mock.fn((_: string) =>
			Promise.resolve({ address: '1.2.3.4' }),
		)

		const stream = openSocks(
			'foo.bar',
			1883,
			`socks4a://localhost:${(server4.address() as AddressInfo).port}`,
			{
				lookup,
			},
		)

		const socket = await connect

		socket.destroy()
		stream.destroy()

		assert.strictEqual(lookup.mock.callCount(), 0)
	})

	it(
		'should connect to a proxy given by its IPv6 address',
		{ skip: !hasIPv6Loopback && 'no IPv6 loopback address' },
		async () => {
			const port = await server5.start('::1')

			const stream = openSocks('foo.bar', 1883, `socks5h://[::1]:${port}`)

			await server5.connect

			stream.destroy()

			assert.strictEqual(server5.destinationAddress(), 'foo.bar')
		},
	)

	it('should connect TLS over a SOCKS proxy', async () => {
		const port = await server5.start()

		const stream = buildTlsStream(
			new EventEmitter() as any,
			{
				host: 'localhost',
				port: 8883,
				socksProxy: `socks5h://localhost:${port}`,
				ca: [fs.readFileSync(CERT)],
			} as any,
		)

		const rawSocket = await server5.connect
		const tlsServerSocket = new tls.TLSSocket(rawSocket, {
			isServer: true,
			key: fs.readFileSync(KEY),
			cert: fs.readFileSync(CERT),
		})

		await once(stream, 'secureConnect')

		tlsServerSocket.destroy()
		stream.destroy()

		assert.strictEqual(server5.destinationAddress(), 'localhost')
		assert.strictEqual(server5.destinationPort(), 8883)
	})
})
