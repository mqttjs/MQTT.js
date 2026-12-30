export interface ParsedBrokerUrl {
	protocol: string | null
	hostname: string | null
	port: string | null
	auth: string | null
	path: string | null
	query: Record<string, string | string[]>
}

const protocolPattern = /^[a-z0-9.+-]+:/i
const simplePathPattern = /^(\/\/?(?!\/)[^\?\s]*)(\?[^\s]*)?$/
const slashedProtocols = new Set([
	'http:',
	'https:',
	'ftp:',
	'gopher:',
	'file:',
	'ws:',
	'wss:',
])

/**
 * querystring.parse() tolerates malformed escapes. Credentials deliberately
 * do not use this helper: legacy URL auth decoding throws URIError.
 */
function decodeComponent(value: string, plusAsSpace = false): string {
	const encoded = plusAsSpace ? value.replace(/\+/g, ' ') : value
	try {
		return decodeURIComponent(encoded)
	} catch {
		return decodeMalformedComponent(encoded)
	}
}

/** querystring.parse() replaces malformed UTF-8 instead of rejecting escapes. */
function decodeMalformedComponent(value: string): string {
	if (
		typeof TextDecoder === 'undefined' ||
		typeof TextEncoder === 'undefined'
	) {
		return value.replace(/(?:%[\da-f]{2})+/gi, (sequence) => {
			try {
				return decodeURIComponent(sequence)
			} catch {
				return sequence
			}
		})
	}

	const bytes: number[] = []
	const encoder = new TextEncoder()
	let literalStart = 0
	const appendLiteral = (end: number) => {
		for (const byte of encoder.encode(value.slice(literalStart, end))) {
			bytes.push(byte)
		}
	}

	for (let index = 0; index < value.length; index++) {
		if (
			value[index] !== '%' ||
			!/^[\da-f]{2}$/i.test(value.slice(index + 1, index + 3))
		) {
			continue
		}
		appendLiteral(index)
		bytes.push(Number.parseInt(value.slice(index + 1, index + 3), 16))
		index += 2
		literalStart = index + 1
	}
	appendLiteral(value.length)
	return new TextDecoder().decode(Uint8Array.from(bytes))
}

/** Match querystring.parse(), which url.parse(url, true) used for options.query. */
function parseQuery(search: string): Record<string, string | string[]> {
	const query: Record<string, string | string[]> = Object.create(null)
	if (!search) return query

	// querystring.parse() defaults to maxKeys: 1000.
	for (const pair of search.split('&').slice(0, 1000)) {
		// querystring.parse() ignores trailing and doubled separators.
		if (!pair) continue
		const separator = pair.indexOf('=')
		const key = decodeComponent(
			separator === -1 ? pair : pair.slice(0, separator),
			true,
		)
		const value =
			separator === -1
				? ''
				: decodeComponent(pair.slice(separator + 1), true)
		const previous = query[key]
		if (previous === undefined) {
			query[key] = value
		} else if (Array.isArray(previous)) {
			previous.push(value)
		} else {
			query[key] = [previous, value]
		}
	}
	return query
}

function splitAuthority(authority: string): {
	hostname: string
	port: string | null
	auth: string | null
} {
	const authEnd = authority.lastIndexOf('@')
	const host = authority.slice(authEnd + 1)
	const closingBracket = host.startsWith('[') ? host.indexOf(']') : -1
	const portStart =
		closingBracket === -1
			? host.lastIndexOf(':')
			: host.indexOf(':', closingBracket)
	return {
		hostname: (closingBracket === -1
			? host.slice(0, portStart === -1 ? undefined : portStart)
			: host.slice(1, closingBracket)
		).toLowerCase(),
		port: portStart === -1 ? null : host.slice(portStart + 1) || null,
		auth:
			authEnd === -1
				? null
				: decodeURIComponent(authority.slice(0, authEnd)),
	}
}

function toASCIIHostname(hostname: string): string {
	if (!hostname) return hostname
	// WHATWG percent-encodes opaque mqtt:/tcp: hosts instead of applying
	// IDNA. A special scheme restores the legacy ASCII hostname for IDNs.
	return new URL(`http://${hostname}`).hostname.toLowerCase()
}

/** Split path, query and fragment without imposing WHATWG normalization. */
function splitPath(input: string): {
	path: string | null
	query: ParsedBrokerUrl['query']
} {
	const hash = input.indexOf('#')
	const path = hash === -1 ? input : input.slice(0, hash)
	const questionMark = path.indexOf('?')
	return {
		path: path || null,
		query: parseQuery(
			questionMark === -1 ? '' : path.slice(questionMark + 1),
		),
	}
}

/**
 * WHATWG assigns a host to URLs such as `ws:/path`, while legacy url.parse()
 * treated them as paths. Non-special schemes such as mqtt: have the opposite
 * behavior without slashes, so retain both legacy branches.
 */
