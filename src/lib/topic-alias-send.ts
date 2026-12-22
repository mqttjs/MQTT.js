/**
 * Module dependencies
 */
import { LRUCache } from 'lru-cache'
import type { IPublishPacket } from 'mqtt-packet'
import { NumberAllocator } from './number-allocator'

/**
 * Topic Alias sending manager
 * This holds both topic to alias and alias to topic map
 * @param {Number} [max] - topic alias maximum entries
 */
export default class TopicAliasSend {
	private aliasToTopic: LRUCache<number, string>

	private topicToAlias: Record<string, number>

	/** App-set mappings whose PUBLISH is not written yet, by alias */
	private reserved = new Map<number, IPublishPacket>()

	private max: number

	private numberAllocator: NumberAllocator

	public length: number

	constructor(max: number) {
		if (max > 0) {
			this.aliasToTopic = new LRUCache<number, string>({ max })
			// null prototype: topics like `constructor` must not resolve to an alias
			this.topicToAlias = Object.create(null)
			this.numberAllocator = new NumberAllocator(1, max)
			this.max = max
			this.length = 0
		}
	}

	/**
	 * Insert or update topic - alias entry.
	 * @param {String} [topic] - topic
	 * @param {Number} [alias] - topic alias
	 * @returns {Boolean} - if success return true otherwise false
	 */
	put(topic: string, alias: number): boolean {
		if (alias === 0 || alias > this.max) {
			return false
		}
		const entry = this.aliasToTopic.get(alias)
		if (entry) {
			delete this.topicToAlias[entry]
		}
		this.aliasToTopic.set(alias, topic)
		this.topicToAlias[topic] = alias
		this.numberAllocator.use(alias)
		this.length = this.aliasToTopic.size
		return true
	}

	/**
	 * `put` for an alias the app set. It is newer than a mapping still reserved
	 * for the alias, which an automatic alias is not.
	 */
	putAppSet(topic: string, alias: number): boolean {
		const registered = this.put(topic, alias)
		if (registered) {
			this.reserved.delete(alias)
		}
		return registered
	}

	/**
	 * Hold the mapping of a publish that is not written yet. `getTopicByAlias`
	 * sees it, `getAliasByTopic` does not: the server cannot resolve it yet.
	 * @returns {Boolean} - false if the alias is out of range
	 */
	reserve(packet: IPublishPacket): boolean {
		const alias = packet.properties.topicAlias
		if (alias === 0 || alias > this.max) {
			return false
		}
		this.reserved.set(alias, packet)
		return true
	}

	/** False once a later publish took the alias. */
	isReservedBy(packet: IPublishPacket): boolean {
		return this.reserved.get(packet.properties?.topicAlias) === packet
	}

	/** Drop the reservation of `packet`, unless a later publish took the alias. */
	release(packet: IPublishPacket) {
		if (this.isReservedBy(packet)) {
			this.reserved.delete(packet.properties.topicAlias)
		}
	}

	/**
	 * Get topic by alias
	 * @param {Number} [alias] - topic alias
	 * @returns {String} - if mapped topic exists return topic, otherwise return undefined
	 */
	getTopicByAlias(alias: number): string {
		return this.getReservedTopic(alias) ?? this.getWrittenTopic(alias)
	}

	/** Topic the server resolves the alias to, once it has read what was written */
	getWrittenTopic(alias: number): string | undefined {
		return this.aliasToTopic.get(alias)
	}

	/** Topic of an alias whose PUBLISH is not written yet, see `reserve` */
	getReservedTopic(alias: number): string | undefined {
		return this.reserved.get(alias)?.topic.toString()
	}

	/**
	 * Get topic by alias
	 * @param {String} [topic] - topic
	 * @returns {Number} - if mapped topic exists return topic alias, otherwise return undefined
	 */
	getAliasByTopic(topic: string): number | undefined {
		const alias = this.topicToAlias[topic]
		if (typeof alias !== 'undefined') {
			this.aliasToTopic.get(alias) // LRU update
		}
		return alias
	}

	/**
	 * Clear all entries
	 */
	clear() {
		this.aliasToTopic.clear()
		this.reserved.clear()
		this.topicToAlias = Object.create(null)
		this.numberAllocator.clear()
		this.length = 0
	}

	/**
	 * Get Least Recently Used (LRU) topic alias
	 * @returns {Number} - if vacant alias exists then return it, otherwise then return LRU alias
	 */
	getLruAlias(): number {
		const alias = this.numberAllocator.firstVacant()
		if (alias) return alias
		// get last alias (key) from LRU cache
		return [...this.aliasToTopic.keys()][this.aliasToTopic.size - 1]
	}
}
