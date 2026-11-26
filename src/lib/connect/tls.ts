// default import: browser bundles stub tls, and a named import from the stub fails the build
import tls, { type ConnectionOptions, type TLSSocket } from 'tls'
import net from 'net'
import _debug from 'debug'
import { type StreamBuilder } from '../shared'
import { type IClientOptions } from '../client'
import openSocks from './socks'

const debug = _debug('mqttjs:tls')

function connect(opts: IClientOptions): TLSSocket {
	const { host, port, socksProxy, ...rest } = opts

	if (socksProxy !== undefined) {
		const socket = openSocks(host, port, socksProxy, {
			timeout: opts.socksTimeout,
		})

		// Keep host: with no servername (IP broker) Node checks the cert against 'localhost'
		return tls.connect({
			...rest,
			host,
			socket,
		} as ConnectionOptions)
	}

	return tls.connect(opts as ConnectionOptions)
}

const buildStream: StreamBuilder = (client, opts) => {
	opts.port = opts.port || 8883
	opts.host = opts.hostname || opts.host || 'localhost'

	opts.rejectUnauthorized = opts.rejectUnauthorized !== false

	// `path` is the socket to connect to with `mqtts+unix`: `tls.connect`
	// prefers it over host and port, like `net.createConnection` does in tcp.ts
	if (!opts.unixSocket) {
		delete opts.path
	}

	debug(
		'port %d host %s rejectUnauthorized %b',
		opts.port,
		opts.host,
		opts.rejectUnauthorized,
	)

	// SNI defaults to the connect host, never to an IP (RFC 6066). Not written
	// to opts: with `servers`, each reconnect can go to a different host.
	const servername =
		opts.servername || (net.isIP(opts.host) === 0 ? opts.host : undefined)

	const connection = connect({ ...opts, servername })
	connection.on('secureConnect', () => {
		if (opts.rejectUnauthorized && !connection.authorized) {
			connection.emit('error', new Error('TLS not authorized'))
		} else {
			connection.removeListener('error', handleTLSerrors)
		}
	})

	function handleTLSerrors(err: Error) {
		// How can I get verify this error is a tls error?
		if (opts.rejectUnauthorized) {
			client.emit('error', err)
		}

		// close this connection to match the behaviour of net
		// otherwise all we get is an error from the connection
		// and close event doesn't fire. This is a work around
		// to enable the reconnect code to work the same as with
		// net.createConnection
		connection.end()
	}

	connection.on('error', handleTLSerrors)
	return connection
}

export default buildStream
