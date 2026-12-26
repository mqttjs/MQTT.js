import { describe, it, type TestContext } from 'node:test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { type AddressInfo } from 'node:net'
import path from 'node:path'
import { assert } from 'chai'
import { MqttServer } from './server'

/** Runs a CLI command against a local server, resolves with the first packet of type `cmd` and the CONNECT */
async function run(
	t: TestContext,
	bin: 'pub' | 'sub',
	cmd: 'publish' | 'subscribe',
	args: string[],
) {
	let connect: any
	const packets: any[] = []
	const server = new MqttServer((peer) => {
		peer.on('connect', (packet) => {
			connect = packet
			peer.connack({ returnCode: 0, sessionPresent: false })
		})
		peer.on(cmd, (packet) => {
			packets.push(packet)
			child.kill()
		})
		peer.on('error', () => {})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const { port } = server.address() as AddressInfo

	const child = fork(
		path.join(__dirname, `../../src/bin/${bin}.ts`),
		['-h', '127.0.0.1', '-p', String(port), ...args],
		{ execArgv: ['-r', 'esbuild-register'], silent: true },
	)
	t.after(async () => {
		child.kill()
		for (const socket of server.connectionList) socket.destroy()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	})

	let output = ''
	child.stdout.on('data', (data) => (output += data))
	child.stderr.on('data', (data) => (output += data))
	await once(child, 'close')

	assert.lengthOf(packets, 1, output)
	return { connect, packet: packets[0] }
}

describe('CLI arguments', { concurrency: true, timeout: 60000 }, () => {
	it('pub: keeps a numeric topic and message as typed', async (t) => {
		const { packet } = await run(t, 'pub', 'publish', ['007', '1.10'])
		assert.equal(packet.topic, '007')
		assert.equal(packet.payload.toString(), '1.10')
	})

	it('pub: keeps a numeric --topic as typed', async (t) => {
		const { packet } = await run(t, 'pub', 'publish', [
			...['-t', '007'],
			...['-m', '1.10'],
		])
		assert.equal(packet.topic, '007')
		assert.equal(packet.payload.toString(), '1.10')
	})

	it('pub: keeps a numeric will as typed', async (t) => {
		const { connect } = await run(t, 'pub', 'publish', [
			...['--will-topic', '007'],
			...['--will-message', '1.10'],
			...['topic', 'message'],
		])
		assert.equal(connect.will.topic, '007')
		assert.equal(connect.will.payload.toString(), '1.10')
	})

	it('pub: --will-retain does not take the topic as its value', async (t) => {
		const { connect, packet } = await run(t, 'pub', 'publish', [
			...['--will-topic', 'will', '--will-message', 'bye'],
			...['--will-retain', 'topic', 'message'],
		])
		assert.isTrue(connect.will.retain)
		assert.equal(packet.topic, 'topic')
		assert.equal(packet.payload.toString(), 'message')
	})

	for (const args of [['007'], ['-t', '007']]) {
		it(`sub: subscribes to a numeric topic with "${args.join(' ')}"`, async (t) => {
			const { packet } = await run(t, 'sub', 'subscribe', args)
			assert.deepEqual(
				packet.subscriptions.map((sub: any) => sub.topic),
				['007'],
			)
		})
	}

	it('sub: subscribes to every --topic', async (t) => {
		const { packet } = await run(t, 'sub', 'subscribe', [
			...['-t', 'a'],
			...['-t', '1'],
		])
		assert.deepEqual(
			packet.subscriptions.map((sub: any) => sub.topic),
			['a', '1'],
		)
	})

	it('sub: keeps a numeric will, and --will-retain does not take the topic', async (t) => {
		const { connect, packet } = await run(t, 'sub', 'subscribe', [
			...['--will-topic', '007', '--will-message', '1.10'],
			...['--will-retain', 'topic'],
		])
		assert.equal(connect.will.topic, '007')
		assert.equal(connect.will.payload.toString(), '1.10')
		assert.isTrue(connect.will.retain)
		assert.equal(packet.subscriptions[0].topic, 'topic')
	})
})
