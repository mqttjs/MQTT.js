import { assert } from 'chai'
import { describe, it } from 'node:test'
import { validateTopic, validateTopics } from '../../src/lib/validations'

describe('validations', () => {
	it('rejects a topic filter containing the null character', () => {
		// [MQTT-4.7.3-2]: topic names and topic filters must not include
		// the null character (Unicode U+0000)
		assert.isFalse(validateTopic('a/\u0000b'))
		assert.isFalse(validateTopic('\u0000'))
		assert.strictEqual(validateTopics(['valid', 'a/\u0000b']), 'a/\u0000b')
	})

	it('still accepts ordinary and wildcard topic filters', () => {
		assert.isTrue(validateTopic('a/b'))
		assert.isTrue(validateTopic('a/+'))
		assert.isTrue(validateTopic('a/#'))
		assert.strictEqual(validateTopics(['a/b', 'a/+']), null)
	})
})
