import { assert } from 'chai'
import { describe, it } from 'node:test'
import mqtt from '../../src'
import getPorts from './helpers/port_list'
import { MqttServer } from './server'

const ports = getPorts(2)

/**
 * #2166 (2): the PUBREC handler sends the PUBREL with no callback, so when the
 * outgoing store refuses that put, the store's error goes nowhere: the publish
 * callback never runs, no `error` event fires, and the publish stays pending.
 */
describe('a PUBREL the outgoing store refuses (#2166)', () => {
	it('fails the publish instead of dropping the store error', (_, done) => {
		const server = new MqttServer((serverClient) => {
			serverClient.on('connect', () => {
				serverClient.connack({ reasonCode: 0 })
			})
			serverClient.on(
				'publish',
				(packet: { messageId: number; qos: number }) => {
					if (packet.qos === 2) {
						serverClient.pubrec({ messageId: packet.messageId })
					}
				},
			)
		}).listen(ports.PORT)

		const outgoingStore = new mqtt.Store()
		const put = outgoingStore.put
		outgoingStore.put = function (
			packet: { cmd?: string },
			cb: (err?: Error) => void,
		) {
			if (packet.cmd === 'pubrel') {
				cb(new Error('disk full'))
				return this
			}
			return put.call(this, packet, cb)
		}

		const client = mqtt.connect({
			host: 'localhost',
			port: ports.PORT,
			protocolVersion: 5,
			outgoingStore,
			reconnectPeriod: 0,
		})

		let finished = false
		const finish = (err?: Error) => {
			if (finished) return
			finished = true
			clearTimeout(deadline)
			client.end(true, () => {
				server.close(() => done(err))
			})
		}

		// The store's error is dropped on the unfixed code, so the publish
		// callback only runs when this deadline force-closes the client.
		const deadline = setTimeout(() => {
			finish(new Error('the publish callback never saw the store error'))
		}, 3000)

		client.publish('t', 'x', { qos: 2 }, (err?: Error) => {
			if (finished) return
			try {
				assert.isOk(
					err,
					'the publish callback must receive the store error',
				)
				assert.strictEqual(err?.message, 'disk full')
			} catch (assertionErr) {
				return finish(assertionErr as Error)
			}
			finish()
		})
	})
})
