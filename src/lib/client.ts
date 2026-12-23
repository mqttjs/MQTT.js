/**
 * Module dependencies
 */
import mqttPacket, {
	type IAuthPacket,
	type IConnackPacket,
	type IDisconnectPacket,
	type IPublishPacket,
	type ISubscribePacket,
	type ISubscription,
	type IUnsubscribePacket,
	type Packet,
	type QoS,
	type ISubackPacket,
	type IConnectPacket,
} from 'mqtt-packet'
import { type DuplexOptions, Writable } from 'readable-stream'
import clone from 'rfdc/default'
import _debug from 'debug'
import type { ClientOptions } from 'ws'
import { type ClientRequestArgs } from 'http'
import * as validations from './validations'
import Store, { type IStore } from './store'
import handlePacket from './handlers'
import { ReasonCodes, type PendingCommand } from './handlers/ack'
import DefaultMessageIdProvider, {
	type IMessageIdProvider,
} from './default-message-id-provider'
import TopicAliasRecv from './topic-alias-recv'
import {
	type DoneCallback,
	ErrorWithReasonCode,
	ErrorWithSubackPacket,
	type GenericCallback,
	type IStream,
	MQTTJS_VERSION,
	type PacketPump,
	type StreamBuilder,
	type TimerVariant,
	type VoidCallback,
	nextTick,
} from './shared'
import type TopicAliasSend from './topic-alias-send'
import { TypedEventEmitter } from './TypedEmitter'
import KeepaliveManager from './KeepaliveManager'
import isBrowser, { isWebWorker } from './is-browser'
import { type Timer } from './get-timer'

const setImmediate =
	globalThis.setImmediate ||
	(((...args: any[]) => {
		const callback = args.shift()
		nextTick(() => {
			callback(...args)
		})
	}) as typeof globalThis.setImmediate)

/** MQTT 5 Receive Maximum is a 16 bit value, and 65535 when not given */
const MAX_RECEIVE_MAXIMUM = 0xffff

/** MQTT 5 reason code 0x93 */
const RECEIVE_MAXIMUM_EXCEEDED = 147

/** MQTT 5 reason code 0x81 */
const MALFORMED_PACKET = 0x81

/** Bytes `packet` takes on the wire, counted without copying the payload. */
const encodedSize = (packet: Packet, opts: IClientOptions) => {
	let size = 0
	const counter = {
		write(chunk: Buffer | string) {
			size +=
				typeof chunk === 'string'
					? Buffer.byteLength(chunk)
					: chunk.length
			return true
		},
		destroy() {},
	}
	mqttPacket.writeToStream(packet, counter as any, opts)
	return size
}

/**
 * Bytes of a string, Buffer or typed array; 0 when absent, Infinity for any
 * other type so the caller falls back to the exact count.
 */
const byteSize = (value: unknown) => {
	if (value == null) {
		return 0
	}
	return typeof value === 'string' || ArrayBuffer.isView(value)
		? Buffer.byteLength(value as string | Buffer)
		: Infinity
}

/**
 * Bytes of one user property pair: id 1 + two lengths of 2. Only a string is
 * sized: mqtt-packet writes any other value as its `toString()`.
 */
const userPropertySize = (key: string, value: unknown) =>
	typeof value === 'string'
		? 5 + Buffer.byteLength(key) + Buffer.byteLength(value)
		: Infinity

/** Longest MQTT string or binary field: its length is 2 bytes (MQTT 5 1.5.4, 1.5.6) */
const MAX_FIELD_BYTES = 0xffff

/** True when `value` is a string or binary field longer than `MAX_FIELD_BYTES`. */
const isOverlong = (value: unknown) => {
	if (typeof value === 'string') {
		// a UTF-16 unit is at most 3 UTF-8 bytes: count only when it could overflow
		return (
			value.length > MAX_FIELD_BYTES / 3 &&
			Buffer.byteLength(value) > MAX_FIELD_BYTES
		)
	}
	return ArrayBuffer.isView(value) && value.byteLength > MAX_FIELD_BYTES
}

/** mqtt-packet writes a user property key or value as its `toString()`. */
const isOverlongPart = (part: unknown) => isOverlong(String(part))

/**
 * Name of the first MQTT 5 property that `isOverlong`. Walks the keys without
 * allocating: it runs on every publish.
 */
const overlongProperty = (
	properties: Record<string, any> | undefined,
	prefix: string,
): string | undefined => {
	for (const name in properties) {
		const value = properties[name]
		if (name !== 'userProperties') {
			// mqtt-packet writes each element of an array value as a property
			if (
				Array.isArray(value)
					? value.some(isOverlong)
					: isOverlong(value)
			) {
				return `${prefix}.${name}`
			}
			continue
		}
		for (const key in value) {
			const pairValue = value[key]
			if (
				isOverlongPart(key) ||
				(Array.isArray(pairValue)
					? pairValue.some(isOverlongPart)
					: isOverlongPart(pairValue))
			) {
				return `${prefix}.userProperties`
			}
		}
	}
	return undefined
}

/** The error for a refused packet with a field over `MAX_FIELD_BYTES`. */
const overlongError = (packet: string, field: string) =>
	new Error(
		`${packet} refused: ${field} must not exceed ${MAX_FIELD_BYTES} bytes`,
	)

/**
 * Bytes `packet` takes on the wire at most, without encoding it. Must never be
 * below the size mqtt-packet encodes: it counts a Topic Alias and the longest
 * Remaining Length and properties length. Reads enumerable keys only, the
 * ones object literals and JSON make.
 */
const publishSizeUpperBound = (packet: IPublishPacket) => {
	const header = 1 + 4 // fixed header + longest Remaining Length
	const variable = 2 + 2 + 4 + 3 // topic length + id + properties length + alias
	let size =
		header + variable + byteSize(packet.topic) + byteSize(packet.payload)
	const props = packet.properties
	if (!props) {
		return size
	}
	// for...in: no entry arrays on the hot path
	for (const name in props) {
		const value = props[name]
		if (value == null) continue
		if (typeof value === 'number' || typeof value === 'boolean') {
			// id 1 + at most 4 bytes
			size += 5
		} else if (name === 'userProperties') {
			for (const key in value) {
				const v = value[key]
				if (!Array.isArray(v)) {
					size += userPropertySize(key, v)
				} else {
					for (const item of v) size += userPropertySize(key, item)
				}
			}
		} else {
			// id 1 + length 2
			size += 3 + byteSize(value)
		}
	}
	return size
}

const defaultConnectOptions: IClientOptions = {
	keepalive: 60,
	reschedulePings: true,
	protocolId: 'MQTT',
	protocolVersion: 4,
	reconnectPeriod: 1000,
	connectTimeout: 30 * 1000,
	clean: true,
	resubscribe: true,
	subscribeBatchSize: null,
	writeCache: true,
	timerVariant: 'auto',
}

export type BaseMqttProtocol =
	| 'wss'
	| 'ws'
	| 'mqtt'
	| 'mqtts'
	| 'tcp'
	| 'ssl'
	| 'wx'
	| 'wxs'
	| 'ali'
	| 'alis'

// create a type that allows all MqttProtocol + `+unix` string
export type MqttProtocolWithUnix = `${BaseMqttProtocol}+unix`

export type MqttProtocol = BaseMqttProtocol | MqttProtocolWithUnix

export type StorePutCallback = () => void

export interface ISecureClientOptions {
	/**
	 * optional private keys in PEM format
	 */
	key?: string | string[] | Buffer | Buffer[] | any[]
	keyPath?: string
	/**
	 * optional cert chains in PEM format
	 */
	cert?: string | string[] | Buffer | Buffer[]
	certPath?: string
	/**
	 * Optionally override the trusted CA certificates in PEM format
	 */
	ca?: string | string[] | Buffer | Buffer[]
	caPaths?: string | string[]

	rejectUnauthorized?: boolean
	/**
	 * optional alpn's
	 */
	ALPNProtocols?: string[] | Buffer[] | Uint8Array[] | Buffer | Uint8Array
}

export type AckHandler = (
	topic: string,
	message: Buffer,
	packet: any,
	cb: (error: Error | number, code?: number) => void,
) => void

export interface IClientOptions extends ISecureClientOptions {
	/** CLIENT PROPERTIES */

	/** Encoding to use. Example 'binary' */
	encoding?: BufferEncoding
	/** Set browser buffer size. Default to 512KB */
	browserBufferSize?: number
	/** used in ws protocol to set `objectMode` */
	binary?: boolean
	/** Used on ali protocol */
	my?: any
	/** Manually call `connect` after creating client instance */
	manualConnect?: boolean
	/** Custom auth packet properties */
	authPacket?: Partial<IAuthPacket>
	/** Disable/Enable writeToStream.cacheNumbers */
	writeCache?: boolean
	/**
	 * SNI servername, also used to verify the certificate. Defaults to `host`
	 * (except when `host` is an IP). Set explicitly when the connect host
	 * differs from the certificate's hostname.
	 */
	servername?: string
	/** The default protocol to use when using `servers` and no protocol is specified */
	defaultProtocol?: MqttProtocol
	/** Support clientId passed in the query string of the url */
	query?: Record<string, string>
	/** Auth string in the format <username>:<password> */
	auth?: string
	/** Optional SOCKS proxy to use for TCP / TLS connections , i.e. socks5://localhost:1333, socks4://localhost:1333, socks5h://localhost:1333, socks4a://localhost:1333 . With socks5h and socks4a the proxy resolves the broker hostname. */
	socksProxy?: string
	/** Timeout for establishing a socks connection */
	socksTimeout?: number
	/** Custom ack handler */
	customHandleAcks?: AckHandler
	/** Broker port */
	port?: number
	/** Broker host. Does NOT include port */
	host?: string
	/** @deprecated use `host instead */
	hostname?: string
	/** Set to true if the connection is to a unix socket */
	unixSocket?: boolean
	/** Websocket `path` added as suffix or Unix socket path when `unixSocket` option is true */
	path?: string
	/** The `MqttProtocol` to use */
	protocol?: MqttProtocol

	/** Websocket options */
	wsOptions?: ClientOptions | ClientRequestArgs | DuplexOptions

	/**
	 * 1000 milliseconds, interval between two reconnections
	 */
	reconnectPeriod?: number
	/**
	 * Set to true to keep reconnecting (every `reconnectPeriod`) after the
	 * broker refuses a connection with an error in the CONNACK packet, such as
	 * an authentication error. The refused connection is always closed; with
	 * `false` (the default) the client stays offline until `connect()` or
	 * `reconnect()` is called.
	 */
	reconnectOnConnackError?: boolean
	/**
	 * 30 * 1000 milliseconds, time to wait before a CONNACK is received
	 */
	connectTimeout?: number

	/**
	 * a Store for the incoming packets
	 */
	incomingStore?: IStore
	/**
	 * a Store for the outgoing packets
	 */
	outgoingStore?: IStore

	/** Enable/Disable queue for QoS 0 packets */
	queueQoSZero?: boolean

	/** Custom log function, default uses `debug` */
	log?: (...args: any[]) => void

	/** automatically use topic alias */
	autoUseTopicAlias?: boolean

	/** automatically assign topic alias */
	autoAssignTopicAlias?: boolean

	/** Set to false to disable ping reschedule. When enabled ping messages are rescheduled on each message sent */
	reschedulePings?: boolean

	/** List of broker servers. On each reconnect try the next server will be used */
	servers?: Array<{
		host: string
		port: number
		protocol?:
			| 'wss'
			| 'ws'
			| 'mqtt'
			| 'mqtts'
			| 'tcp'
			| 'ssl'
			| 'wx'
			| 'wxs'
		/** Websocket `path` or Unix socket path for this server. Defaults to the top-level `path` */
		path?: string
	}>
	/**
	 * true, set to false to disable re-subscribe functionality
	 */
	resubscribe?: boolean

	/**
	 * Maximum number of topics to include in a single SUBSCRIBE packet.
	 * When subscribing to more topics than this, the client will automatically
	 * split them into batches of this size.
	 * This is useful on AWS IoT Core, which limits each SUBSCRIBE packet to 8 topics.
	 */
	subscribeBatchSize?: number

	/** when defined this function will be called to transform the url string generated by MqttClient from provided options */
	transformWsUrl?: (
		url: string,
		options: IClientOptions,
		client: MqttClient,
	) => string

	/** when defined this function will be called to create the Websocket instance, used to add custom protocols or websocket implementations */
	createWebsocket?: (
		url: string,
		websocketSubProtocols: string[],
		options: IClientOptions,
	) => any

	/** Custom message id provider */
	messageIdProvider?: IMessageIdProvider

	/** When using websockets, this is the timeout used when writing to socket. Default 1000 (1s) */
	browserBufferTimeout?: number

	/**
	 * When using websockets, this sets the `objectMode` option.
	 * When in objectMode, streams can push Strings and Buffers
	 * as well as any other JavaScript object.
	 * Another major difference is that when in objectMode,
	 * the internal buffering algorithm counts objects rather than bytes.
	 * This means if we have a Transform stream with the highWaterMark option set to 5,
	 * the stream will only buffer a maximum of 5 objects internally
	 */
	objectMode?: boolean

	/** CONNECT PACKET PROPERTIES */

	/**
	 * 'mqttjs_' + Math.random().toString(16).substr(2, 8)
	 */
	clientId?: string
	/**
	 * 3=MQTT 3.1 4=MQTT 3.1.1 5=MQTT 5.0. Defaults to 4
	 */
	protocolVersion?: IConnectPacket['protocolVersion']
	/**
	 * 'MQTT'
	 */
	protocolId?: IConnectPacket['protocolId']
	/**
	 * true, set to false to receive QoS 1 and 2 messages while offline
	 */
	clean?: boolean
	/**
	 *  60 seconds, set to 0 to disable. An MQTT 5 broker's Server Keep Alive
	 *  overrides it, 0 included: see `MqttClient.keepalive`
	 */
	keepalive?: number
	/**
	 * the username required by your broker, if any
	 */
	username?: string
	/**
	 * the password required by your broker, if any
	 */
	password?: Buffer | string
	/**
	 * a message that will sent by the broker automatically when the client disconnect badly.
	 */
	will?: IConnectPacket['will']
	/** see `connect` packet: https://github.com/mqttjs/mqtt-packet/blob/master/types/index.d.ts#L65 */
	properties?: IConnectPacket['properties']
	/**
	 * @description 'auto', set to 'native' or 'worker' if you're having issues with 'auto' detection
	 * or pass a custom timer object
	 */
	timerVariant?: TimerVariant | Timer
	/**
	 * false, set to true to force the use of native WebSocket if you're having issues with the detection
	 */
	forceNativeWebSocket?: boolean
}

