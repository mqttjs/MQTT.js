import { type AddressInfo, createServer, type Socket } from 'net'

type State5 = 'new' | 'id' | 'connect'

export default class MockServer5 {
	readonly connect: Promise<Socket>

	responseID = Buffer.from([0x05, 0x00])

	responseREQUEST = Buffer.from([
		0x05, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x12, 0x34,
	])

	private server = createServer()

	private onConnect: (socket: Socket) => void

	private onError: (err: any) => void

	private socket?: Socket

	private state: State5 = 'new'

	private destination?: [string, number]

	constructor() {
		this.connect = new Promise((resolve, reject) => {
			this.onConnect = resolve
			this.onError = reject
		})
	}

	start(host = 'localhost'): Promise<number> {
		this.server.listen(undefined, host)

		this.server.on('connection', this.onConnection)

		return new Promise((r) => {
			this.server.once('listening', () => r(this.port()))
		})
	}

	port(): number {
		return (this.server.address() as AddressInfo).port
	}

	destroy() {
		this.server.close()
		this.socket?.end()
		this.socket?.destroy()
	}

	destinationAddress(): string | undefined {
		return this.destination?.[0]
	}

	destinationPort(): number | undefined {
		return this.destination?.[1]
	}

	private onConnection = (socket: Socket) => {
		if (this.socket) {
			socket.destroy()
			return this.onError(new Error('double connect to SOCKS5 server'))
		}

		this.socket = socket

		socket.on('data', this.onData)
	}

	private onData = (chunk: Buffer) => {
		switch (this.state) {
			case 'new': {
				const [ver, nmethods] = chunk

				if (
					ver !== 0x05 ||
					nmethods === 0 ||
					chunk.length !== nmethods + 2
				) {
					return this.onError(new Error('bad ID packet'))
				}

				if (chunk.subarray(2, 2 + nmethods).indexOf(0x00) === -1) {
					return this.onError(new Error('no supported METHOD'))
				}

				this.socket?.write?.(this.responseID)
				this.state = 'id'

				break
			}

			case 'id':
				this.destination = this.parseConnect(chunk)

				if (this.destination === undefined) {
					return this.onError(new Error('bad REQUEST packet'))
				}

				this.socket?.write(this.responseREQUEST)

				this.state = 'connect'
				this.socket.off('data', this.onData)
				this.onConnect(this.socket)

				break
		}
	}

	private parseConnect(buf: Buffer): [string, number] | undefined {
		const [ver, cmd, rsv, atyp] = buf

		if (ver !== 0x05 || cmd !== 0x01 || rsv !== 0x00) return undefined

		const port = (buf[buf.length - 2] << 8) | buf[buf.length - 1]

		switch (atyp) {
			case 0x01:
				if (buf.length !== 10) return undefined

				return [buf.subarray(4, 8).join('.'), port]

			case 0x03:
				if (buf.length !== 7 + buf[4]) return undefined

				return [buf.subarray(5, 5 + buf[4]).toString('ascii'), port]

			default:
				return undefined
		}
	}
}
