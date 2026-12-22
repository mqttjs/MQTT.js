import { afterEach, describe, it } from 'node:test'
import { assert } from 'chai'
import type { IClientOptions, MqttClient } from '../../src'
import buildWxStream from '../../src/lib/connect/wx'
import buildAliStream from '../../src/lib/connect/ali'

const noop = () => {}
const client = {} as MqttClient

// options -> URL handed to connectSocket, `secure` picks wxs / alis
const cases: {
	name: string
	opts: IClientOptions
	secure?: boolean
	url: string
}[] = [
	{
		name: 'an IPv4 host',
		opts: { hostname: '127.0.0.1', port: 8083 },
		url: 'ws://127.0.0.1:8083/',
	},
	{
		name: 'a DNS name with a custom path',
		opts: { hostname: 'broker.example.com', port: 8083, path: '/mqtt' },
		url: 'ws://broker.example.com:8083/mqtt',
	},
	{
		name: 'a secure protocol on the default port',
		opts: { hostname: 'broker.example.com', port: 443, path: '/mqtt' },
		secure: true,
		url: 'wss://broker.example.com/mqtt',
	},
	{
		name: 'an IPv6 host',
		opts: { hostname: '::1', port: 8083, path: '/mqtt' },
		url: 'ws://[::1]:8083/mqtt',
	},
]

describe('wx buildUrl', () => {
	afterEach(() => {
		delete (globalThis as any).wx
	})

	for (const { name, opts, secure, url } of cases) {
		it(`builds the URL for ${name}`, () => {
			const urls: string[] = []
			;(globalThis as any).wx = {
				connectSocket({ url: socketUrl }) {
					urls.push(socketUrl)
					return {
						onOpen: noop,
						onMessage: noop,
						onClose: noop,
						onError: noop,
					}
				},
			}
			buildWxStream(client, {
				...opts,
				protocol: secure ? 'wxs' : 'wx',
			})
			assert.deepEqual(urls, [url])
		})
	}
})

describe('ali buildUrl', () => {
	for (const { name, opts, secure, url } of cases) {
		it(`builds the URL for ${name}`, () => {
			const urls: string[] = []
			const my = {
				connectSocket({ url: socketUrl }) {
					urls.push(socketUrl)
				},
				onSocketOpen: noop,
				onSocketMessage: noop,
				onSocketClose: noop,
				onSocketError: noop,
			}
			buildAliStream(client, {
				...opts,
				protocol: secure ? 'alis' : 'ali',
				my,
			})
			assert.deepEqual(urls, [url])
		})
	}
})
