import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPlatformServer } from './server.ts'

const PORT = Number(process.env.PORT ?? '8787')
const HOST = process.env.HOST ?? '127.0.0.1'
const dataDir = resolve(process.cwd(), '.data')
mkdirSync(dataDir, { recursive: true })

const handle = createPlatformServer({
  dbPath: resolve(dataDir, 'platform.sqlite'),
  casDir: resolve(dataDir, 'cas'),
})

handle.server.listen(PORT, HOST, () => {
  console.info(
    `[AD AI Label Platform Server] Listening on http://${HOST}:${PORT} (SQLite + SHA-256 CAS ready)`,
  )
})
