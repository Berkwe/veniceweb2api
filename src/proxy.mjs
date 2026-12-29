#!/usr/bin/env node
/**
 * venice-web proxy - exposes the venice.ai web session as a local
 * OpenAI-compatible endpoint.
 *
 *   node src/proxy.mjs            # listens on 127.0.0.1:3456
 *
 * Environment: see src/lib/config.mjs (VENICE_WEB_PORT, VENICE_WEB_CONFIG_DIR, …)
 */
import { createServer as createHttpServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/server.mjs'
import { host, port, requestTimeoutMs, sessionFile, smartRoute } from './lib/config.mjs'
import { log, warn } from './lib/log.mjs'
import { loadSession, mintToken, refreshFreeModels } from './lib/venice.mjs'
import { modelIds } from './lib/models.mjs'

const loginCmd = fileURLToPath(new URL('./login.mjs', import.meta.url))

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  warn('VENICE_WEB_PORT must be an integer from 1 to 65535')
  process.exit(1)
}

// Limit incomplete uploads and headers independently of long streaming responses.
const http = createHttpServer({ requestTimeout: 300_000, headersTimeout: 60_000 })
const startup = {}
const handler = createServer({ startup, autoRoute: smartRoute })

http.on('request', (req, res) => {
  handler(req, res).catch((error) => {
    warn('unhandled error:', error.stack ?? error.message)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: error.message } }))
    } else res.end()
  })
})

http.on('error', (error) => {
  warn(error.code === 'EADDRINUSE'
    ? `Port ${port} is already in use on ${host}. Set VENICE_WEB_PORT or stop the existing listener.`
    : error.message)
  process.exitCode = 1
})

http.listen(port, host, async () => {
  if (host === '0.0.0.0') {
    warn('LAN access enabled. Anyone who can reach this port can use your account.')
    log(`Local: http://127.0.0.1:${port}/v1`)
    try {
      for (const iface of Object.values(networkInterfaces()).flat()) {
        if (iface?.family === 'IPv4' && !iface.internal) {
          log(`LAN: http://${iface.address}:${port}/v1`)
        }
      }
    } catch {
      // Android can restrict network interface enumeration.
      warn(`Use your Wi-Fi IP address on port ${port} for LAN access.`)
    }
  }
  log(`venice-web proxy on http://${host}:${port}/v1 - ${modelIds.length} configured chat models`)
  log(`session: ${sessionFile}`)
  const session = await loadSession().catch((error) => {
    warn('could not read the session:', error.message)
    return null
  })
  if (!session) {
    warn(process.platform === 'win32'
      ? 'no usable session yet - run login.ps1 from the checkout to paste your browser cookie securely'
      : `no usable session yet - sign in with: node ${loginCmd}  (or run the login command)`)
    return
  }
  log(`account: ${session.email ?? session.uid ?? 'unknown'} (UA: ${session.userAgent.slice(0, 40)}…)`)
  refreshFreeModels()
    .then(added => log(`Venice catalogue refreshed - ${added} new free model(s)`))
    .catch(error => warn('catalogue refresh failed:', error.message))
  mintToken()
    .then(() => log('Clerk session token ready'))
    .catch((error) => {
      if (startup.failure === undefined) startup.failure = { stage: error.stage ?? 'transport', status: error.status ?? 502 }
      warn('token mint failed:', error.message)
    })
})

http.keepAliveTimeout = 65_000
http.setTimeout?.(Math.max(requestTimeoutMs, 0))

const shutdown = () => {
  http.close(() => process.exit(0))
  // Bound shutdown even when a client leaves an SSE stream open.
  setTimeout(() => http.closeAllConnections(), 5_000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