export interface IClientPublishOptions {
	/**
	 * the QoS
	 */
	qos?: QoS
	/**
	 * the retain flag
	 */
	retain?: boolean
	/**
	 * whether or not mark a message as duplicate
	 */
	dup?: boolean
	/*
	 *  MQTT 5.0 properties object
	 */
	properties?: IPublishPacket['properties']
	/**
	 * callback called when message is put into `outgoingStore`
	 */
	cbStorePut?: StorePutCallback
}

export interface IClientReconnectOptions {
	/**
	 * a Store for the incoming packets
	 */
	incomingStore?: Store
	/**
	 * a Store for the outgoing packets
	 */
	outgoingStore?: Store
}
export interface IClientSubscribeProperties {
	/*
	 *  MQTT 5.0 properties object of subscribe
	 * */
	properties?: ISubscribePacket['properties']
}

export interface IClientSubscribeOptions extends IClientSubscribeProperties {
	/**
	 * the QoS
	 */
	qos: QoS
	/*
	 * no local flag
	 * */
	nl?: boolean
	/*
	 * Retain As Published flag
	 * */
	rap?: boolean
	/*
	 * Retain Handling option
	 * */
	rh?: number
}
export interface ISubscriptionRequest extends IClientSubscribeOptions {
	/**
	 *  is a subscribed to topic
	 */
	topic: string
}

export interface ISubscriptionGrant extends Omit<
	ISubscriptionRequest,
	'qos' | 'properties'
> {
	/**
	 *  is the granted qos level on it, may return 128 on error
	 */
	qos: QoS | 128
}

export type ISubscriptionMap = {
	/**
	 * object which has topic names as object keys and as value the options, like {'test1': {qos: 0}, 'test2': {qos: 2}}.
	 */
	[topic: string]: IClientSubscribeOptions
}

export interface IClientUnsubscribeProperties {
	/*
	 *  MQTT 5.0 properties object for unsubscribe
	 * */
	properties?: IUnsubscribePacket['properties']
}

export type { IConnackPacket, IDisconnectPacket, IPublishPacket, Packet }
export type OnConnectCallback = (packet: IConnackPacket) => void
export type OnDisconnectCallback = (packet: IDisconnectPacket) => void
export type ClientSubscribeCallback = (
	err: Error | null,
	granted?: ISubscriptionGrant[],
	packet?: ISubackPacket,
) => void
export type OnMessageCallback = (
	topic: string,
	payload: Buffer,
	packet: IPublishPacket,
) => void
export type OnPacketCallback = (packet: Packet) => void
export type OnCloseCallback = () => void
export type OnErrorCallback = (error: Error | ErrorWithReasonCode) => void
export type PacketCallback = (
	error?: Error | ErrorWithReasonCode,
	packet?: Packet,
) => any
export type CloseCallback = (error?: Error) => void

export interface MqttClientEventCallbacks {
	connect: OnConnectCallback
	message: OnMessageCallback
	packetsend: OnPacketCallback
	packetreceive: OnPacketCallback
	disconnect: OnDisconnectCallback
	error: OnErrorCallback
	close: OnCloseCallback
	end: VoidCallback
	reconnect: VoidCallback
	offline: VoidCallback
	outgoingEmpty: VoidCallback
}

/**
 * MqttClient constructor
 *
 * @param {Stream} stream - stream
 * @param {Object} [options] - connection options
 * (see Connection#connect)
 */
export default class MqttClient extends TypedEventEmitter<MqttClientEventCallbacks> {
	public static VERSION = MQTTJS_VERSION

	/** Public fields */

	/** It's true when client is connected to broker */
	public connected: boolean

	public disconnecting: boolean

	public disconnected: boolean

	public reconnecting: boolean

	public incomingStore: IStore

	public outgoingStore: IStore

	public options: IClientOptions

	public queueQoSZero: boolean

	public _reconnectCount: number

	public log: (...args: any[]) => void

	public messageIdProvider: IMessageIdProvider

	public outgoing: Record<
		number,
		{
			volatile: boolean
			/**
			 * The request this message id is pending on. `outgoing` is keyed by
			 * message id alone, so this is what lets `handleAck` tell an ack
			 * that answers the request from one that merely carries its id.
			 */
			cmd: PendingCommand
			cb: (err: Error, packet?: Packet) => void
			/** A PUBLISH not written on any connection yet, even if stored with DUP 1 */
			neverSent?: boolean
			/** Its session is lost: the store is deleting it, so no replay may send it */
			dropped?: boolean
		}
	>

	public messageIdToTopic: Record<number, string[]>

	public noop: (error?: any) => void

	public keepaliveManager: KeepaliveManager

	/**
	 * The connection to the Broker. In browsers env this also have `socket` property
	 * set to the `WebSocket` instance.
	 */
	public stream: IStream

	public queue: { packet: Packet; cb: PacketCallback }[]

	/* Private fields */

	/** Function used to build the stream */
	private streamBuilder: StreamBuilder

	private _resubscribeTopics: ISubscriptionMap

	private connackTimer: NodeJS.Timeout

	private reconnectTimer: NodeJS.Timeout

	private _storeProcessing: boolean

	/** keep a reference of packets that have been successfully processed from outgoing store  */
	private _packetIdsDuringStoreProcessing: Record<number, boolean>

	private _storeProcessingQueue: {
		invoke: () => any
		cbStorePut?: DoneCallback
		callback: GenericCallback<any>
	}[]

	/** Callbacks waiting for `stream` to drain, see `_onceDrained` */
	private _drainWaiters:
		| { stream: IStream; callbacks: DoneCallback[] }
		| undefined

	private _firstConnection: boolean

	private topicAliasRecv: TopicAliasRecv

	private topicAliasSend: TopicAliasSend

	/**
	 * Message ids of the inbound QoS 2 PUBLISH packets held in `incomingStore`.
	 * It is kept on every protocol version, because it is what tells us which
	 * store entries belong to a session the broker did not resume; on MQTT 5 it
	 * additionally enforces the Receive Maximum this client advertised. It
	 * shares the store's lifetime: an id is added with the store entry and
	 * dropped with it, so the quota really does bound the store. Resetting it
	 * per network connection instead would let a broker drop the socket to clear
	 * the counter while its entries stay behind (GHSA-h8jm-hm87-fqw3).
	 *
	 * It is cleared where `incomingStore` is replaced or closed, and together
	 * with the entries it tracks when the broker does not resume the session
	 * (see `_discardIncomingQoS2State`). It can still undercount a
	 * caller-supplied store that survives `close()` already holding entries.
	 * That is bounded by what was persisted, not by anything a broker can do on
	 * this connection.
	 */
	private _incomingQoS2Ids: Set<number>

	/** `properties.receiveMaximum`, validated and latched at construction */
	private _receiveMaximum: number

	private _deferredReconnect: () => void

	/**
	 * The packet pump `connect()` created last. A handler reaches its own pump
	 * through the arguments it was called with, and compares it against this
	 * one to tell whether the connection its packet came from is still the
	 * live connection.
	 */
	private _currentPump: PacketPump

	/**
	 * True once a CONNACK has been handled on the current network connection,
	 * accepted or refused. [MQTT-3.2.0-2] allows only one per connection.
	 * Reset in `connect()`, which runs once per network connection.
	 */
	private connackReceived: boolean

	/**
	 * Streams that have emitted 'close', which `_cleanUp` must not wait for.
	 * `destroyed` cannot tell: Node streams set it before 'close' is emitted,
	 * and the `wx` stream only after.
	 */
	private _closedStreams = new WeakSet<IStream>()

	/**
	 * Set while a refused CONNACK is torn down, so neither `_cleanUp` nor the
	 * `close` handler arms a retry: closing the socket must not by itself
	 * retry a connection the broker actively denied. `handleConnack` arms the
	 * retry itself when `reconnectOnConnackError` is on. Reset in `connect()`,
	 * so an explicit `reconnect()` still works.
	 */
	private reconnectSuppressed: boolean

	/**
	 * The Authentication Method sent in this connection's CONNECT, latched when
	 * the packet is written. MQTT-4.12.0-3 requires every AUTH of the exchange
	 * to carry the same one, and `options` can be mutated while it is running.
	 */
	private _authenticationMethod: string

	private connackPacket: IConnackPacket

	private _serverProperties: IConnackPacket['properties']

	public static defaultId() {
		return `mqttjs_${Math.random().toString(16).substr(2, 8)}`
	}

	constructor(streamBuilder: StreamBuilder, options: IClientOptions) {
		super()

		this.options = options || {}

		// Defaults
		for (const k in defaultConnectOptions) {
			if (typeof this.options[k] === 'undefined') {
				this.options[k] = defaultConnectOptions[k]
			} else {
				this.options[k] = options[k]
			}
		}

		this.log = this.options.log || _debug('mqttjs:client')
		this.noop = this._noop.bind(this)

		this.log('MqttClient :: version:', MqttClient.VERSION)

		if (isWebWorker) {
			this.log('MqttClient :: environment', 'webworker')
		} else {
			this.log(
				'MqttClient :: environment',
				isBrowser ? 'browser' : 'node',
			)
		}

		this.log('MqttClient :: options.protocol', options.protocol)
		this.log(
			'MqttClient :: options.protocolVersion',
			options.protocolVersion,
		)
		this.log('MqttClient :: options.username', options.username)
		this.log('MqttClient :: options.keepalive', options.keepalive)
		this.log(
			'MqttClient :: options.reconnectPeriod',
			options.reconnectPeriod,
		)
		this.log(
			'MqttClient :: options.rejectUnauthorized',
			options.rejectUnauthorized,
		)
		this.log(
			'MqttClient :: options.properties.topicAliasMaximum',
			options.properties
				? options.properties.topicAliasMaximum
				: undefined,
		)

		this.options.clientId =
			typeof options.clientId === 'string'
				? options.clientId
				: MqttClient.defaultId()

		this.log('MqttClient :: clientId', this.options.clientId)

		this.options.customHandleAcks =
			options.protocolVersion === 5 && options.customHandleAcks
				? options.customHandleAcks
				: (...args) => {
						args[3](null, 0)
					}

		// Disable pre-generated write cache if requested. Will allocate buffers on-the-fly instead. WARNING: This can affect write performance
		if (!this.options.writeCache) {
			mqttPacket.writeToStream.cacheNumbers = false
		}

		this.streamBuilder = streamBuilder

		this.messageIdProvider =
			typeof this.options.messageIdProvider === 'undefined'
				? new DefaultMessageIdProvider()
				: this.options.messageIdProvider

		// Inflight message storages
		this.outgoingStore = options.outgoingStore || new Store()
		this.incomingStore = options.incomingStore || new Store()

		// Inbound QoS 2 message ids held in `incomingStore`, for MQTT 5 Receive
		// Maximum accounting
		this._incomingQoS2Ids = new Set()

		// Latch the quota now: reading it per packet would let a caller mutating
		// `options` disable the check, and `receiveMaximum: 0` (rejects every
		// QoS 2 message) or a non-number (comparisons against NaN are always
		// false) would break it outright.
		this._receiveMaximum = MAX_RECEIVE_MAXIMUM
		const receiveMaximum = options.properties?.receiveMaximum
		if (receiveMaximum !== undefined) {
			if (
				Number.isInteger(receiveMaximum) &&
				receiveMaximum >= 1 &&
				receiveMaximum <= MAX_RECEIVE_MAXIMUM
			) {
				this._receiveMaximum = receiveMaximum
			} else {
				this.log(
					'MqttClient :: options.properties.receiveMaximum %o is not an integer between 1 and %d, enforcing and advertising %d instead',
					receiveMaximum,
					MAX_RECEIVE_MAXIMUM,
					MAX_RECEIVE_MAXIMUM,
				)
			}
		}

		// Should QoS zero messages be queued when the connection is broken?
		this.queueQoSZero =
			options.queueQoSZero === undefined ? true : options.queueQoSZero

		// map of subscribed topics to support reconnection. Null prototype so
		// topics like `__proto__` and `constructor` are plain keys
		this._resubscribeTopics = Object.create(null)

		// map of a subscribe messageId and a topic
		this.messageIdToTopic = {}

		// Keepalive manager, setup in _setupKeepaliveManager
		this.keepaliveManager = null
		// Is the client connected?
		this.connected = false
		// Are we disconnecting?
		this.disconnecting = false
		// Are we reconnecting?
		this.reconnecting = false
		// Packet queue
		this.queue = []
		// connack timer
		this.connackTimer = null
		// No CONNACK seen yet on this network connection
		this.connackReceived = false
		// No refused CONNACK has disarmed the retry
		this.reconnectSuppressed = false
		// Reconnect timer
		this.reconnectTimer = null
		// Is processing store?
		this._storeProcessing = false
		// Packet Ids are put into the store during store processing
		this._packetIdsDuringStoreProcessing = {}
		// Store processing queue
		this._storeProcessingQueue = []

		// Inflight callbacks
		this.outgoing = {}

		// True if connection is first time.
		this._firstConnection = true

		if (options.properties && options.properties.topicAliasMaximum > 0) {
			if (options.properties.topicAliasMaximum > 0xffff) {
				this.log(
					'MqttClient :: options.properties.topicAliasMaximum is out of range',
				)
			} else {
				this.topicAliasRecv = new TopicAliasRecv(
					options.properties.topicAliasMaximum,
				)
			}
		}

		// Send queued packets
		this.on('connect', () => {
			const { queue } = this

			// a callback that runs synchronously sets `pending` and lets the
			// loop below send the next entry, so a long queue can't overflow the stack
			let delivering = false
			let pending = false
			const deliver = () => {
				pending = true
				if (delivering) return
				delivering = true
				try {
					while (pending) {
						pending = false
						deliverNext()
					}
				} finally {
					delivering = false
				}
			}

			const deliverNext = () => {
				const entry = queue.shift()
				this.log('deliver :: entry %o', entry)
				let packet = null

				if (!entry) {
					this._resubscribe()
					return
				}

				packet = entry.packet
				this.log('deliver :: call _sendPacket for %o', packet)
				let send = true
				if (packet.messageId && packet.messageId !== 0) {
					if (!this.messageIdProvider.register(packet.messageId)) {
						send = false
					}
				}
				if (send) {
					this._sendPacket(packet, (err) => {
						if (entry.cb) {
							entry.cb(err)
						}
						// the connection dropped: the next `connect` flushes the rest
						if (!this.connected) return
						deliver()
					})
				} else {
					this.log(
						'messageId: %d has already used. The message is skipped and removed.',
						packet.messageId,
					)
					deliver()
				}
			}

			this.log('connect :: sending queued packets')
			deliver()
		})

		this.on('close', () => {
			this.log('close :: connected set to `false`')
			this.connected = false

			this.log('close :: clearing connackTimer')
			clearTimeout(this.connackTimer)

			this._destroyKeepaliveManager()

			// the broker properties describe the connection that just went
			// away, they must not leak into the next one
			this._serverProperties = undefined

			if (this.topicAliasRecv) {
				this.topicAliasRecv.clear()
			}

			this.log('close :: calling _setupReconnect')
			this._setupReconnect()
		})

		if (!this.options.manualConnect) {
			this.log('MqttClient :: setting up stream')
			this.connect()
		}
	}