function parseWithoutDoubleSlash(
	input: string,
	protocol: string,
): ParsedBrokerUrl {
	const rest = input.slice(protocol.length)
	if (slashedProtocols.has(protocol)) {
		return {
			protocol,
			hostname: null,
			port: null,
			auth: null,
			...splitPath(escapePath(rest)),
		}
	}

	const beforeQuery = rest.split(/[?#]/, 1)[0]
	const authorityEnd = beforeQuery.indexOf('/')
	if (beforeQuery.startsWith('/')) {
		return {
			protocol,
			hostname: '',
			port: null,
			auth: null,
			...splitPath(escapePath(rest)),
		}
	}

	const authority = splitAuthority(
		authorityEnd === -1 ? beforeQuery : beforeQuery.slice(0, authorityEnd),
	)
	const rawPath =
		authorityEnd === -1
			? rest.slice(beforeQuery.length)
			: rest.slice(authorityEnd)
	const parsedPath = splitPath(escapePath(rawPath))
	const isIPv6 = authority.hostname.includes(':')
	let path = parsedPath.path
	if (
		isIPv6 &&
		(!rawPath || rawPath.startsWith('?') || rawPath.startsWith('#'))
	) {
		path = `/${path ?? ''}`
	}
	return {
		protocol,
		hostname: isIPv6
			? authority.hostname
			: toASCIIHostname(authority.hostname),
		port: authority.port,
		auth: authority.auth,
		path: path || null,
		query: parsedPath.query,
	}
}

/** Escape the characters legacy url.parse() escaped, without normalizing the path. */
function escapePath(path: string): string {
	return path.replace(/['<>"` \r\n\t{}|\\^]/g, (character) => {
		return `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
	})
}

/**
 * Parse the broker URL without Node's legacy `url` module. Besides being
 * deprecated, that module makes browser bundles include @jspm/core's URL
 * polyfill, which embeds an outdated copy of qs (#2090).
 */
export default function parseBrokerUrl(brokerUrl: string): ParsedBrokerUrl {
	// Legacy url.parse() trimmed surrounding whitespace and converted
	// backslashes before the query/fragment into forward slashes.
	const input = brokerUrl.trim()
	const boundary = input.search(/[?#]/)
	const normalized =
		(boundary === -1 ? input : input.slice(0, boundary)).replace(
			/\\/g,
			'/',
		) + (boundary === -1 ? '' : input.slice(boundary))
	const protocolMatch = protocolPattern.exec(normalized)
	if (!protocolMatch) {
		return {
			protocol: null,
			hostname: null,
			port: null,
			auth: null,
			...splitPath(
				!normalized.includes('#') &&
					!normalized
						.slice(0, boundary === -1 ? undefined : boundary)
						.includes('@') &&
					simplePathPattern.test(normalized)
					? normalized
					: escapePath(normalized),
			),
		}
	}

	const protocol = protocolMatch[0].toLowerCase()
	const rest = normalized.slice(protocolMatch[0].length)
	if (!rest.startsWith('//')) {
		return parseWithoutDoubleSlash(normalized, protocol)
	}

	const parsedUrlInput = rest.slice(2)
	if (
		slashedProtocols.has(protocol) &&
		(!parsedUrlInput || /^[/\?#]/.test(parsedUrlInput))
	) {
		return {
			protocol,
			hostname: '',
			port: null,
			auth: null,
			...splitPath(escapePath(parsedUrlInput)),
		}
	}

	// Keep WHATWG's validation for malformed hosts and ports. The legacy
	// parser accepted some of these malformed URLs, but they are not broker
	// URLs supported by the WHATWG-based implementation.
	const parsedUrl = new URL(normalized)
	const { hostname } = parsedUrl
	const isIPv6 = hostname.startsWith('[')
	const authorityEnd = parsedUrlInput.search(/[/?#]/)
	const authority = splitAuthority(
		authorityEnd === -1
			? parsedUrlInput
			: parsedUrlInput.slice(0, authorityEnd),
	)
	// Keep the original path. WHATWG removes dot segments and decodes some
	// escapes; url.parse() retained both for WebSocket and socket paths.
	const rawPath =
		authorityEnd === -1 ? '' : parsedUrlInput.slice(authorityEnd)
	const parsedPath = splitPath(escapePath(rawPath))
	let path = parsedPath.path
	if (
		(!rawPath || rawPath.startsWith('?') || rawPath.startsWith('#')) &&
		(isIPv6 || slashedProtocols.has(protocol))
	) {
		path = `/${path ?? ''}`
	}

	return {
		protocol,
		hostname: isIPv6
			? hostname.slice(1, -1).toLowerCase()
			: toASCIIHostname(authority.hostname),
		port: parsedUrl.port || authority.port,
		auth: authority.auth,
		// url.parse().path included the query string, unlike URL.pathname.
		path: path || null,
		query: parsedPath.query,
	}
}
