// Starts the server. Run with: node fumikiri-server/main.ts

import { resolve } from 'node:path'
import { createUsageServer } from './server.ts'

const key = process.env['FUMIKIRI_SERVER_KEY']?.trim() || undefined
const dataDir = resolve(process.env['FUMIKIRI_SERVER_DATA'] || 'data')
const host = process.env['HOST'] || '127.0.0.1'
const port = Number(process.env['PORT'] || 8787)

const server = createUsageServer({ dataDir, key })
server.on('error', error => {
  console.error(`Could not start: ${error.message}`)
  process.exit(1)
})
server.listen(port, host, () => {
  const address = server.address()
  const actual = typeof address === 'object' && address !== null ? address.port : port
  console.log(`fumikiri-server listens on http://${host.includes(':') ? `[${host}]` : host}:${actual} and stores documents in ${dataDir}`)
  if (key === undefined) console.warn('FUMIKIRI_SERVER_KEY is not set: anyone who can reach this server can read and change the usage')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close(() => process.exit(0)))