	/**
	 * @param packet the packet received by the broker
	 * @return the auth packet to be returned to the broker
	 * @api public
	 */
	public handleAuth(packet: IAuthPacket, callback: PacketCallback) {
		callback()
	}

	/**
	 * Handle messages with backpressure support, one at a time.
	 * Override at will.
	 *
	 * @param Packet packet the packet
	 * @param Function callback call when finished
	 * @api public
	 */
	public handleMessage(packet: IPublishPacket, callback: DoneCallback) {
		callback()
	}

	/**
	 * _nextId
	 * Skips ids that are still in flight [MQTT-2.2.1-3]: a provider such as
	 * the default one does not track which ids are in use.
	 * @return unsigned int, or null when every id is in flight
	 */
	private _nextId(): number | null {
		const skipped: number[] = []
		let id: number | null = null
		for (let attempt = 0; attempt < 65535; attempt++) {
			const candidate = this.messageIdProvider.allocate()
			if (candidate === null || !this.outgoing[candidate]) {
				id = candidate
				break
			}
			skipped.push(candidate)
		}
		// a tracking provider marked them used; left marked, the store replay
		// cannot register them and drops those packets
		for (const skippedId of skipped) {
			this.messageIdProvider.deallocate(skippedId)
		}
		return id
	}

	/**
	 * getLastMessageId
	 * @return unsigned int
	 */
	public getLastMessageId() {
		return this.messageIdProvider.getLastAllocated()
	}

	/**
	 * Records an inbound QoS 2 PUBLISH about to be put in `incomingStore`, and
	 * on MQTT 5 takes a Receive Maximum slot for it. A re-delivery of an id
	 * already in flight reuses its entry, so only distinct ids count against
	 * the quota.
	 *
	 * The bookkeeping is not version specific even though the quota is. The id
	 * set is also what `_discardIncomingQoS2State` walks to purge the store for
	 * a session the broker did not resume, and skipping it on 3.1/3.1.1 left
	 * that store entry behind for the client's lifetime: a later session could
	 * send a PUBREL with the same id and the client would deliver the previous
	 * session's message (GHSA-h8jm-hm87-fqw3).
	 *
	 * @returns `false` when the quota is exceeded and the connection is going down
	 */
	private _trackIncomingQoS2Publish(
		messageId: number,
		done: DoneCallback,
		pump?: PacketPump,
	): boolean {
		if (this._incomingQoS2Ids.has(messageId)) {
			return true
		}

		// Receive Maximum is an MQTT 5 negotiation. 3.1 and 3.1.1 have no such
		// limit to enforce, so there is nothing to reject there.
		if (
			this.options.protocolVersion === 5 &&
			this._incomingQoS2Ids.size >= this._receiveMaximum
		) {
			this.log(
				'_trackIncomingQoS2Publish :: inbound QoS 2 messages exceeded receiveMaximum %d',
				this._receiveMaximum,
			)
			// Order matters on all three steps:
			//
			// - the rest of the chunk is dropped before `_cleanUp`. `_write`
			//   parses the whole TCP chunk into the pump's queue before the
			//   first packet is handled, so without this the pump would keep
			//   running the packets of a broker we just declared in violation
			//   against a destroyed stream. It has to happen before `_cleanUp`
			//   too: `_cleanUp` synchronously emits `offline` and flushes user
			//   publish callbacks, and any of those re-entering `connect()`
			//   would replace the client's current pump with the new
			//   connection's, emptying the new queue while the old one pumps on.
			//   The handler carries its own pump, so it cannot reach across.
			// - `_cleanUp` runs before the `emit`. A directly constructed
			//   `MqttClient` has no default `error` listener (only
			//   `mqtt.connect()` attaches one), and an application listener may
			//   throw; either way the throw would skip the teardown and wedge
			//   the pump.
			// - `done` must still be called. It is the pump callback, and with
			//   the queue emptied it just completes the pending `_write`
			//   instead of pumping more packets. Skipping it strands that write
			//   callback. Both the queue and the callback are scoped to one
			//   `connect()` call, so neither can reach the connection the
			//   reconnect creates.
			//
			// Tear down but leave reconnect alone: `end()` sets `disconnecting`
			// and clears the reconnect timer, which would hand a hostile broker a
			// permanent kill switch.
			pump?.discardParsedPackets()
			if (!pump || pump.isCurrent()) {
				this._cleanUp(true)
			}
			done()
			this.emit(
				'error',
				new ErrorWithReasonCode(
					// `size` is the count before this PUBLISH; report the count
					// it would have brought the client to, so the numbers read
					// as the excess they are.
					`${ReasonCodes[RECEIVE_MAXIMUM_EXCEEDED]}: ${this._incomingQoS2Ids.size + 1} inbound QoS 2 messages in flight, receiveMaximum is ${this._receiveMaximum}`,
					RECEIVE_MAXIMUM_EXCEEDED,
				),
			)
			return false
		}

		this._incomingQoS2Ids.add(messageId)
		return true
	}

	/** Releases the slot taken above, once the store entry is gone. */
	private _releaseIncomingQoS2Publish(messageId: number): void {
		this._incomingQoS2Ids.delete(messageId)
	}

	/**
	 * Drops the inbound QoS 2 messages kept for a session the broker did not
	 * resume, store entries and Receive Maximum slots together.
	 *
	 * Their PUBRELs are never coming: the broker threw the session away, so
	 * MQTT-4.1.0-1 has us throw ours away too. Keeping them would pin both the
	 * entries and their slots for the client's lifetime, and once the slots run
	 * out every further inbound QoS 2 PUBLISH tears the connection down
	 * (GHSA-h8jm-hm87-fqw3).
	 */
	private _discardIncomingQoS2State(): void {
		if (this._incomingQoS2Ids.size === 0) {
			return
		}

		this.log(
			'_discardIncomingQoS2State :: session not resumed, dropping %d inbound QoS 2 message(s)',
			this._incomingQoS2Ids.size,
		)

		for (const messageId of this._incomingQoS2Ids) {
			this.incomingStore.del({ messageId }, this.noop)
		}
		this._incomingQoS2Ids.clear()
	}

	/**
	 * Setup the event handlers in the inner stream, sends `connect` and `auth` packets
	 */
	public connect() {
		const writable = new Writable()
		const parser = mqttPacket.parser(this.options)

		let completeParse = null
		const packets = []

		// A single TCP chunk is parsed in full before the first packet is
		// handled, so a handler that tears the connection down has to throw the
		// rest of the chunk away: handling it would run packets of a broker we
		// just declared in violation against an already destroyed stream.
		//
		// Both the queue and the client's current connection are things a
		// handler must be able to ask about *its own* connection, so they are
		// scoped to this `connect()` call and travel to the handlers rather
		// than being read back off the client: a handler can resume long after
		// the connection it belongs to is gone.
		const pump: PacketPump = {
			discardParsedPackets: () => {
				packets.length = 0
			},
			isCurrent: () => this._currentPump === pump,
		}
		this._currentPump = pump

		// A new network connection, so the broker may send one CONNACK again.
		// This runs for both the first connect and every reconnect, and before
		// the stream exists, so no CONNACK can slip in ahead of it.
		this.connackReceived = false
		this.reconnectSuppressed = false

		this.log('connect :: calling method to clear reconnect')
		this._clearReconnect()

		// The old stream's `close` normally clears these, but an explicit
		// `connect()`/`reconnect()` can run before it fires.
		this._serverProperties = undefined
		this.connected = false

		if (this.disconnected && !this.reconnecting) {
			this.incomingStore = this.options.incomingStore || new Store()
			this.outgoingStore = this.options.outgoingStore || new Store()
			this._incomingQoS2Ids.clear()
			this.disconnecting = false
			this.disconnected = false
		}

		this.log(
			'connect :: using streamBuilder provided to client to create stream',
		)
		this.stream = this.streamBuilder(this)

		parser.on('packet', (packet) => {
			this.log('parser :: on packet push to packets array.')
			packets.push(packet)
		})

		const work = () => {
			this.log('work :: getting next packet in queue')

			// Once the client has moved on to a later connection, whatever is
			// still queued here was parsed on a stream that is gone. Handling
			// it would run one connection's packets against another: the
			// CONNACK of a connection that has been replaced still passes the
			// duplicate gate, because `connect()` resets `connackReceived` for
			// the new one, and `_onConnect` would then resubscribe and reset
			// the message id state of a session it never belonged to. Acks for
			// these packets cannot be sent either -- the stream they answer is
			// destroyed. Dropping the queue is the only safe reading of it.
			//
			// A handler that tears its own connection down does not reach here:
			// `_cleanUp` destroys the stream but creates no pump, so this trips
			// only once `connect()` has actually installed a later one.
			if (this._currentPump !== pump) {
				this.log(
					'work :: pump superseded, dropping %d queued packets',
					packets.length,
				)
				packets.length = 0
			}

			const packet = packets.shift()

			if (packet) {
				this.log('work :: packet pulled from queue')
				handlePacket(this, packet, nextTickWork, pump)
			} else {
				this.log('work :: no packets in queue')
				const done = completeParse
				completeParse = null
				this.log('work :: done flag is %s', !!done)
				if (done) done()
			}
		}

		const nextTickWork = () => {
			if (packets.length) {
				nextTick(work)
			} else {
				const done = completeParse
				completeParse = null
				// Same null check as `work` above: this is the callback handed
				// to packet handlers, and a handler can hand it on to user code
				// - `customHandleAcks` and `handleMessage` both take a callback
				// the application invokes. An application that invokes one of
				// them twice reaches here twice, and the second time the
				// pending `_write` is already completed. Absorb it instead of
				// crashing the pump from the inside.
				if (done) done()
			}
		}

		// set on a parser error: chunks already buffered behind a pending
		// handler would otherwise be parsed from a wrong offset
		let parseFailed = false

		writable._write = (buf, enc, done) => {
			if (parseFailed) {
				this.log(
					'writable stream :: dropping chunk after a parser error',
				)
				done()
				return
			}
			completeParse = done
			this.log('writable stream :: parsing buffer')
			parser.parse(buf)
			work()
		}

		const streamErrorHandler = (error) => {
			this.log('streamErrorHandler :: error', error.message)
			// error.code will only be set on NodeJS env, browser don't allow to detect errors on sockets
			// also emitting errors on browsers seems to create issues
			if (error.code) {
				// handle error
				this.log('streamErrorHandler :: emitting error')
				this.emit('error', error)
			} else {
				this.noop(error)
			}
		}

		this.log('connect :: pipe stream to writable stream')
		this.stream.pipe(writable)

		// Suppress connection errors
		this.stream.on('error', streamErrorHandler)

		// Echo stream close
		const { stream } = this
		stream.on('close', () => {
			this.log('(%s)stream :: on close', this.options.clientId)
			this._closedStreams.add(stream)
			this._flushVolatile()
			this.log('stream: emit close to MqttClient')
			this.emit('close')
		})

		// Send a connect packet
		this.log('connect: sending packet `connect`')

		const connectPacket: IConnectPacket = {
			cmd: 'connect',
			protocolId: this.options.protocolId,
			protocolVersion: this.options.protocolVersion,
			clean: this.options.clean,
			clientId: this.options.clientId,
			keepalive: this.options.keepalive,
			username: this.options.username,
			password: this.options.password as Buffer,
			// Shallow copy: everything below writes the values this client will
			// actually use, and writing them into `this.options.properties` would
			// mutate the object the caller passed in.
			properties: this.options.properties
				? { ...this.options.properties }
				: undefined,
		}

		if (connectPacket.properties?.receiveMaximum !== undefined) {
			// Advertise the quota that is enforced, not the one that was asked
			// for. They differ when the option failed validation, and a rejected
			// `receiveMaximum: 0` on the wire is itself a protocol error
			// (MQTT 5 §3.2.2.3.3) that the broker would blame us for.
			connectPacket.properties.receiveMaximum = this._receiveMaximum
		}

		if (this.options.will) {
			connectPacket.will = {
				...this.options.will,
				payload: this.options.will?.payload as Buffer,
			}
		}

		if (this.topicAliasRecv) {
			if (!connectPacket.properties) {
				connectPacket.properties = {}
			}
			if (this.topicAliasRecv) {
				connectPacket.properties.topicAliasMaximum =
					this.topicAliasRecv.max
			}
		}
		this._authenticationMethod =
			connectPacket.properties?.authenticationMethod

		// per attempt: `transformWsUrl` may change the options before a reconnect
		const overlong = this._overlongConnectField(connectPacket)
		if (overlong) {
			this.log('connect :: refused, %s is too long', overlong)
			this._cleanUp(true)
			// deferred: the first connect() runs inside the constructor
			nextTick(() =>
				this.emit('error', overlongError('Connect', overlong)),
			)
			return this
		}

		// an encoder refusal is permanent: a retry would send the same CONNECT
		try {
			mqttPacket.generate(connectPacket, this.options)
		} catch (err) {
			this.log('connect :: refused, %s', err.message)
			this._stopReconnecting()
			this._cleanUp(true)
			// deferred: the first connect() runs inside the constructor
			nextTick(() => this.emit('error', err))
			return this
		}

		// avoid message queue
		this._writePacket(connectPacket)

		parser.on('error', (err) => {
			parseFailed = true
			this._onParserError(err, pump)
		})

		// auth
		if (this.options.properties) {
			if (
				!this.options.properties.authenticationMethod &&
				this.options.properties.authenticationData
			) {
				this.end(() =>
					this.emit(
						'error',
						new Error('Packet has no Authentication Method'),
					),
				)
				return this
			}
			if (
				this.options.properties.authenticationMethod &&
				this.options.authPacket &&
				typeof this.options.authPacket === 'object'
			) {
				const authPacket: IAuthPacket = {
					cmd: 'auth',
					reasonCode: 0,
					...this.options.authPacket,
				}
				this._writePacket(authPacket)
			}
		}

		// many drain listeners are needed for qos 1 callbacks if the connection is intermittent
		this.stream.setMaxListeners(1000)

		clearTimeout(this.connackTimer)
		this.connackTimer = setTimeout(
			() => this._onConnackTimeout(),
			this.options.connectTimeout,
		)

		return this
	}

