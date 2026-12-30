import fs from 'fs'
import path from 'path'
import { describe, it } from 'node:test'
import mqtt, { type IClientOptions } from '../../src'
import { formatUrlHost } from '../../src/lib/shared'
import 'should'

describe('mqtt', () => {
	describe('#connect', () => {
		it('should return an MqttClient when connect is called with mqtt:/ url', function _test(t, done) {
			const c = mqtt.connect('mqtt://localhost:1883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should throw an error when called with no protocol specified', () => {
			;(() => {
				mqtt.connect('foo.bar.com')
			}).should.throw('Missing protocol')
		})

		it('should throw an error when called with no protocol specified - with options', () => {
			;(() => {
				mqtt.connect('tcp://foo.bar.com', { protocol: null })
			}).should.throw('Missing protocol')
		})

		// these used to be found on the protocols map through Object.prototype and
		// called as stream builders instead of falling back to a known protocol.
		// A URL scheme is lowercased, so `constructor` is the only one reachable
		// that way; an explicit `protocol` option keeps its casing.
		it('should fall back to a default protocol for a url scheme named after an Object.prototype member', function _test(t, done) {
			const c = mqtt.connect('constructor://localhost:1883')
			c.options.should.have.property('protocol', 'mqtt')
			c.end((err) => done(err))
		})

		for (const protocol of ['constructor', 'toString', 'valueOf']) {
			it(`should fall back to a default protocol when the protocol option is ${protocol}`, function _test(t, done) {
				const c = mqtt.connect('mqtt://localhost:1883', {
					protocol: protocol as any,
				})
				c.options.should.have.property('protocol', 'mqtt')
				c.end((err) => done(err))
			})
		}

		it('should return an MqttClient with username option set', function _test(t, done) {
			const c = mqtt.connect('mqtt://user:pass@localhost:1883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('username', 'user')
			c.options.should.have.property('password', 'pass')
			c.options.should.not.have.property('path')
			c.end((err) => done(err))
		})

		it('should split username and password at the first colon of the url auth', () => {
			const c = mqtt.connect('mqtt://user:pa%3As:s@localhost:1883', {
				manualConnect: true,
			})

			c.options.should.have.property('username', 'user')
			c.options.should.have.property('password', 'pa:s:s')
		})

		it('should reject malformed credential escapes', () => {
			;(() => {
				mqtt.connect('ws://u%zz:p@host', { manualConnect: true })
			}).should.throw('URI malformed')
		})

		it('should set an empty password when the url auth ends with a colon', () => {
			const c = mqtt.connect('mqtt://user:@localhost:1883', {
				manualConnect: true,
			})

			c.options.should.have.property('username', 'user')
			c.options.should.have.property('password', '')
		})

		it('should return an MqttClient with path set when protocol is ws/wss', function _test(t, done) {
			const c = mqtt.connect('ws://localhost:1883/mqtt')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('path', '/mqtt')
			c.options.should.have.property('unixSocket', false)
			c.end((err) => done(err))
		})

		it('should preserve query strings in WebSocket paths', () => {
			const c = mqtt.connect(
				'ws://localhost:8080/mqtt?transport=ws&token=a+b',
				{ manualConnect: true },
			)

			c.options.should.have.property(
				'path',
				'/mqtt?transport=ws&token=a+b',
			)
			c.options.query['transport'].should.equal('ws')
			c.options.query['token'].should.equal('a b')
		})

		it('should keep duplicate query parameters as arrays', () => {
			const c = mqtt.connect(
				'mqtt://localhost?clientId=one&clientId=two',
				{
					manualConnect: true,
				},
			)

			c.options.query['clientId'].should.deepEqual(['one', 'two'])
		})

		it('should preserve an explicit default WebSocket port', () => {
			const c = mqtt.connect('ws://localhost:80', { manualConnect: true })

			c.options.should.have.property('port', 80)
		})

		it('should preserve slashless WebSocket URL path handling', () => {
			const c = mqtt.connect('ws:/mqtt', { manualConnect: true })

			c.options.should.have.property('path', '/mqtt')
			c.options.should.have.property('protocol', 'ws')
		})

		it('should escape protocol-less paths only outside the legacy fast path', () => {
			for (const [url, path] of [
				['/mqtt a', '/mqtt%20a'],
				["/a'b", "/a'b"],
				["/a'b#fragment", '/a%27b'],
				["/user@host/a'b", '/user@host/a%27b'],
			]) {
				const c = mqtt.connect(url, {
					forceNativeWebSocket: true,
					manualConnect: true,
				})
				c.options.should.have.property('path', path)
			}
		})

		it('should convert internationalized broker hostnames to ASCII', () => {
			for (const url of [
				'mqtt://münchen.example',
				'mqtt:münchen.example',
			]) {
				const c = mqtt.connect(url, { manualConnect: true })
				c.options.should.have.property('host', 'xn--mnchen-3ya.example')
			}
		})

		it('should keep the leading slash for IPv6 URLs with a query', () => {
			for (const [url, path] of [
				['wx://[::1]?a=1', '/?a=1'],
				['wx:[::1]?a=1', '/?a=1'],
				['wx:[::1]', '/'],
			]) {
				const c = mqtt.connect(url, {
					forceNativeWebSocket: true,
					manualConnect: true,
				})
				c.options.should.have.property('path', path)
			}
		})

		it('should preserve WebSocket dot segments and escapes in paths', () => {
			for (const [url, path] of [
				['ws://host/a/../b?x=1', '/a/../b?x=1'],
				['wss://host/%2e%2e/a', '/%2e%2e/a'],
				['ws://host/a b', '/a%20b'],
				["ws://host/a'b", '/a%27b'],
				['ws://host/a\tb', '/a%09b'],
				['ws://host/?x=a\\b', '/?x=a%5Cb'],
				['ws:path with space', 'path%20with%20space'],
				['mqtt+unix:host/path with space', '/path%20with%20space'],
			]) {
				const c = mqtt.connect(url, { manualConnect: true })
				c.options.should.have.property('path', path)
			}
		})

		it('should ignore empty and malformed query components like querystring.parse', () => {
			const c = mqtt.connect('mqtt://host/?a=1&&b=2&x=%E0%A4%A&', {
				manualConnect: true,
			})

			Object.keys(c.options.query).should.deepEqual(['a', 'b', 'x'])
			c.options.query['a'].should.equal('1')
			c.options.query['b'].should.equal('2')
			c.options.query['x'].should.equal('\ufffd%A')
		})

		it('should support relative WebSocket URLs when using native WebSocket', function _test(t, done) {
			const c = mqtt.connect('/mqtt', {
				forceNativeWebSocket: true,
				host: 'localhost',
			})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('protocol', 'ws')
			c.options.should.have.property('path', '/mqtt')
			c.on('error', () => {})
			c.end((err) => done(err))
		})

		it('should work with unix sockets', function _test(t, done) {
			const c = mqtt.connect('mqtt+unix:///tmp/mqtt.sock')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('path', '/tmp/mqtt.sock')
			c.options.should.have.property('unixSocket', true)

			c.end((err) => done(err))
		})

		it('should not set `path` when parsing url', function _test(t, done) {
			const c = mqtt.connect('mqtt://[::1]')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.not.have.property('path')
			c.options.should.have.property('host', '::1')
			c.end((err) => done(err))
		})

		it('should handle IPv6 addresses in WebSocket URL without throwing Invalid URL (issue #1569)', function _test(t, done) {
			const c = mqtt.connect('ws://[::1]:8883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.stream['url'].should.equal('ws://[::1]:8883/')
			c.end(true, (err) => done(err))
		})

		it('should handle IPv6 host in options for WebSocket URL without throwing Invalid URL', function _test(t, done) {
			const c = mqtt.connect({ host: '::1', port: 8883, protocol: 'ws' })

			c.should.be.instanceOf(mqtt.MqttClient)
			c.stream['url'].should.equal('ws://[::1]:8883/')
			c.end(true, (err) => done(err))
		})

		it('should bracket only bare IPv6 hosts in URLs', () => {
			formatUrlHost('::1').should.equal('[::1]')
			formatUrlHost('[::1]').should.equal('[::1]')
			formatUrlHost('127.0.0.1').should.equal('127.0.0.1')
			formatUrlHost('example.com').should.equal('example.com')
		})

		it('should return an MqttClient with username and password options set', function _test(t, done) {
			const c = mqtt.connect('mqtt://user@localhost:1883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.not.have.property('path')
			c.options.should.have.property('username', 'user')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with the clientid with random value', function _test(t, done) {
			const c = mqtt.connect('mqtt://user@localhost:1883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with the clientid with empty string', function _test(t, done) {
			const c = mqtt.connect('mqtt://user@localhost:1883?clientId=')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId', '')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with the clientid option set', function _test(t, done) {
			const c = mqtt.connect('mqtt://user@localhost:1883?clientId=123')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId', '123')
			c.end((err) => done(err))
		})

		it('should return an MqttClient when connect is called with tcp:/ url', function _test(t, done) {
			const c = mqtt.connect('tcp://localhost')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return an MqttClient with correct host when called with a host and port', function _test(t, done) {
			const c = mqtt.connect('tcp://user:pass@localhost:1883')

			c.options.should.have.property('hostname', 'localhost')
			c.options.should.have.property('port', 1883)
			c.end((err) => done(err))
		})

		const sslOpts: IClientOptions = {
			keyPath: path.join(__dirname, 'helpers', 'private-key.pem'),
			certPath: path.join(__dirname, 'helpers', 'public-cert.pem'),
			caPaths: [path.join(__dirname, 'helpers', 'public-cert.pem')],
		}

		it('should return an MqttClient when connect is called with mqtts:/ url', function _test(t, done) {
			const c = mqtt.connect('mqtts://localhost', sslOpts)

			c.options.should.have.property('protocol', 'mqtts')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return an MqttClient when connect is called with ssl:/ url', function _test(t, done) {
			const c = mqtt.connect('ssl://localhost', sslOpts)

			c.options.should.have.property('protocol', 'ssl')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return an MqttClient when connect is called with ws:/ url', function _test(t, done) {
			const c = mqtt.connect('ws://localhost', sslOpts)

			c.options.should.have.property('protocol', 'ws')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return an MqttClient when connect is called with wss:/ url', function _test(t, done) {
			const c = mqtt.connect('wss://localhost', sslOpts)

			c.options.should.have.property('protocol', 'wss')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		const sslOpts2: IClientOptions = {
			key: fs.readFileSync(
				path.join(__dirname, 'helpers', 'private-key.pem'),
			),
			cert: fs.readFileSync(
				path.join(__dirname, 'helpers', 'public-cert.pem'),
			),
			ca: [
				fs.readFileSync(
					path.join(__dirname, 'helpers', 'public-cert.pem'),
				),
			],
		}

		it('should throw an error when it is called with cert and key set but no protocol specified', () => {
			// to do rewrite wrap function
			;(() => {
				mqtt.connect(sslOpts2)
			}).should.throw('Missing secure protocol key')
		})

		it('should throw an error when it is called with cert and key set and protocol other than allowed: mqtt,mqtts,ws,wss,wxs', () => {
			;(() => {
				;(sslOpts2 as any).protocol = 'UNKNOWNPROTOCOL'
				mqtt.connect(sslOpts2)
			}).should.throw()
		})

		it('should return a MqttClient with mqtts set when connect is called key and cert set and protocol mqtt', function _test(t, done) {
			sslOpts2.protocol = 'mqtt'
			const c = mqtt.connect(sslOpts2)

			c.options.should.have.property('protocol', 'mqtts')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return a MqttClient with mqtts set when connect is called key and cert set and protocol mqtts', function _test(t, done) {
			sslOpts2.protocol = 'mqtts'
			const c = mqtt.connect(sslOpts2)

			c.options.should.have.property('protocol', 'mqtts')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return a MqttClient with wss set when connect is called key and cert set and protocol ws', function _test(t, done) {
			sslOpts2.protocol = 'ws'
			const c = mqtt.connect(sslOpts2)

			c.options.should.have.property('protocol', 'wss')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		it('should return a MqttClient with wss set when connect is called key and cert set and protocol wss', function _test(t, done) {
			sslOpts2.protocol = 'wss'
			const c = mqtt.connect(sslOpts2)

			c.options.should.have.property('protocol', 'wss')

			c.on('error', () => {})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.end((err) => done(err))
		})

		for (const [protocol, expected] of [
			['wxs', 'mqtts'],
			['alis', 'mqtts'],
			['wx', 'mqtt'],
		]) {
			it(`should fall back from ${protocol} to ${expected}`, () => {
				const c = mqtt.connect({
					host: 'localhost',
					protocol: protocol as any,
					manualConnect: true,
				})
				c.options.should.have.property('protocol', expected)
			})
		}

		it('should lowercase the protocol before checking whether it is secure', () => {
			const c = mqtt.connect({
				host: 'localhost',
				protocol: 'MQTTS' as any,
				manualConnect: true,
			})
			c.options.should.have.property('protocol', 'mqtts')
		})

		for (const protocol of ['tls', 'ssl']) {
			it(`should keep ${protocol} when connect is called with key and cert set`, () => {
				const c = mqtt.connect(`${protocol}://localhost`, {
					key: sslOpts2.key,
					cert: sslOpts2.cert,
					manualConnect: true,
				})
				c.options.should.have.property('protocol', protocol)
			})
		}

		it('should return an MqttClient with the clientid with option of clientId as empty string', function _test(t, done) {
			const c = mqtt.connect('mqtt://localhost:1883', {
				clientId: '',
			})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId', '')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with the clientid with option of clientId empty', function _test(t, done) {
			const c = mqtt.connect('mqtt://localhost:1883')

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with the clientid with option of with specific clientId', function _test(t, done) {
			const c = mqtt.connect('mqtt://localhost:1883', {
				clientId: '123',
			})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('clientId', '123')
			c.end((err) => done(err))
		})

		it('should return an MqttClient with mqtts protocol when connect is called with mqtts:/ url and protocol (mqtts:) is specified in options', function _test(t, done) {
			const url = 'mqtts://localhost:1883'
			const parsedUrl = new URL(url)
			const protocol = parsedUrl.protocol as 'mqtt' | 'mqtts'

			const c = mqtt.connect(url, {
				protocol,
			})

			c.should.be.instanceOf(mqtt.MqttClient)
			c.options.should.have.property('protocol', 'mqtts')
			c.end((err) => done(err))
		})

		it('should strip the trailing colon from the protocol of an options object', function _test(t, done) {
			// shape of url.parse('mqtts://localhost:8883')
			const c = mqtt.connect({
				protocol: 'mqtts:' as IClientOptions['protocol'],
				hostname: 'localhost',
				port: 8883,
			})

			c.on('error', () => {})
			c.options.should.have.property('protocol', 'mqtts')
			c.end(true, (err) => done(err))
		})

		it('should keep the mqtts protocol of an options object', function _test(t, done) {
			const c = mqtt.connect({
				protocol: 'mqtts',
				hostname: 'localhost',
				port: 8883,
			})

			c.on('error', () => {})
			c.options.should.have.property('protocol', 'mqtts')
			c.end(true, (err) => done(err))
		})

		it('should strip the trailing colon from the protocol of a servers entry', function _test(t, done) {
			const c = mqtt.connect({
				servers: [
					{
						host: 'localhost',
						port: 8883,
						protocol:
							'mqtts:' as IClientOptions['servers'][number]['protocol'],
					},
				],
			})

			c.on('error', () => {})
			c.options.should.have.property('protocol', 'mqtts')
			c.end(true, (err) => done(err))
		})
	})
})
