const { build } = require('esbuild')
const { polyfillNode } = require('esbuild-plugin-polyfill-node');
const { rimraf } = require('rimraf')
const fs = require('fs')
const path = require('path')
const { version } = require('./package.json');

const outdir = 'dist'
// Build every bundle from the TypeScript source, not tsc's CommonJS output (#2156)
const srcEntry = './src/index.ts'

/**
 * @type {import('esbuild').BuildOptions}
 */
const options = {
    entryPoints: [srcEntry],
    bundle: true,
    platform: 'browser',
    sourcemap: false, // this can be enabled while debugging, if we decide to keep this enabled we should also ship the `src` folder to npm
    plugins: [
        {
            name: 'resolve-process',
            setup(build) {
                const shim = path.join(__dirname, 'scripts/browser-process.js')
                // `process` and readable-stream's `process/` both go to the shim; the shim's own import falls through to jspm
                build.onResolve({ filter: /^(node:)?process\/?$/ }, args => {
                    if (args.importer === shim) return
                    return { path: shim }
                })
            }
        },
        polyfillNode({
            polyfills: [
                'readable-stream'
            ]
        }),
        {
            name: 'resolve-package-json',
            setup(build) {
                // when importing 'package.json' we want to provide a custom object like { version: '1.2.3' }

                build.onResolve({ filter: /package\.json$/ }, args => {
                    return {
                        path: args.path,
                        namespace: 'package-json'
                    }
                })

                build.onLoad({ filter: /.*/, namespace: 'package-json' }, args => {
                    return {
                        contents: JSON.stringify({ version }),
                        loader: 'json'
                    }
                }
                )
            }
        },
        {
            name: 'resolve-socks',
            setup(build) {
                // socks is not supported in the browser and adds several 100kb to the build, so stub it
                build.onResolve({ filter: /socks$/ }, args => {
                    return {
                        path: args.path,
                        namespace: 'socks-stub'
                    }
                })

                build.onLoad({ filter: /.*/, namespace: 'socks-stub' }, args => {
                    return {
                        contents: 'module.exports = {}',
                        loader: 'js'
                    }
                }
                )
            }
        },
    ],
}

const iifeOptions = {
    ...options,
    outfile: `${outdir}/mqtt.js`,
    format: 'iife',
    globalName: 'mqtt',
    // Match the ESM default export instead of esbuild's CommonJS wrapper,
    // which would add `default` and `__esModule` to window.mqtt (#2156)
    footer: { js: 'mqtt = mqtt.default;' },
}

const minOptions = {
    ...iifeOptions,
    minify: true,
    outfile: `${outdir}/mqtt.min.js`,
}

const esmOptions = {
    ...options,
    outfile: `${outdir}/mqtt.esm.js`,
    format: 'esm',
    minify: true,
}

async function run() {
    const start = Date.now()
    await rimraf(outdir)
    await build(iifeOptions)
    await build(minOptions)
    await build(esmOptions)

    console.log(`Build time: ${Date.now() - start}ms`)
    console.log('Build output:')

    // log generated files with their size in KB
    const files = fs.readdirSync(outdir)
    for (const file of files) {
        const stat = fs.statSync(`${outdir}/${file}`)
        console.log(`- ${file} ${Math.round(stat.size / 1024 * 100) / 100} KB`)
    }
}

if (require.main === module) {
    run().catch((e) => {
        console.error(e)
        process.exit(1)
    })
}

module.exports = { options, iifeOptions, minOptions, esmOptions }