	/**
	 * A malformed packet leaves the parser at an unknown offset: close the
	 * connection ([MQTT-4.8.0-1], MQTT 5 §4.13.1) in the same order as the
	 * oversized-packet path in `handlers/index.ts`.
	 * @api private
	 */
	private _onParserError(err: Error, pump: PacketPump) {
		pump.discardParsedPackets()
		if (pump.isCurrent()) {
			this.log(
				'_onParserError :: malformed packet, closing: %s',
				err.message,
			)
			// not after `end()`: no packet may follow its DISCONNECT, and
			// `disconnecting` is set before `stream.end()` runs
			if (
				this.options.protocolVersion === 5 &&
				!this.disconnecting &&
				this.stream.writable
			) {
				this._writePacket({
					cmd: 'disconnect',
					reasonCode: MALFORMED_PACKET,
				})
				// `writeToStream` corks until the next tick, once per packet,
				// and `_cleanUp` destroys the stream before that: flush now
				do {
					this.stream.uncork()
				} while (this.stream.writableCorked > 0)
			}
			this._cleanUp(true)
		} else {
			this.log('_onParserError :: stale connection: %s', err.message)
		}
		this.emit(
			'error',
			new ErrorWithReasonCode(
				`${ReasonCodes[MALFORMED_PACKET]}: ${err.message}`,
				MALFORMED_PACKET,
			),
		)
	}

	/**
	 * The broker accepted the network connection but never answered the
	 * CONNECT. Named rather than inlined in the timer so it can be driven
	 * from a test on the caller's own stack.
	 * @api private
	 */
	private _onConnackTimeout() {
		this.log('!!connectTimeout hit!! Calling _cleanUp with force `true`')
		// Tear down before emitting, the same order as the CONNACK handlers.
		// `emit('error')` throws synchronously when nothing is listening --
		// `mqtt.connect()` attaches a no-op listener but a directly constructed
		// `MqttClient` has none -- and an application handler may throw too.
		// Either way the teardown would be skipped, and this timer has already
		// fired: the socket would stay open with the keepalive manager alive
		// and no reconnect ever armed, wedged for good by a broker that simply
		// never answers the CONNECT.
		this._cleanUp(true)
		this.emit('error', new Error('connack timeout'))
	}

	/**
	 * publish - publish <message> to <topic>
	 *
	 * @param {String} topic - topic to publish to
	 * @param {String, Buffer} message - message to publish
	 * @param {Object} [opts] - publish options, includes:
	 *    {Number} qos - qos level to publish on
	 *    {Boolean} retain - whether or not to retain the message
	 *    {Boolean} dup - whether or not mark a message as duplicate
	 *    {Function} cbStorePut - function(){} called when message is put into `outgoingStore`
	 * @param {Function} [callback] - function(err){}
	 *    called when publish succeeds or fails
	 * @returns {MqttClient} this - for chaining
	 * @api public
	 *
	 * @example client.publish('topic', 'message');
	 * @example
	 *     client.publish('topic', 'message', {qos: 1, retain: true, dup: true});
	 * @example client.publish('topic', 'message', console.log);
	 */
	public publish(topic: string, message: string | Buffer): MqttClient
	public publish(
		topic: string,
		message: string | Buffer,
		callback?: PacketCallback,
	): MqttClient
	public publish(
		topic: string,
		message: string | Buffer,
		opts?: IClientPublishOptions,
		callback?: PacketCallback,
	): MqttClient
	public publish(
		topic: string,
		message: string | Buffer,
		opts?: IClientPublishOptions | DoneCallback,
		callback?: PacketCallback,
	): MqttClient {
		this.log('publish :: message `%s` to topic `%s`', message, topic)
		const { options } = this

		// .publish(topic, payload, cb);
		if (typeof opts === 'function') {
			callback = opts as DoneCallback
			opts = null
		}

		opts = opts || {}

		// default opts
		const defaultOpts: IClientPublishOptions = {
			qos: 0,
			retain: false,
			dup: false,
		}
		opts = { ...defaultOpts, ...opts }

		const { qos, retain, dup, properties, cbStorePut } = opts

		if (this._checkDisconnecting(callback)) {
			return this
		}

		const publishProc = () => {
			let messageId = 0
			if (qos === 1 || qos === 2) {
				messageId = this._nextId()
				if (messageId === null) {
					this.log('No messageId left')
					return false
				}
			}
			const packet: IPublishPacket = {
				cmd: 'publish',
				topic,
				payload: message,
				qos,
				retain,
				messageId,
				// [MQTT-3.3.1-2]: the DUP flag must be 0 in a QoS 0 PUBLISH.
				dup: qos === 1 || qos === 2 ? dup : false,
			}

			if (options.protocolVersion === 5) {
				packet.properties = properties
			}

			this.log('publish :: qos', qos)
			switch (qos) {
				case 1:
				case 2:
					// Add to callbacks
					this.outgoing[packet.messageId] = {
						volatile: false,
						cmd: 'publish',
						neverSent: true,
						cb: callback || this.noop,
					}
					this.log('MqttClient:publish: packet cmd: %s', packet.cmd)
					this._sendPacket(packet, undefined, cbStorePut)
					break
				default:
					this.log('MqttClient:publish: packet cmd: %s', packet.cmd)
					this._sendPacket(packet, callback, cbStorePut)
					break
			}
			return true
		}

		if (
			this._storeProcessing ||
			this._storeProcessingQueue.length > 0 ||
			!publishProc()
		) {
			this._storeProcessingQueue.push({
				invoke: publishProc,
				cbStorePut: opts.cbStorePut,
				callback,
			})
		}

		return this
	}

	public publishAsync(
		topic: string,
		message: string | Buffer,
	): Promise<Packet | undefined>
	public publishAsync(
		topic: string,
		message: string | Buffer,
		opts?: IClientPublishOptions,
	): Promise<Packet | undefined>
	public publishAsync(
		topic: string,
		message: string | Buffer,
		opts?: IClientPublishOptions,
	): Promise<Packet | undefined> {
		return new Promise((resolve, reject) => {
			this.publish(topic, message, opts, (err, packet) => {
				if (err) {
					reject(err)
				} else {
					resolve(packet)
				}
			})
		})
	}

	/**
	 * subscribe - subscribe to <topic>
	 *
	 * @param {String, Array, Object} topic - topic(s) to subscribe to, supports objects in the form {'topic': qos}
	 * @param {Object} [opts] - optional subscription options, includes:
	 *    {Number} qos - subscribe qos level
	 * @param {Function} [callback] - function(err, granted){} where:
	 *    {Error} err - subscription error, if any
	 *    {Array} granted - array of {topic: 't', qos: 0}
	 * @returns {MqttClient} this - for chaining
	 * @api public
	 * @example client.subscribe('topic');
	 * @example client.subscribe('topic', {qos: 1});
	 * @example client.subscribe({'topic': {qos: 0}, 'topic2': {qos: 1}}, console.log);
	 * @example client.subscribe('topic', console.log);
	 */
	public subscribe(
		topicObject: string | string[] | ISubscriptionMap,
	): MqttClient
	public subscribe(
		topicObject: string | string[] | ISubscriptionMap,
		callback?: ClientSubscribeCallback,
	): MqttClient
	public subscribe(
		topicObject: string | string[] | ISubscriptionMap,
		opts?: IClientSubscribeOptions | IClientSubscribeProperties,
	): MqttClient
	public subscribe(
		topicObject: string | string[] | ISubscriptionMap,
		opts?: IClientSubscribeOptions | IClientSubscribeProperties,
		callback?: ClientSubscribeCallback,
	): MqttClient
	public subscribe(
		topicObject: string | string[] | ISubscriptionMap,
		opts?:
			| IClientSubscribeOptions
			| IClientSubscribeProperties
			| ClientSubscribeCallback,
		callback?: ClientSubscribeCallback,
	): MqttClient {
		return this._subscribe(topicObject, false, opts, callback)
	}

	/**
	 * Implementation of {@link subscribe}. `resubscribe` is internal: when true
	 * the already-subscribed check is bypassed so reconnects re-send every topic.
	 */
	private _subscribe(
		topicObject: string | string[] | ISubscriptionMap,
		resubscribe: boolean,
		opts?:
			| IClientSubscribeOptions
			| IClientSubscribeProperties
			| ClientSubscribeCallback,
		callback?: ClientSubscribeCallback,
	): MqttClient {
		const version = this.options.protocolVersion

		if (typeof opts === 'function') {
			callback = opts
		}

		callback = callback || this.noop

		let topicsList = []

		if (typeof topicObject === 'string') {
			topicObject = [topicObject]
			topicsList = topicObject
		} else if (Array.isArray(topicObject)) {
			topicsList = topicObject
		} else if (typeof topicObject === 'object') {
			topicsList = Object.keys(topicObject)
		}

		// validate topics
		const invalidTopic = validations.validateTopics(topicsList)
		if (invalidTopic !== null) {
			setImmediate(callback, new Error(`Invalid topic '${invalidTopic}'`))
			return this
		}

		if (this._checkDisconnecting(callback)) {
			this.log('subscribe: discconecting true')
			return this
		}

		const defaultOpts: Partial<IClientSubscribeOptions> = {
			qos: 0,
		}

		if (version === 5) {
			defaultOpts.nl = false
			defaultOpts.rap = false
			defaultOpts.rh = 0
		}
		opts = { ...defaultOpts, ...opts } as IClientSubscribeOptions

		const { properties } = opts

		// before the topics are kept for resubscribe
		const overlong = this._overlongField(topicsList, properties)
		if (overlong) {
			this.log('subscribe :: refused, %s is too long', overlong)
			setImmediate(callback, overlongError('Subscribe', overlong))
			return this
		}

		const subs: ISubscriptionRequest[] = []

		const parseSub = (
			topic: string,
			subOptions?: IClientSubscribeOptions,
		) => {
			// subOptions is defined only when providing a subs map, use opts otherwise
			subOptions = (subOptions || opts) as IClientSubscribeOptions
			if (
				!Object.prototype.hasOwnProperty.call(
					this._resubscribeTopics,
					topic,
				) ||
				this._resubscribeTopics[topic].qos < subOptions.qos ||
				resubscribe
			) {
				const currentOpts: ISubscription & IClientSubscribeProperties =
					{
						topic,
						qos: subOptions.qos,
					}
				if (version === 5) {
					currentOpts.nl = subOptions.nl
					currentOpts.rap = subOptions.rap
					currentOpts.rh = subOptions.rh
					// use opts.properties
					currentOpts.properties = properties
				}
				this.log(
					'subscribe: pushing topic `%s` and qos `%s` to subs list',
					currentOpts.topic,
					currentOpts.qos,
				)
				subs.push(currentOpts)
			}
		}

		if (Array.isArray(topicObject)) {
			// array of topics
			topicObject.forEach((topic) => {
				this.log('subscribe: array topic %s', topic)
				parseSub(topic)
			})
		} else {
			// object topic --> subOptions (no properties)
			Object.keys(topicObject).forEach((topic) => {
				this.log(
					'subscribe: object topic %s, %o',
					topic,
					topicObject[topic],
				)
				parseSub(topic, topicObject[topic])
			})
		}

		if (!subs.length) {
			callback(null, [])
			return this
		}

		// a subscription map carries its options per topic, so a missing or
		// malformed entry only surfaces here - without this the packet layer
		// gets `qos: undefined` and destroys the connection
		const invalidQos = subs.find(
			(sub) => sub.qos !== 0 && sub.qos !== 1 && sub.qos !== 2,
		)
		if (invalidQos) {
			setImmediate(
				callback,
				new Error(`Invalid qos for topic ${invalidQos.topic}`),
			)
			return this
		}

		// [MQTT-3.8.3-4] No Local on a Shared Subscription is a Protocol Error.
		// parseSub sets nl only on MQTT 5, so this needs no version check.
		const sharedNoLocal = subs.find(
			(sub) => sub.nl && sub.topic.startsWith('$share/'),
		)
		if (sharedNoLocal) {
			setImmediate(
				callback,
				new Error(
					'No Local is not allowed on shared subscription ' +
						sharedNoLocal.topic,
				),
			)
			return this
		}

		const subscribeChunkedSubs = (
			chunkedSubs: ISubscriptionRequest[],
			messageId: number,
		): Promise<ISubackPacket> => {
			const packet: ISubscribePacket = {
				cmd: 'subscribe',
				subscriptions: chunkedSubs,
				// qos: 1,
				// retain: false,
				// dup: false,
				messageId,
			}

			if (properties) {
				packet.properties = properties
			}

			// subscriptions to resubscribe to in case of disconnect
			if (this.options.resubscribe) {
				this.log('subscribe :: resubscribe true')
				const topics = []
				chunkedSubs.forEach((sub) => {
					if (this.options.reconnectPeriod > 0) {
						const topic: IClientSubscribeOptions = { qos: sub.qos }
						if (version === 5) {
							topic.nl = sub.nl || false
							topic.rap = sub.rap || false
							topic.rh = sub.rh || 0
							topic.properties = sub.properties
						}
						this._resubscribeTopics[sub.topic] = topic
						topics.push(sub.topic)
					}
				})
				this.messageIdToTopic[packet.messageId] = topics
			}

			const promise = new Promise<ISubackPacket>((resolve, reject) => {
				this.outgoing[packet.messageId] = {
					volatile: true,
					// `handleAck` will only hand this callback a suback: see
					// `acksForPendingCmd` in `handlers/ack.ts`
					cmd: 'subscribe',
					// an arrow, so the protocol-violation teardown below can
					// reach the client
					cb: (err, packet2: ISubackPacket) => {
						if (err) {
							reject(
								new ErrorWithSubackPacket(err.message, packet2),
							)
							return
						}

						const { granted } = packet2

						// A SUBACK carries exactly one reason code per topic
						// filter sent (MQTT-3.8.4-6, MQTT-3.8.4-5 in 3.1.1), so
						// the count must match. Extra codes used to index past
						// the end of chunkedSubs and throw an uncaught
						// TypeError, missing ones used to leave the unanswered
						// topics reported as granted at the qos asked for,
						// hiding a subscription that never was.
						if (granted.length !== chunkedSubs.length) {
							// Reject before tearing down: `_cleanUp` fails
							// every volatile outgoing entry with "Connection
							// closed", this one included, and the first
							// rejection is the one the caller sees. Losing the
							// race would replace the reason with a symptom.
							reject(
								new ErrorWithSubackPacket(
									`Protocol error: suback granted ${granted.length} reason code(s) for ${chunkedSubs.length} subscription(s)`,
									packet2,
								),
							)
							// A count mismatch is a protocol violation, and
							// 3.1.1 makes closing mandatory: "if either the
							// Server or Client encounters a protocol
							// violation, it MUST close the Network Connection
							// on which it received that Control Packet"
							// [MQTT-4.8.0-1]. MQTT 5 only recommends it
							// (4.13.1), so one teardown satisfies both. Not
							// `end()`: that would clear the reconnect timer and
							// make a broker bug permanent.
							this._cleanUp(true)
							return
						}

						for (
							let grantedI = 0;
							grantedI < granted.length;
							grantedI += 1
						) {
							chunkedSubs[grantedI].qos = granted[grantedI] as QoS
						}

						resolve(packet2)
					},
				}
			})
			this.log('subscribe :: call _sendPacket')
			this._sendPacket(packet)
			return promise
		}

		const subscribeProc = () => {
			const batchSize = this.options.subscribeBatchSize ?? subs.length
			const subscribePromises: Promise<ISubackPacket>[] = []

			for (let i = 0; i < subs.length; i += batchSize) {
				const chunkedSubs = subs.slice(i, i + batchSize)
				const messageId = this._nextId()
				if (messageId === null) {
					this.log('No messageId left')
					return false
				}
				subscribePromises.push(
					subscribeChunkedSubs(chunkedSubs, messageId),
				)
			}
			Promise.all(subscribePromises)
				.then((packets) => {
					callback(null, subs, packets.at(-1))
				})
				.catch((err: ErrorWithSubackPacket) => {
					callback(err, subs, err.packet)
				})

			return true
		}

		if (
			this._storeProcessing ||
			this._storeProcessingQueue.length > 0 ||
			!subscribeProc()
		) {
			this._storeProcessingQueue.push({
				invoke: subscribeProc,
				callback,
			})
		}

		return this
	}

