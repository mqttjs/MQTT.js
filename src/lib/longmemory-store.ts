import type { Packet } from 'mqtt-packet'
import Store, { type IStoreOptions } from './store'
import type { DoneCallback } from './shared'

export interface ILongMemoryStoreOptions extends IStoreOptions {
	/**
	 * LongMemory backend. Defaults to LongMemory's in-memory store.
	 */
	store?: 'sqlite'
	/**
	 * Path to the SQLite database when `store` is `'sqlite'`.
	 */
	db_path?: string
	/**
	 * Tenant that owns the memories written by this store.
	 */
	tenant_id?: string
	/**
	 * User that owns the memories written by this store.
	 */
	user_id: string
}

interface LongMemoryInstance {
	ingest(input: { user_id: string; text: string }): Promise<unknown>
	recall(input: { text: string; mode?: string }): Promise<unknown>
	close(): Promise<void> | void
}

interface LongMemoryModule {
	createMemory(options?: {
		store?: 'sqlite'
		db_path?: string
		tenant_id?: string
		user_id?: string
	}): Promise<LongMemoryInstance>
}

/**
 * Opt-in store that mirrors every in-flight packet into LongMemory. Exact
 * packet semantics stay with the existing in-memory Store, while LongMemory
 * keeps a searchable copy. The dependency is imported lazily so users that do
 * not opt in never load it.
 *
 * Opting in requires Node.js >= 20 and the optional `longmemory` package
 * (`npm install longmemory`); the default MQTT.js path does not use either.
 */
export default class LongMemoryStore extends Store {
	private readonly longMemoryOptions: ILongMemoryStoreOptions

	private readonly userId: string

	private memory?: Promise<LongMemoryInstance>

	private readonly pendingIngests = new Set<Promise<unknown>>()

	constructor(options: ILongMemoryStoreOptions) {
		super(options)

		if (!options?.user_id) {
			throw new Error('LongMemoryStore requires a user_id')
		}

		this.longMemoryOptions = options
		this.userId = options.user_id
	}

	private async loadMemory(): Promise<LongMemoryInstance> {
		const module =
			(await import('longmemory')) as unknown as LongMemoryModule

		return module.createMemory({
			...(this.longMemoryOptions.store
				? { store: this.longMemoryOptions.store }
				: {}),
			...(this.longMemoryOptions.db_path
				? { db_path: this.longMemoryOptions.db_path }
				: {}),
			...(this.longMemoryOptions.tenant_id
				? { tenant_id: this.longMemoryOptions.tenant_id }
				: {}),
			user_id: this.userId,
		})
	}

	private getMemory(): Promise<LongMemoryInstance> {
		if (!this.memory) {
			this.memory = this.loadMemory()
		}

		return this.memory
	}

	override put(packet: Packet, cb?: DoneCallback) {
		super.put(packet, () => {
			const ingest = this.getMemory().then((memory) =>
				memory.ingest({
					user_id: this.userId,
					text: JSON.stringify({
						messageId: packet.messageId,
						packet,
					}),
				}),
			)

			this.pendingIngests.add(ingest)

			ingest.then(
				() => {
					this.pendingIngests.delete(ingest)
					cb?.()
				},
				(err: Error) => {
					this.pendingIngests.delete(ingest)
					cb?.(err)
				},
			)
		})

		return this
	}

	/**
	 * Semantic lookup over the packets mirrored into LongMemory.
	 */
	async recall(input: { text: string; mode?: string }) {
		const memory = await this.getMemory()
		return memory.recall(input)
	}

	override close(cb?: DoneCallback) {
		const closeStore = (err?: Error) => {
			super.close(() => cb?.(err))
		}

		if (!this.memory) {
			closeStore()
			return
		}

		this.memory
			.then(async (memory) => {
				await Promise.allSettled([...this.pendingIngests])
				await memory.close()
				closeStore()
			})
			.catch(closeStore)
	}
}
