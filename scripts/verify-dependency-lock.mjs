import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const lockfile = await readFile(new URL('pnpm-lock.yaml', root), 'utf8')
const packages = lockfile.split('\nsnapshots:')[0]
const pubsubRuntime = await readFile(new URL('src/lib/nostrPubsubRuntime.ts', root), 'utf8')
const cohort = JSON.parse(await readFile(new URL('scripts/runtime-cohort.json', root), 'utf8'))
const releases = {
  ...cohort.packages,
  "@iris/profile-events": {
    "url": "https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.15/iris-profile-events-0.2.0.tgz",
    "integrity": "sha512-B6groCtJFzoSCQ66ovQhDkAHcSWtN/JBNyojYmxUOGm6wgi3p1oLZ5btbGby/qzMsBFLOh9uIJ4kJBVVuxHKeQ=="
  },
  "@iris/svelte-ui": {
    "url": "https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.29/iris-svelte-ui-0.1.9.tgz",
    "integrity": "sha512-ZU0l/W71JMhtSN51w1Yx58MPxGQoQi2Jwj+nr++cgUvHmCG8jq8aiKX34evsZO1tKSyPZ9bmgqb3t2e/IR1kGA=="
  },
  "nostr-pubsub-reconcile": {
    "url": "https://github.com/mmalmi/nostr-pubsub/releases/download/nostr-pubsub-reconcile-ts-v0.1.3/nostr-pubsub-reconcile-0.1.3.tgz",
    "integrity": "sha512-XwTcDf82GcQFfCchw5m0ZMcASndT91TszSUD5TPEMzm23PmVcPXYu4PBrAdLnKZYmkkFRoI9TzXFWBaSQw1xUg=="
  },
  "nostr-double-ratchet": {
    "url": "https://registry.npmjs.org/nostr-double-ratchet/-/nostr-double-ratchet-0.0.191.tgz",
    "integrity": "sha512-emUGAYeJlZrWgRBtubfWLwg/rpEbA6fctpNsBOXsgAPfvMsXs52SU6FCVw7aiDTLFoRvqEinRIXtF3M4qBFuFA=="
  },
  "@iris/calls": {
    "url": "https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.38/iris-calls-0.1.3.tgz",
    "integrity": "sha512-gVLA7HHWuXOWGxNyIEmXOz5G4k27o1G90PG20y6XiA1iZ8oUMa8nSEW8YkIjMnZsgo+Gkq/QCehJQR8myn/JrQ=="
  },
  "@iris/identity": {
    "url": "https://github.com/mmalmi/iris-kit/releases/download/runtime-v0.2.31/iris-identity-0.6.0.tgz",
    "integrity": "sha512-I9E9zdLpQxXz/iSDrsWVQnzYtug7rdqh8lvik73Xigyjv8ukZzMyFlMGCr9jrSIUTe685u4cWBog2XNH8Eyv+g=="
  }
}

if (manifest.dependencies?.['@iris/nostr-pubsub'] || lockfile.includes('@iris/nostr-pubsub')) {
  throw new Error('The product-local @iris/nostr-pubsub carrier must stay removed')
}
for (const forbidden of ['iris.chat.nostr', 'sendEndpointData', 'endpointData']) {
  if (pubsubRuntime.includes(forbidden)) {
    throw new Error(`Nostr runtime must not restore raw carrier token ${forbidden}`)
  }
}

for (const [name, release] of Object.entries(releases)) {
  const entries = packages.match(new RegExp(`^  ['\"]?${name}@`, 'gm')) ?? []
  if (!entries.length && !manifest.dependencies?.[name]) continue
  if (entries.length !== 1) throw new Error(`The graph must contain one audited ${name} release`)
  if (manifest.dependencies?.[name] && manifest.dependencies[name] !== release.url) {
    throw new Error(`${name} must use immutable release ${release.url}`)
  }
  const version = new URL(release.url).pathname.match(/-(\d+\.\d+\.\d+(?:-[\w.-]+)?)\.tgz$/)?.[1]
  // pnpm canonicalizes npm registry tarballs to a version key while retaining
  // the exact tarball digest and the original URL in the importer.
  const registryRelease = new URL(release.url).hostname === 'registry.npmjs.org'
  const packageRef = registryRelease ? version : release.url
  const quotedKey = `  '${name}@${packageRef}':`
  const plainKey = `  ${name}@${packageRef}:`
  const start = Math.max(packages.indexOf(quotedKey), packages.indexOf(plainKey))
  const end = packages.indexOf('\n\n', start)
  const entry = start >= 0 ? packages.slice(start, end < 0 ? undefined : end) : ''
  if ((!registryRelease && !entry.includes(`tarball: ${release.url}`)) || !entry.includes(`integrity: ${release.integrity}`)) {
    throw new Error(`${name} lock entry is missing its verified release integrity`)
  }
  if (!version || (!registryRelease && entry.match(/^    version: (.+)$/m)?.[1] !== version)) {
    throw new Error(`${name} lock metadata must match release version ${version}`)
  }
}
// Older transitive pins must not create a second runtime in the worker or a peer source.
const singletons = ['@fips/core', '@fips/tcp', 'nostr-pubsub', 'nostr-pubsub-reconcile', 'nostr-social-graph']
for (const name of singletons) {
  const entries = packages.match(new RegExp(`^  ['"]?${name}@`, 'gm')) ?? []
  if (entries.length !== 1) {
    throw new Error(`The dependency graph must contain one audited ${name} release`)
  }
}
if (manifest.scripts?.test?.startsWith('pnpm verify:dependency-lock') !== true) {
  throw new Error('The normal test gate must verify GitHub dependency integrity')
}


// The vendor path is stable; its contents are the qualified shared SDK release.
const fileTransfer = JSON.parse(await readFile(new URL('scripts/file-transfer-release.json', root), 'utf8'))

if (manifest.dependencies?.['@fips/file-transfer'] !== fileTransfer.specifier) {
  throw new Error('File transfers must use the verified shared SDK vendor archive')
}
const fileTransferBytes = await readFile(new URL(fileTransfer.specifier.slice(5), root))
if (createHash('sha256').update(fileTransferBytes).digest('hex') !== fileTransfer.sha256 ||
    `sha512-${createHash('sha512').update(fileTransferBytes).digest('base64')}` !== fileTransfer.integrity) {
  throw new Error('File-transfer vendor bytes differ from the verified SDK release')
}
const fileTransferKey = `  '@fips/file-transfer@${fileTransfer.specifier}':`
const fileTransferStart = packages.indexOf(fileTransferKey)
const fileTransferEnd = packages.indexOf('\n\n', fileTransferStart)
const fileTransferEntry = fileTransferStart < 0 ? '' : packages.slice(fileTransferStart, fileTransferEnd < 0 ? undefined : fileTransferEnd)
if ((packages.match(/^  ['"]?@fips\/file-transfer@/gm) ?? []).length !== 1 ||
    !fileTransferEntry.includes(`tarball: ${fileTransfer.specifier}`) ||
    !fileTransferEntry.includes(`integrity: ${fileTransfer.integrity}`) ||
    fileTransferEntry.match(/^    version: (.+)$/m)?.[1] !== fileTransfer.version) {
  throw new Error('File-transfer lock metadata must match the verified vendor release')
}

console.log('Verified immutable shared runtime release integrity')