	public subscribeAsync(
		topicObject: string | string[] | ISubscriptionMap,
	): Promise<ISubscriptionGrant[]>
	public subscribeAsync(
		topicObject: string | string[] | ISubscriptionMap,
		opts?: IClientSubscribeOptions | IClientSubscribeProperties,
	): Promise<ISubscriptionGrant[]>
	public subscribeAsync(
		topicObject: string | string[] | ISubscriptionMap,
		opts?: IClientSubscribeOptions | IClientSubscribeProperties,
	): Promise<ISubscriptionGrant[]> {
		return new Promise((resolve, reject) => {
			this.subscribe(topicObject, opts, (err, granted) => {
				if (err) {
					reject(err)
				} else {
					resolve(granted)
				}
			})
		})
	}

	/**
	 * unsubscribe - unsubscribe from topic(s)
	 *
	 * @param {String, Array} topic - topics to unsubscribe from
	 * @param {Object} [opts] - optional subscription options, includes:
	 *    {Object} properties - properties of unsubscribe packet
	 * @param {Function} [callback] - callback fired on unsuback
	 * @returns {MqttClient} this - for chaining
	 * @api public
	 * @example client.unsubscribe('topic');
	 * @example client.unsubscribe('topic', console.log);
	 */
	public unsubscribe(topic: string | string[]): MqttClient
	public unsubscribe(
		topic: string | string[],
		opts?: IClientUnsubscribeProperties,
	): MqttClient
	public unsubscribe(
		topic: string | string[],
		callback?: PacketCallback,
	): MqttClient
	public unsubscribe(
		topic: string | string[],
		opts?: IClientUnsubscribeProperties,
		callback?: PacketCallback,
	): MqttClient
	public unsubscribe(
		topic: string | string[],
		opts?: IClientUnsubscribeProperties | PacketCallback,
		callback?: PacketCallback,
	): MqttClient {
		if (typeof topic === 'string') {
			topic = [topic]
		}

		if (typeof opts === 'function') {
			callback = opts
		}

		callback = callback || this.noop

		const invalidTopic = validations.validateTopics(topic)
		if (invalidTopic !== null) {
			setImmediate(callback, new Error(`Invalid topic '${invalidTopic}'`))
			return this
		}

		// before it is queued for the next connection
		const overlong = this._overlongField(
			topic,
			typeof opts === 'object' ? opts.properties : undefined,
		)
		if (overlong) {
			this.log('unsubscribe :: refused, %s is too long', overlong)
			setImmediate(callback, overlongError('Unsubscribe', overlong))
			return this
		}

		if (this._checkDisconnecting(callback)) {
			return this
		}

		const unsubscribeProc = () => {
			const messageId = this._nextId()
			if (messageId === null) {
				this.log('No messageId left')
				return false
			}
			const packet: IUnsubscribePacket = {
				cmd: 'unsubscribe',
				// qos: 1,
				messageId,
				unsubscriptions: [],
			}

			if (typeof topic === 'string') {
				packet.unsubscriptions = [topic]
			} else if (Array.isArray(topic)) {
				packet.unsubscriptions = topic
			}

			if (this.options.resubscribe) {
				packet.unsubscriptions.forEach((topic2) => {
					delete this._resubscribeTopics[topic2]
				})
			}

			if (typeof opts === 'object' && opts.properties) {
				packet.properties = opts.properties
			}

			this.outgoing[packet.messageId] = {
				volatile: true,
				cmd: 'unsubscribe',
				cb: callback,
			}

			this.log('unsubscribe: call _sendPacket')
			this._sendPacket(packet)

			return true
		}

		if (
			this._storeProcessing ||
			this._storeProcessingQueue.length > 0 ||
			!unsubscribeProc()
		) {
			this._storeProcessingQueue.push({
				invoke: unsubscribeProc,
				callback,
			})
		}

		return this
	}

	public unsubscribeAsync(
		topic: string | string[],
	): Promise<Packet | undefined>
	public unsubscribeAsync(
		topic: string | string[],
		opts?: IClientUnsubscribeProperties,
	): Promise<Packet | undefined>
	public unsubscribeAsync(
		topic: string | string[],
		opts?: IClientUnsubscribeProperties,
	): Promise<Packet | undefined> {
		return new Promise((resolve, reject) => {
			this.unsubscribe(topic, opts, (err, packet) => {
				if (err) {
					reject(err)
				} else {
					resolve(packet)
				}
			})
		})
	}

	/**
	 * end - close connection
	 *
	 * @returns {MqttClient} this - for chaining
	 * @param {Boolean} force - do not wait for all in-flight messages to be acked
	 * @param {Object} opts - added to the disconnect packet
	 * @param {Function} cb - called when the client has been closed, or with an
	 * error when `opts` is refused and the client stays open
	 *
	 * @api public
	 */
	public end(cb?: DoneCallback): MqttClient
	public end(force?: boolean): MqttClient
	public end(opts?: Partial<IDisconnectPacket>, cb?: DoneCallback): MqttClient
	public end(force?: boolean, cb?: DoneCallback): MqttClient
	public end(
		force?: boolean,
		opts?: Partial<IDisconnectPacket>,
		cb?: DoneCallback,
	): MqttClient
	public end(
		force?: boolean | Partial<IDisconnectPacket> | DoneCallback,
		opts?: Partial<IDisconnectPacket> | DoneCallback,
		cb?: DoneCallback,
	): MqttClient {
		this.log('end :: (%s)', this.options.clientId)

		if (force == null || typeof force !== 'boolean') {
			cb = cb || (opts as DoneCallback)
			opts = force as Partial<IDisconnectPacket>
			force = false
		}

		if (typeof opts !== 'object') {
			cb = cb || opts
			opts = null
		}

		this.log('end :: cb? %s', !!cb)

		if (!cb || typeof cb !== 'function') {
			cb = this.noop
		}

		const closeStores = () => {
			// a subscribe or unsubscribe made after the stream closed saw no
			// 'close' event to flush it
			this._flushVolatile()

			// A forced end keeps the publish callers for a later `reconnect()`.
			if (!force) {
				// Settle the publish callers; the packets stay in the outgoing
				// store, which keeps them if it is not clean.
				const publishCallbacks: PacketCallback[] = []
				for (const messageId in this.outgoing) {
					publishCallbacks.push(this.outgoing[messageId].cb)
					delete this.outgoing[messageId]
				}
				this.log(
					'end :: closeStores: settling %d unacked messages',
					publishCallbacks.length,
				)
				for (const callback of publishCallbacks) {
					// unlike `client disconnecting`, the message may still be delivered
					callback(
						new Error(
							'client disconnected before the message was acknowledged',
						),
					)
				}
			}

			this.log('end :: closeStores: closing incoming and outgoing stores')
			this.disconnected = true
			this._incomingQoS2Ids.clear()
			this.incomingStore.close((e1) => {
				this.outgoingStore.close((e2) => {
					this.log('end :: closeStores: emitting end')
					this.emit('end')
					if (cb) {
						const err = e1 || e2
						this.log(
							'end :: closeStores: invoking callback with args',
						)
						cb(err)
					}
				})
			})
			if (this._deferredReconnect) {
				this._deferredReconnect()
			} else if (
				this.options.reconnectPeriod === 0 ||
				this.options.manualConnect
			) {
				this.disconnecting = false
			}
		}

		const finish = () => {
			// defer closesStores of an I/O cycle,
			// just to make sure things are
			// ok for websockets
			this.log(
				'end :: (%s) :: finish :: calling _cleanUp with force %s',
				this.options.clientId,
				force,
			)
			this._cleanUp(
				<boolean>force,
				() => {
					this.log(
						'end :: finish :: calling process.nextTick on closeStores',
					)
					// const boundProcess = nextTick.bind(null, closeStores)
					nextTick(closeStores)
				},
				opts,
			)
		}

		if (this.disconnecting) {
			cb()
			return this
		}

		// only a graceful end() on a live connection sends a DISCONNECT
		const refusal =
			!force &&
			this.connected &&
			this._overlongPropertyError(
				'Disconnect',
				(opts as Partial<IDisconnectPacket>)?.properties,
			)
		if (refusal) {
			this.log('end :: refused, %s', refusal.message)
			if (cb === this.noop) {
				setImmediate(() => this.emit('error', refusal))
			} else {
				setImmediate(cb, refusal)
			}
			return this
		}

		this._clearReconnect()

		this.disconnecting = true

		// acks only arrive on a live connection: without one, waiting for them
		// would never end
		if (!force && this.connected && Object.keys(this.outgoing).length > 0) {
			this.log(
				'end :: (%s) :: waiting for %d acks or the connection to close',
				this.options.clientId,
				Object.keys(this.outgoing).length,
			)
			// whichever fires first cancels the other
			const onOutgoingEmpty = () => {
				this.removeListener('close', onClose)
				// wait 10ms, just to be sure we received all of it
				setTimeout(finish, 10)
			}
			const onClose = () => {
				this.log(
					'end :: connection closed, not waiting for %d acks',
					Object.keys(this.outgoing).length,
				)
				this.removeListener('outgoingEmpty', onOutgoingEmpty)
				finish()
			}
			this.once('outgoingEmpty', onOutgoingEmpty)
			this.once('close', onClose)
		} else {
			this.log(
				'end :: (%s) :: immediately calling finish (connected: %s, unacked: %d)',
				this.options.clientId,
				this.connected,
				Object.keys(this.outgoing).length,
			)
			finish()
		}

		return this
	}

	public endAsync(): Promise<void>
	public endAsync(force?: boolean): Promise<void>
	public endAsync(opts?: Partial<IDisconnectPacket>): Promise<void>
	public endAsync(
		force?: boolean,
		opts?: Partial<IDisconnectPacket>,
	): Promise<void>
	public endAsync(
		force?: boolean | Partial<IDisconnectPacket>,
		opts?: Partial<IDisconnectPacket>,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			this.end(force as boolean, opts, (err) => {
				if (err) {
					reject(err)
				} else {
					resolve()
				}
			})
		})
	}

	/**
	 * removeOutgoingMessage - remove a message in outgoing store
	 * the outgoing callback will be called withe Error('Message removed') if the message is removed
	 *
	 * @param {Number} messageId - messageId to remove message
	 * @returns {MqttClient} this - for chaining
	 * @api public
	 *
	 * @example client.removeOutgoingMessage(client.getLastAllocated());
	 */
	public removeOutgoingMessage(messageId: number): MqttClient {
		if (this.outgoing[messageId]) {
			const { cb } = this.outgoing[messageId]
			this._removeOutgoingAndStoreMessage(messageId, () => {
				cb(new Error('Message removed'))
			})
		}
		return this
	}

	/**
	 * reconnect - connect again using the same options as connect()
	 *
	 * @param {Object} [opts] - optional reconnect options, includes:
	 *    {Store} incomingStore - a store for the incoming packets
	 *    {Store} outgoingStore - a store for the outgoing packets
	 *    if opts is not given, current stores are used
	 * @returns {MqttClient} this - for chaining
	 *
	 * @api public
	 */
	public reconnect(
		opts?: Pick<IClientOptions, 'incomingStore' | 'outgoingStore'>,
	): MqttClient {
		this.log('client reconnect')
		const f = () => {
			if (opts) {
				this.options.incomingStore = opts.incomingStore
				this.options.outgoingStore = opts.outgoingStore
			} else {
				this.options.incomingStore = null
				this.options.outgoingStore = null
			}
			this.incomingStore = this.options.incomingStore || new Store()
			this.outgoingStore = this.options.outgoingStore || new Store()
			this._incomingQoS2Ids.clear()
			this.disconnecting = false
			this.disconnected = false
			this._deferredReconnect = null
			this._reconnect()
		}

		if (this.disconnecting && !this.disconnected) {
			this._deferredReconnect = f
		} else {
			f()
		}
		return this
	}

	/**
	 * PRIVATE METHODS
	 * =====================
	 * */

	/**
	 * Flush all outgoing messages marked as `volatile` in `outgoing` queue. Volatile messages
	 * typically are subscription and unsubscription requests.
	 */
	private _flushVolatile() {
		if (this.outgoing) {
			this.log(
				'_flushVolatile :: deleting volatile messages from the queue and setting their callbacks as error function',
			)
			Object.keys(this.outgoing).forEach((messageId) => {
				if (
					this.outgoing[messageId].volatile &&
					typeof this.outgoing[messageId].cb === 'function'
				) {
					this.outgoing[messageId].cb(new Error('Connection closed'))
					delete this.outgoing[messageId]
				}
			})
		}
	}

	/**
	 * Flush all outgoing messages
	 */
	private _flush() {
		if (this.outgoing) {
			this.log('_flush: queue exists? %b', !!this.outgoing)
			Object.keys(this.outgoing).forEach((messageId) => {
				if (typeof this.outgoing[messageId].cb === 'function') {
					this.outgoing[messageId].cb(new Error('Connection closed'))
					// This is suspicious.  Why do we only delete this if we have a callback?
					// If this is by-design, then adding no as callback would cause this to get deleted unintentionally.
					delete this.outgoing[messageId]
				}
			})
		}
	}

	private _removeTopicAliasAndRecoverTopicName(packet: IPublishPacket) {
		let alias: number | undefined

		if (packet.properties) {
			alias = packet.properties.topicAlias
		}

		let topic = packet.topic.toString()

		this.log(
			'_removeTopicAliasAndRecoverTopicName :: alias %d, topic %o',
			alias,
			topic,
		)

		if (topic.length === 0) {
			// restore topic from alias
			if (typeof alias === 'undefined') {
				return new Error('Unregistered Topic Alias')
			}
			topic = this.topicAliasSend.getTopicByAlias(alias)
			if (typeof topic === 'undefined') {
				return new Error('Unregistered Topic Alias')
			}
			packet.topic = topic
		}
		if (alias) {
			delete packet.properties.topicAlias
		}
	}

	private _checkDisconnecting(callback?: GenericCallback<any>) {
		if (this.disconnecting) {
			if (callback && callback !== this.noop) {
				callback(new Error('client disconnecting'))
			} else {
				this.emit('error', new Error('client disconnecting'))
			}
		}
		return this.disconnecting
	}

	/**
	 * _reconnect - implement reconnection
	 * @api private
	 */
	private _reconnect() {
		this.log('_reconnect: emitting reconnect to client')
		this.emit('reconnect')
		// a 'reconnect' listener may have called end()
		if (this.disconnecting) {
			this.log(
				'_reconnect: end() called from reconnect listener, aborting',
			)
			return
		}
		// a destroyed stream can still report `connected` until its async 'close'
		if (this.connected && !this.stream.destroyed) {
			this.end(() => {
				this.connect()
			})
			this.log('client already connected. disconnecting first.')
		} else {
			this.log('_reconnect: calling connect')
			this.connect()
		}
	}

	/**
	 * _setupReconnect - setup reconnect timer
	 */
	private _setupReconnect() {
		if (
			!this.disconnecting &&
			!this.reconnectSuppressed &&
			!this.reconnectTimer &&
			this.options.reconnectPeriod > 0
		) {
			if (!this.reconnecting) {
				this.log('_setupReconnect :: emit `offline` state')
				this.emit('offline')
				// an 'offline' listener may have called end()
				if (this.disconnecting) {
					this.log('_setupReconnect :: ended while going offline')
					return
				}
				this.log('_setupReconnect :: set `reconnecting` to `true`')
				this.reconnecting = true
			}
			this.log(
				'_setupReconnect :: setting reconnectTimer for %d ms',
				this.options.reconnectPeriod,
			)
			this.reconnectTimer = setInterval(() => {
				this.log('reconnectTimer :: reconnect triggered!')
				this._reconnect()
			}, this.options.reconnectPeriod)
		} else {
			this.log('_setupReconnect :: doing nothing...')
		}
	}

	/** A refusal no retry can fix: arm no reconnect until `connect()`/`reconnect()`. */
	private _stopReconnecting() {
		this.reconnectSuppressed = true
		this.reconnecting = false
	}

	/**
	 * _clearReconnect - clear the reconnect timer
	 */
	private _clearReconnect() {
		this.log('_clearReconnect : clearing reconnect timer')
		if (this.reconnectTimer) {
			clearInterval(this.reconnectTimer)
			this.reconnectTimer = null
		}
	}

	/**
	 * _cleanUp - clean up on connection end
	 * @api private
	 */
	private _cleanUp(forced: boolean, done?: DoneCallback, opts = {}) {
		// read before `destroy()`, which may emit 'close' and call `done` itself
		const streamClosed = this._closedStreams.has(this.stream)

		if (done) {
			this.log('_cleanUp :: done callback provided for on stream close')
			// once: the `wx` stream can emit 'close' twice
			this.stream.once('close', done)
		}

		this.log('_cleanUp :: forced? %s', forced)
		if (forced) {
			if (this.options.reconnectPeriod === 0 && this.options.clean) {
				this._flush()
			}
			this.log(
				'_cleanUp :: (%s) :: destroying stream',
				this.options.clientId,
			)
			this.stream.destroy()
		} else if (!this.connected) {
			// No session to close: `_sendPacket` would only queue the DISCONNECT
			// and leave the socket and its CONNACK timer alive.
			if (streamClosed) {
				// destroying it again would make `wx` emit a second 'close'
				this.log(
					'_cleanUp :: (%s) :: not connected, stream already closed',
					this.options.clientId,
				)
			} else {
				this.log(
					'_cleanUp :: (%s) :: not connected, destroying stream',
					this.options.clientId,
				)
				this.stream.destroy()
			}
		} else {
			const packet: IDisconnectPacket = { cmd: 'disconnect', ...opts }
			this.log(
				'_cleanUp :: (%s) :: call _sendPacket with disconnect packet',
				this.options.clientId,
			)
			this._sendPacket(packet, () => {
				this.log(
					'_cleanUp :: (%s) :: destroying stream',
					this.options.clientId,
				)
				setImmediate(() => {
					this.stream.end(() => {
						this.log(
							'_cleanUp :: (%s) :: stream destroyed',
							this.options.clientId,
						)
						// once stream is closed the 'close' event will fire and that will
						// emit client `close` event and call `done` callback if done is provided
					})
				})
			})
		}

		if (!this.disconnecting && !this.reconnecting) {
			this.log(
				'_cleanUp :: client not disconnecting/reconnecting. Clearing and resetting reconnect.',
			)
			this._clearReconnect()
			this._setupReconnect()
		}

		this._destroyKeepaliveManager()

		if (done && streamClosed) {
			this.log(
				'_cleanUp :: (%s) :: removing stream `done` callback `close` listener',
				this.options.clientId,
			)
			this.stream.removeListener('close', done)
			done()
		}
	}

	private _storeAndSend(
		packet: Packet,
		cb: DoneCallback,
		cbStorePut: DoneCallback,
	) {
		this.log(
			'storeAndSend :: store packet with cmd %s to outgoingStore',
			packet.cmd,
		)
		let storePacket = packet
		let err: Error | undefined
		if (storePacket.cmd === 'publish') {
			// The original packet is for sending.
			// The cloned storePacket is for storing to resend on reconnect.
			// Topic Alias must not be used after disconnected.
			// The stored copy has DUP 1 because it is normally sent right after
			// the put; until then the `outgoing` entry has `neverSent`.
			storePacket = { ...clone(packet), dup: true }
			err = this._removeTopicAliasAndRecoverTopicName(
				storePacket as IPublishPacket,
			)
			if (err) {
				return cb && cb(err)
			}
		}
		const { stream } = this
		const entry = this.outgoing[packet.messageId]
		this.outgoingStore.put(storePacket, (err2) => {
			if (err2) {
				if (packet.cmd === 'publish') {
					this.topicAliasSend?.release(packet)
					this._failPublish(packet, err2, cb, entry)
					return
				}
				return cb && cb(err2)
			}
			cbStorePut()
			// a mapping ends with its connection (MQTT 5 3.3.2.3.4), and the new
			// server has its own limits: send the stored copy, after the CONNACK.
			// A PUBREL must not overtake its PUBLISH in the replay [MQTT-4.3.3-6].
			if (!this.connected || this.stream !== stream) {
				this.log(
					'storeAndSend :: connection changed, %s %d waits for the replay',
					packet.cmd,
					packet.messageId,
				)
				if (packet.cmd === 'publish') {
					this._sendIfReplayMissed(
						storePacket as IPublishPacket,
						entry,
					)
				} else {
					cb()
				}
				return
			}
			if (packet.cmd !== 'publish') {
				this._writePacket(packet, cb)
				return
			}
			this._writeStoredPublish(
				packet,
				storePacket as IPublishPacket,
				entry,
				cb,
			)
		})
	}

	/**
	 * Writes a publish once it is stored, on the connection it was made on.
	 * `storePacket`, its stored copy, has the topic to send if its alias has moved.
	 */
	private _writeStoredPublish(
		packet: IPublishPacket,
		storePacket: IPublishPacket,
		entry: MqttClient['outgoing'][number] | undefined,
		cb: DoneCallback,
	) {
		const { topic, properties } = storePacket
		const aliasMoved = this._aliasMoved(packet, topic.toString())
		const toWrite = aliasMoved ? { ...packet, topic, properties } : packet
		if (aliasMoved) {
			this.log(
				'_writeStoredPublish :: alias %d has moved, sending messageId %d with its topic',
				packet.properties.topicAlias,
				packet.messageId,
			)
		}
		// `_sendPacket` checked neither the size with an automatic alias nor the
		// size with the topic restored
		const checkSize = aliasMoved || this._takesAutomaticAlias(packet)
		const refused =
			(checkSize && this._checkPacketSize(toWrite)) ||
			this._applyTopicAlias(toWrite)
		this.topicAliasSend?.release(packet)
		if (refused) {
			this._failPublish(toWrite, refused, cb, entry)
			return
		}
		if (entry) {
			entry.neverSent = false
		}
		this._writePacket(toWrite, cb)
	}

	/** Whether the app-set alias of a publish was given to another topic during its `put`. */
	private _aliasMoved(packet: IPublishPacket, topic: string) {
		const alias = packet.properties?.topicAlias
		if (!alias || !this.topicAliasSend) {
			return false
		}
		return packet.topic.length === 0
			? this.topicAliasSend.getWrittenTopic(alias) !== topic
			: this.topicAliasSend.getTopicByAlias(alias) !== topic
	}

	/**
	 * Registers or picks the Topic Alias of a publish. With `writeLater`, only
	 * reserves an app-set alias.
	 */
	private _applyTopicAlias(packet: Packet, writeLater = false) {
		if (this.options.protocolVersion === 5) {
			if (packet.cmd === 'publish') {
				let alias: number
				if (packet.properties) {
					alias = packet.properties.topicAlias
				}
				const topic = packet.topic.toString()
				// [MQTT-3.3.2-8]: Topic Alias 0 is never valid
				if (alias === 0) {
					this.log(
						'applyTopicAlias :: error out of range. topic: %s - alias: %d',
						topic,
						alias,
					)
					return new Error('Sending Topic Alias out of range')
				}
				if (this.topicAliasSend) {
					if (alias) {
						if (topic.length !== 0) {
							// register topic alias
							this.log(
								'applyTopicAlias :: %s topic: %s - alias: %d - messageId: %d',
								writeLater ? 'reserve' : 'register',
								topic,
								alias,
								packet.messageId,
							)
							const registered = writeLater
								? this.topicAliasSend.reserve(packet)
								: this.topicAliasSend.putAppSet(topic, alias)
							if (!registered) {
								this.log(
									'applyTopicAlias :: error out of range. topic: %s - alias: %d',
									topic,
									alias,
								)
								return new Error(
									'Sending Topic Alias out of range',
								)
							}
						}
					} else if (topic.length !== 0 && !writeLater) {
						if (this.options.autoAssignTopicAlias) {
							alias = this.topicAliasSend.getAliasByTopic(topic)
							if (alias) {
								packet.topic = ''
								packet.properties = {
									...packet.properties,
									topicAlias: alias,
								}
								this.log(
									'applyTopicAlias :: auto assign(use) topic: %s - alias: %d',
									topic,
									alias,
								)
							} else {
								alias = this.topicAliasSend.getLruAlias()
								this.topicAliasSend.put(topic, alias)
								packet.properties = {
									...packet.properties,
									topicAlias: alias,
								}
								this.log(
									'applyTopicAlias :: auto assign topic: %s - alias: %d',
									topic,
									alias,
								)
							}
						} else if (this.options.autoUseTopicAlias) {
							alias = this.topicAliasSend.getAliasByTopic(topic)
							if (alias) {
								packet.topic = ''
								packet.properties = {
									...packet.properties,
									topicAlias: alias,
								}
								this.log(
									'applyTopicAlias :: auto use topic: %s - alias: %d',
									topic,
									alias,
								)
							}
						}
					}
				} else if (alias) {
					this.log(
						'applyTopicAlias :: error out of range. topic: %s - alias: %d',
						topic,
						alias,
					)
					return new Error('Sending Topic Alias out of range')
				}
			}
		}
	}

	/** Name of the first field that `isOverlong` in the CONNECT or the AUTH sent after it. */
	private _overlongConnectField(packet: IConnectPacket): string | undefined {
		const fields = {
			clientId: packet.clientId,
			username: packet.username,
			password: packet.password,
			'will.topic': packet.will?.topic,
			'will.payload': packet.will?.payload,
		}
		const name = Object.keys(fields).find((key) => isOverlong(fields[key]))
		if (name) {
			return name
		}
		// 3.1 and 3.1.1 do not encode properties
		if (this.options.protocolVersion !== 5) {
			return undefined
		}
		return (
			overlongProperty(packet.properties, 'properties') ||
			overlongProperty(packet.will?.properties, 'will.properties') ||
			// `connect()` sends the AUTH only with an Authentication Method
			(packet.properties?.authenticationMethod &&
				overlongProperty(
					this.options.authPacket?.properties,
					'authPacket.properties',
				))
		)
	}

	private _overlongPropertyError(
		packet: 'Auth' | 'Disconnect',
		properties: Record<string, any> | undefined,
	): Error | undefined {
		const overlong = this._overlongField(undefined, properties)
		return overlong ? overlongError(packet, overlong) : undefined
	}

	/** Name of the first topic or MQTT 5 property that `isOverlong`. */
	private _overlongField(
		topics: unknown,
		properties: Record<string, any> | undefined,
	): string | undefined {
		if (
			Array.isArray(topics) ? topics.some(isOverlong) : isOverlong(topics)
		) {
			return 'topic'
		}
		// 3.1 and 3.1.1 do not encode properties
		return this.options.protocolVersion === 5
			? overlongProperty(properties, 'properties')
			: undefined
	}

	/**
	 * Checks an outgoing PUBLISH: field lengths and wildcards, then for MQTT 5
	 * the server CONNACK limits, except the size (see `_checkPacketSize`). Runs
	 * again when a stored publish is replayed.
	 */
	private _checkOutgoingPublish(packet: Packet): Error | undefined {
		if (packet.cmd !== 'publish') {
			return undefined
		}
		const overlong = this._overlongField(packet.topic, packet.properties)
		if (overlong) {
			return overlongError('Publish', overlong)
		}
		// [MQTT-3.3.2-2]: a Topic Name must not contain wildcards
		const { topic } = packet
		if (
			typeof topic === 'string' &&
			(topic.includes('+') || topic.includes('#'))
		) {
			return new Error(
				'Publish refused: Topic Name must not contain wildcard characters',
			)
		}
		if (this.options.protocolVersion !== 5) {
			return undefined
		}
		// [MQTT-3.3.4-6]
		if (packet.properties?.subscriptionIdentifier !== undefined) {
			return new Error(
				'Publish refused: a client must not send a Subscription Identifier',
			)
		}
		const server = this._serverProperties
		// an offline publish is checked when it is sent after the next CONNACK
		if (!server || !this.connected) {
			return undefined
		}
		// [MQTT-3.2.2-11]
		if (server.maximumQoS !== undefined && packet.qos > server.maximumQoS) {
			return new Error(
				`Publish refused: QoS ${packet.qos} exceeds the server Maximum QoS ${server.maximumQoS}`,
			)
		}
		// [MQTT-3.2.2-14]
		if (packet.retain && server.retainAvailable === false) {
			return new Error(
				'Publish refused: the server does not support retained messages (Retain Available is 0)',
			)
		}
		return undefined
	}

	/** Checks a PUBLISH, as it will be sent, against the server Maximum Packet Size. */
	private _checkPacketSize(packet: IPublishPacket): Error | undefined {
		const server = this._serverProperties
		if (
			this.options.protocolVersion !== 5 ||
			!server?.maximumPacketSize ||
			!this.connected
		) {
			return undefined
		}
		// [MQTT-3.2.2-15]: count exactly only when the bound is over the limit
		if (publishSizeUpperBound(packet) > server.maximumPacketSize) {
			const size = encodedSize(this._publishAsSent(packet), this.options)
			if (size > server.maximumPacketSize) {
				return new Error(
					`Publish refused: packet size ${size} exceeds the server Maximum Packet Size ${server.maximumPacketSize}`,
				)
			}
		}
		return undefined
	}

	/** An alias-only publish written before the publish that sets its alias: sent with the topic. */
	private _withReservedTopic(packet: IPublishPacket): IPublishPacket {
		const alias = packet.properties?.topicAlias
		if (!alias || packet.topic.length !== 0) {
			return packet
		}
		const topic = this.topicAliasSend?.getReservedTopic(alias)
		if (topic === undefined) {
			return packet
		}
		// without the alias: a pending publish can still use its current mapping
		const properties = { ...packet.properties }
		delete properties.topicAlias
		return { ...packet, topic, properties }
	}

	/** Whether `_applyTopicAlias` may give this publish an automatic alias. */
	private _takesAutomaticAlias(packet: IPublishPacket): boolean {
		const { autoAssignTopicAlias, autoUseTopicAlias } = this.options
		return (
			!!this.topicAliasSend &&
			!!(autoAssignTopicAlias || autoUseTopicAlias) &&
			packet.topic.length !== 0 &&
			!packet.properties?.topicAlias
		)
	}

	/** The publish `_applyTopicAlias` will send, without side effects; keep in sync. */
	private _publishAsSent(packet: IPublishPacket): IPublishPacket {
		if (!this._takesAutomaticAlias(packet)) {
			return packet
		}
		const topic = packet.topic.toString()
		const alias = this.topicAliasSend.getAliasByTopic(topic)
		if (alias) {
			return {
				...packet,
				topic: '',
				properties: { ...packet.properties, topicAlias: alias },
			}
		}
		if (!this.options.autoAssignTopicAlias) {
			return packet
		}
		// every alias encodes to 2 bytes, so the value does not change the size
		return {
			...packet,
			properties: { ...packet.properties, topicAlias: 1 },
		}
	}

	/** Lets a graceful `end()` go on once nothing is pending. */
	private _checkOutgoingEmpty() {
		if (this.disconnecting && Object.keys(this.outgoing).length === 0) {
			this.emit('outgoingEmpty')
		}
	}

	/**
	 * Fails a refused publish, freeing its message id and store entry. After a
	 * `put`, `entry` is its `outgoing` entry from before: if it was replaced, the
	 * id belongs to a replay or to another publish.
	 */
	private _failPublish(
		packet: IPublishPacket,
		err: Error,
		cb: DoneCallback,
		entry = packet.qos > 0 ? this.outgoing[packet.messageId] : undefined,
	) {
		this.log(
			'_failPublish :: messageId %d, topic %s: %s',
			packet.messageId,
			packet.topic?.slice(0, 64),
			err.message,
		)
		const { messageId } = packet
		if (!entry) {
			cb(err)
			return
		}
		if (this.outgoing[messageId] !== entry) {
			return
		}
		delete this.outgoing[messageId]
		// the store may not hold the packet yet: its error is not the one to report
		this.outgoingStore.del({ messageId }, () => {
			this.messageIdProvider.deallocate(messageId)
			// async: store replay sends its next publish from this callback
			setImmediate(() => {
				entry.cb(err)
				// `end()` waits for it, as after the last ack (see `handleAck`)
				this._checkOutgoingEmpty()
				this._invokeStoreProcessingQueue()
			})
		})
	}

	private _noop(err?: Error) {
		this.log('noop ::', err)
	}

	/**
	 * Calls `cb` on the next `drain` of the stream, or with an error on `close`:
	 * a destroyed stream never drains. The callbacks share one pair of listeners,
	 * since removing one listener per packet is quadratic.
	 */
	private _onceDrained(cb: DoneCallback) {
		const { stream } = this
		if (this._drainWaiters?.stream === stream) {
			this._drainWaiters.callbacks.push(cb)
			return
		}
		const waiters = { stream, callbacks: [cb] }
		this._drainWaiters = waiters
		const settle = (err?: Error) => {
			stream.removeListener('drain', onDrain)
			stream.removeListener('close', onClose)
			// a callback that writes again waits for the next `drain`
			if (this._drainWaiters === waiters) {
				this._drainWaiters = undefined
			}
			for (const callback of waiters.callbacks) {
				callback(err)
			}
		}
		const onDrain = () => settle()
		const onClose = () => settle(new Error('Connection closed'))
		stream.once('drain', onDrain)
		stream.once('close', onClose)
	}

	/** Writes the packet to stream and emits events */
	private _writePacket(packet: Packet, cb?: DoneCallback) {
		this.log('_writePacket :: packet: %O', packet)
		this.log('_writePacket :: emitting `packetsend`')

		this.emit('packetsend', packet)

		this.log('_writePacket :: writing to stream')
		const result = mqttPacket.writeToStream(
			packet,
			this.stream,
			this.options,
		)
		this.log('_writePacket :: writeToStream result %s', result)
		if (!result && cb && cb !== this.noop) {
			this.log(
				'_writePacket :: handle events on `drain` once through callback.',
			)
			this._onceDrained(cb)
		} else if (cb) {
			this.log('_writePacket :: invoking cb')
			cb()
		}
	}

	/**
	 * _sendPacket - send or queue a packet
	 * @param {Object} packet - packet options
	 * @param {Function} cb - callback when the packet is sent
	 * @param {Function} cbStorePut - called when message is put into outgoingStore
	 * @param {Boolean} noStore - send without put to the store
	 * @api private
	 */
	private _sendPacket(
		packet: Packet,
		cb?: DoneCallback,
		cbStorePut?: DoneCallback,
		noStore?: boolean,
	) {
		this.log('_sendPacket :: (%s) ::  start', this.options.clientId)
		cbStorePut = cbStorePut || this.noop
		cb = cb || this.noop

		// A publish that waits for the store or a connection takes its alias when
		// it is written: a QoS 0 publish written before it must not use a mapping
		// the server does not have yet (MQTT 5 3.3.2.3.4)
		const writeLater =
			packet.cmd === 'publish' &&
			(!this.connected || (packet.qos > 0 && !noStore))
		if (packet.cmd === 'publish' && !writeLater) {
			packet = this._withReservedTopic(packet)
		}
		const checkSizeAtWrite =
			writeLater && this._takesAutomaticAlias(packet as IPublishPacket)
		// check the limits first: a refused packet must not register an alias
		const err =
			this._checkOutgoingPublish(packet) ||
			(packet.cmd === 'publish' &&
				!checkSizeAtWrite &&
				this._checkPacketSize(packet)) ||
			this._applyTopicAlias(packet, writeLater)
		if (err) {
			this._failPublish(packet as IPublishPacket, err, cb)
			return
		}

		if (!this.connected) {
			// allow auth packets to be sent while authenticating with the broker (mqtt5 enhanced auth)
			if (packet.cmd === 'auth') {
				this._writePacket(packet, cb)
				return
			}

			this.log(
				'_sendPacket :: client not connected. Storing packet offline.',
			)
			this._storePacket(packet, cb, cbStorePut)
			return
		}

		// If "noStore" is true, the message is sent without being recorded in the store.
		// Messages that have not received puback or pubcomp remain in the store after disconnection
		// and are resent from the store upon reconnection.
		// For resend upon reconnection, "noStore" is set to true. This is because the message is already stored in the store.
		// This is to avoid interrupting other processes while recording to the store.
		if (noStore) {
			const entry = this.outgoing[packet.messageId]
			if (entry) {
				entry.neverSent = false
			}
			this._writePacket(packet, cb)
			return
		}

		switch (packet.cmd) {
			case 'publish':
				break
			case 'pubrel':
				this._storeAndSend(packet, cb, cbStorePut)
				return
			default:
				this._writePacket(packet, cb)
				return
		}

		switch (packet.qos) {
			case 2:
			case 1:
				this._storeAndSend(packet, cb, cbStorePut)
				break
			/**
			 * no need of case here since it will be caught by default
			 * and jshint comply that before default it must be a break
			 * anyway it will result in -1 evaluation
			 */
			case 0:
			/* falls through */
			default:
				this._writePacket(packet, cb)
				break
		}
		this.log('_sendPacket :: (%s) ::  end', this.options.clientId)
	}

	/**
	 * _storePacket - queue a packet
	 * @param {Object} packet - packet options
	 * @param {Function} cb - callback when the packet is sent
	 * @param {Function} cbStorePut - called when message is put into outgoingStore
	 * @api private
	 */
	private _storePacket(
		packet: Packet,
		cb: DoneCallback,
		cbStorePut: DoneCallback,
	) {
		this.log('_storePacket :: packet: %o', packet)
		this.log('_storePacket :: cb? %s', !!cb)
		cbStorePut = cbStorePut || this.noop

		let storePacket = packet
		if (storePacket.cmd === 'publish') {
			// The original packet is for sending.
			// The cloned storePacket is for storing to resend on reconnect.
			// Topic Alias must not be used after disconnected.
			storePacket = clone(packet)
			const err = this._removeTopicAliasAndRecoverTopicName(
				storePacket as IPublishPacket,
			)
			if (err) {
				return cb && cb(err)
			}
		}

		const qos = (storePacket as IPublishPacket).qos || 0
		// check that the packet is not a qos of 0, or that the command is not a publish
		if ((qos === 0 && this.queueQoSZero) || storePacket.cmd !== 'publish') {
			this.queue.push({ packet: storePacket, cb })
		} else if (qos > 0) {
			const entry = this.outgoing[storePacket.messageId]
			this.outgoingStore.put(storePacket, (err) => {
				if (err) {
					this._failPublish(
						packet as IPublishPacket,
						err,
						this.noop,
						entry,
					)
					return
				}
				cbStorePut()
				this._sendIfReplayMissed(storePacket as IPublishPacket, entry)
			})
		} else if (cb) {
			cb(new Error('No connection to broker'))
		}
	}

	/**
	 * Properties the broker sent in the CONNACK of the current connection, or
	 * `undefined` when there is none. A refused CONNACK counts: `reasonString`
	 * and `serverReference` are only ever sent there. They are read only: they
	 * are kept here per connection and never merged into `options`, which
	 * belongs to the caller.
	 */
	public get serverProperties(): IConnackPacket['properties'] {
		return this._serverProperties
	}

	/**
	 * Effective keepalive (in seconds): the `Server Keep Alive` the broker sent
	 * in the CONNACK that opened the current connection when there is one, the
	 * configured `keepalive` otherwise (so also while the client is not
	 * connected).
	 */
	public get keepalive(): number {
		// Only an accepted CONNACK opens a connection to keep alive. A refused
		// one is still kept in `_serverProperties` - it is where `reasonString`
		// lives - until the `close` that follows the refusal, and `connected`
		// stays false the whole time, so its `serverKeepAlive` must not be
		// reported.
		const serverKeepAlive = this.connected
			? this._serverProperties?.serverKeepAlive
			: undefined
		// the broker value wins, a configured 0 included [MQTT-3.2.2-21]; a
		// `serverKeepAlive` of 0 is the broker declining to set one
		return serverKeepAlive || this.options.keepalive
	}

	/**
	 * _setupKeepaliveManager - setup the keepalive manager
	 */
	private _setupKeepaliveManager() {
		this.log(
			'_setupKeepaliveManager :: keepalive %d (seconds)',
			this.keepalive,
		)

		if (!this.keepaliveManager && this.keepalive) {
			this.keepaliveManager = new KeepaliveManager(
				this,
				this.options.timerVariant,
			)
		}
	}

	private _destroyKeepaliveManager() {
		if (this.keepaliveManager) {
			this.log('_destroyKeepaliveManager :: destroying keepalive manager')
			this.keepaliveManager.destroy()
			this.keepaliveManager = null
		}
	}

	/**
	 * Reschedule the ping interval
	 */
	public reschedulePing(force = false) {
		if (
			this.keepaliveManager &&
			this.keepalive &&
			(force || this.options.reschedulePings)
		) {
			this._reschedulePing()
		}
	}

	/**
	 * Mostly needed for test purposes
	 */
	private _reschedulePing() {
		this.log('_reschedulePing :: rescheduling ping')
		this.keepaliveManager.reschedule()
	}

	public sendPing() {
		this.log('_sendPing :: sending pingreq')
		this._sendPacket({ cmd: 'pingreq' })
	}

	public onKeepaliveTimeout() {
		this.log('onKeepaliveTimeout :: calling _cleanUp with force true')
		// Tear down before emitting: `emit('error')` throws when nothing listens
		// - a directly constructed `MqttClient` has no listener, only
		// `mqtt.connect()` attaches one - and an application handler can throw
		// too. Either one used to skip the teardown, leaving the socket of a
		// broker that simply went silent open with no reconnect armed.
		this._cleanUp(true)
		this.emit('error', new Error('Keepalive timeout'))
	}

	/**
	 * _resubscribe
	 * @api private
	 */
	private _resubscribe() {
		this.log('_resubscribe')
		const _resubscribeTopicsKeys = Object.keys(this._resubscribeTopics)
		if (
			!this._firstConnection &&
			// Only resubscribe in case of clean connection or if the server does not have a stored session.
			// The Session Present flag is available since v3.1.1
			// https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html#_Toc385349254
			(this.options.clean ||
				(this.options.protocolVersion >= 4 &&
					!this.connackPacket.sessionPresent)) &&
			_resubscribeTopicsKeys.length > 0
		) {
			if (this.options.resubscribe) {
				if (this.options.protocolVersion === 5) {
					this.log('_resubscribe: protocolVersion 5')
					for (
						let topicI = 0;
						topicI < _resubscribeTopicsKeys.length;
						topicI++
					) {
						const resubscribeTopic: ISubscriptionMap =
							Object.create(null)
						resubscribeTopic[_resubscribeTopicsKeys[topicI]] =
							this._resubscribeTopics[
								_resubscribeTopicsKeys[topicI]
							]
						this._subscribe(resubscribeTopic, true, {
							properties:
								resubscribeTopic[_resubscribeTopicsKeys[topicI]]
									.properties,
						})
					}
				} else {
					this._subscribe(this._resubscribeTopics, true)
				}
			} else {
				this._resubscribeTopics = Object.create(null)
			}
		}

		this._firstConnection = false
	}

	/**
	 * _onConnect
	 *
	 * @api private
	 */
	private _onConnect(packet: IConnackPacket) {
		if (this.disconnected) {
			this.emit('connect', packet)
			return
		}

		this.connackPacket = packet

		// A session is resumed only if we asked to keep one and the broker kept
		// it. Both halves are load-bearing:
		//
		// - a clean start discards the previous session locally, unconditionally,
		//   whatever the broker then says (MQTT-3.1.2-6, MQTT-3.1.2-4 in v5). A
		//   broker answering Session Present 1 to a clean start is already in
		//   violation (MQTT-3.2.2-2), and believing it would keep the previous
		//   session's incoming store entries alive for a PUBREL on the new
		//   session to replay (GHSA-h8jm-hm87-fqw3).
		// - with `clean: false` the broker's Session Present decides
		//   (MQTT-3.2.2-2 / MQTT-3.2.2-4). MQTT 3.1 has no such flag, so there
		//   `clean` is the only thing we have to go on.
		//
		// Negated, this is the same "session not resumed" test `_resubscribe`
		// makes: `clean || (protocolVersion >= 4 && !sessionPresent)`.
		const sessionResumed =
			!this.options.clean &&
			(this.options.protocolVersion < 4 || packet.sessionPresent === true)
		if (!sessionResumed) {
			this._discardIncomingQoS2State()
		}

		// MQTT-3.2.2-5, MQTT-4.4.0-1: drop the sent, unacked messages of a
		// lost session. MQTT 3.1.1 resends them whatever Session Present says.
		const discardOutgoingSession =
			this.options.protocolVersion === 5 &&
			!this.options.clean &&
			!sessionResumed
		if (discardOutgoingSession) {
			this.log(
				'_onConnect :: session not resumed, dropping sent messages from the outgoing store',
			)
		}

		this.messageIdProvider.clear()

		// before `_setupKeepaliveManager`: `keepalive` only reports the broker
		// `serverKeepAlive` once the connection is up, see the getter
		this.connected = true

		this._setupKeepaliveManager()

		/** check if there are packets in outgoing store and stream them */
		const startStreamProcess = () => {
			let outStore = this.outgoingStore.createStream()

			/** destroy the outgoing store stream */
			const remove = () => {
				outStore.destroy()
				outStore = null
				this._flushStoreProcessingQueue()
				clearStoreProcessing()
			}

			/** stop store processing and clear packets id processed */
			const clearStoreProcessing = () => {
				this._storeProcessing = false
				this._packetIdsDuringStoreProcessing = {}
			}

			// true from stream creation to clearStoreProcessing: new packets queue behind the replay
			this._storeProcessing = true

			this.once('close', remove)
			outStore.on('error', (err) => {
				clearStoreProcessing()
				this._flushStoreProcessingQueue()
				this.removeListener('close', remove)
				this.emit('error', err)
			})

			/** Read next packet in outgoing store and send it */
			const storeDeliver = () => {
				// edge case, we wrapped this twice
				if (!outStore) {
					return
				}

				const packet2 = outStore.read(1)

				let cb: PacketCallback

				if (!packet2) {
					// read when data is available in the future
					outStore.once('readable', storeDeliver)
					return
				}

				// Skip already processed store packets
				if (this._packetIdsDuringStoreProcessing[packet2.messageId]) {
					storeDeliver()
					return
				}

				if (this.outgoing[packet2.messageId]?.dropped) {
					// a synchronous stream would otherwise recurse once per packet
					nextTick(storeDeliver)
					return
				}

				// A PUBLISH with `neverSent`, or stored with DUP 0 (`_storeAndSend`),
				// was never sent, so it is not session state; a stored PUBREL
				// was always sent.
				const neverSent =
					packet2.cmd === 'publish' &&
					(!packet2.dup ||
						!!this.outgoing[packet2.messageId]?.neverSent)

				if (discardOutgoingSession && !neverSent) {
					this._discardOutgoingSessionPacket(packet2, storeDeliver)
					return
				}

				// Avoid unnecessary stream read operations when disconnected
				if (!this.disconnecting && !this.reconnectTimer) {
					cb = this.outgoing[packet2.messageId]
						? this.outgoing[packet2.messageId].cb
						: null
					this.outgoing[packet2.messageId] = {
						volatile: false,
						// the outgoing store holds publishes and pubrels, and
						// the two are waiting for different acks
						cmd: packet2.cmd as PendingCommand,
						neverSent,
						cb(err, status) {
							// Ensure that the original callback passed in to publish gets invoked
							if (cb) {
								cb(err, status)
							}

							storeDeliver()
						},
					}
					this._packetIdsDuringStoreProcessing[packet2.messageId] =
						true
					if (this.messageIdProvider.register(packet2.messageId)) {
						if (neverSent) {
							this._sendNeverSentPacket(packet2 as IPublishPacket)
						} else {
							// a copy: an alias must not replace the stored topic
							this._sendPacket(
								{ ...packet2 },
								undefined,
								undefined,
								true,
							)
						}
					} else {
						this.log(
							'messageId: %d has already used.',
							packet2.messageId,
						)
					}
				} else if (outStore.destroy) {
					outStore.destroy()
				}
			}

			outStore.on('end', () => {
				let allProcessed = true
				for (const id in this._packetIdsDuringStoreProcessing) {
					if (!this._packetIdsDuringStoreProcessing[id]) {
						allProcessed = false
						break
					}
				}
				this.removeListener('close', remove)
				if (allProcessed) {
					clearStoreProcessing()
					this._invokeAllStoreProcessingQueue()
					this.emit('connect', packet)
					// the replay may have dropped the last pending publish
					this._checkOutgoingEmpty()
				} else {
					startStreamProcess()
				}
			})
			storeDeliver()
		}
		// start flowing
		startStreamProcess()
	}

	private _invokeStoreProcessingQueue() {
		// If _storeProcessing is true, the message is resending.
		// During resend, processing is skipped to prevent new messages from interrupting. #1635
		if (!this._storeProcessing && this._storeProcessingQueue.length > 0) {
			const f = this._storeProcessingQueue[0]
			if (f && f.invoke()) {
				this._storeProcessingQueue.shift()
				return true
			}
		}
		return false
	}

	private _invokeAllStoreProcessingQueue() {
		while (this._invokeStoreProcessingQueue()) {
			/* empty */
		}
	}

	private _flushStoreProcessingQueue() {
		for (const f of this._storeProcessingQueue) {
			if (f.cbStorePut) f.cbStorePut(new Error('Connection closed'))
			if (f.callback) f.callback(new Error('Connection closed'))
		}
		this._storeProcessingQueue.splice(0)
	}

	/**
	 * Sends a stored PUBLISH that was never sent, after marking its stored
	 * copy as sent (DUP 1, see `_storeAndSend`) if it is not yet.
	 */
	private _sendNeverSentPacket(packet: IPublishPacket) {
		if (packet.dup) {
			this._sendPacket(
				{ ...packet, dup: false },
				undefined,
				undefined,
				true,
			)
			return
		}
		const { messageId } = packet
		const { stream } = this
		const entry = this.outgoing[messageId]
		this.outgoingStore.put({ ...packet, dup: true }, (err) => {
			if (
				!this.connected ||
				this.stream !== stream ||
				this.outgoing[messageId] !== entry
			) {
				// the replay of the next connection sends it, or already did
				this.log(
					'_sendNeverSentPacket :: connection changed, messageId %d waits for the replay (put error: %o)',
					messageId,
					err,
				)
				return
			}
			if (err) {
				this.log(
					'_sendNeverSentPacket :: put error for messageId %d, sending anyway: %o',
					messageId,
					err,
				)
			}
			// a copy: if that put failed, the store still holds `packet`
			this._sendPacket({ ...packet }, undefined, undefined, true)
		})
	}

	/** Sends a publish that was stored too late for the replay of this connection. */
	private _sendIfReplayMissed(
		packet: IPublishPacket,
		entry: MqttClient['outgoing'][number] | undefined,
	) {
		const { messageId } = packet
		// the replay replaces the `outgoing` entry of each packet it sends
		const invoke = () => {
			if (this.connected && entry && this.outgoing[messageId] === entry) {
				this.log('_sendIfReplayMissed :: messageId %d', messageId)
				this.messageIdProvider.register(messageId)
				this._sendNeverSentPacket(packet)
			}
			return true
		}
		if (this._storeProcessing) {
			// no callback: if the connection closes first, the next replay sends it
			this._storeProcessingQueue.push({ invoke, callback: this.noop })
		} else {
			invoke()
		}
	}

	/**
	 * Drops a stored packet of a session the broker no longer has and fails
	 * its pending callback, then calls `next`.
	 */
	private _discardOutgoingSessionPacket(packet: Packet, next: () => void) {
		const { messageId } = packet
		const { stream } = this
		const pending = this.outgoing[messageId]
		if (pending) {
			pending.dropped = true
		}
		this._packetIdsDuringStoreProcessing[messageId] = true
		this.log(
			'_discardOutgoingSessionPacket :: session not resumed, dropping %s %d (topic %s, %s)',
			packet.cmd,
			messageId,
			(packet as IPublishPacket).topic,
			pending ? 'callback failed' : 'no pending callback',
		)
		this.outgoingStore.del({ messageId }, (err) => {
			if (err) {
				this.log(
					'_discardOutgoingSessionPacket :: del error for messageId %d: %o',
					messageId,
					err,
				)
			}
			// only now: a new publish must not take the id while the store has it
			if (pending && this.outgoing[messageId] === pending) {
				delete this.outgoing[messageId]
				pending.cb(
					new Error(
						packet.cmd === 'pubrel'
							? 'Session lost (Session Present 0) before PUBCOMP: the delivery outcome of the QoS 2 message is unknown'
							: 'Session lost (Session Present 0): the message was sent but not acknowledged, and is not sent again',
					),
				)
				// on the same connection, the end of the replay checks it once
				if (this.stream !== stream) {
					this._checkOutgoingEmpty()
				}
			}
			// a synchronous store would otherwise recurse once per packet
			nextTick(next)
		})
	}

	/**
	 * _removeOutgoingAndStoreMessage
	 * @param {Number} messageId - messageId to remove message
	 * @param {Function} cb - called when the message removed
	 * @api private
	 */
	private _removeOutgoingAndStoreMessage(
		messageId: number,
		cb: PacketCallback,
	) {
		delete this.outgoing[messageId]
		this.outgoingStore.del({ messageId }, (err, packet) => {
			cb(err, packet)
			this.messageIdProvider.deallocate(messageId)
			this._invokeStoreProcessingQueue()
		})
	}
}
