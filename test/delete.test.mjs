/**
 * Behavioural test for the conversation-admin delete route (host half).
 *
 * The route is driven through a fake context that reproduces the pieces the
 * plugin actually asks for: the Fetch carrier, the Session store (a service
 * object whose live entries sit in an own `Map`), the Workspace registry, the
 * persistence service, and the storage backend root.
 *
 * Run with: node test/delete.test.mjs
 */
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

const fails = []
function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    fails.push(`${name}: ${error.message}`)
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

/** The store's own entry shape: an object that holds the Session. */
function entryFor(session) {
  return { id: session.id, session, announcement: 'complete', appending: false, detach() {} }
}

/**
 * Build a fake Host context.
 * @param options.storeShape - `map` (today's store), `hidden` (no reachable map).
 */
function makeCtx({ storeMap = true } = {}) {
  const routes = new Map()
  const events = []
  const archived = new Set()
  const archivedWrites = []
  const detached = []
  const sessions = new Map()
  const store = {
    get: id => sessions.get(id)?.session,
    list: () => [...sessions.values()].map(entry => entry.session),
  }
  if (storeMap) {
    // Mirrors dsh-session: a TS-private field the class reads through get().
    Object.defineProperty(store, 'store', { value: sessions, enumerable: true })
  }
  const workspace = {
    id: 'ws-1',
    sessionIds: [],
    detachSession: async (id) => {
      detached.push(id)
      workspace.sessionIds = workspace.sessionIds.filter(candidate => candidate !== id)
    },
  }
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    list: () => [workspace],
    archiveSession: async (id) => {
      if (!store.get(id)) throw Object.assign(new Error(`unknown session "${id}"`), { name: 'WorkspaceUnknownSessionError' })
      archived.add(id)
      archivedWrites.push(id)
    },
    unarchiveSession: async (id) => {
      archived.delete(id)
    },
  }
  const ctx = {
    effect: (factory) => factory(),
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => {}
        },
      },
    },
    inject: (_services, callback) => callback(ctx),
    get: (name) => {
      if (name === 'sessions') return store
      if (name === 'workspaceRegistry') return registry
      if (name === 'storage.backend.json') return { root: ctx.__storages }
      return undefined
    },
    emit: (name, payload) => events.push([name, payload]),
    logger: { debug() {}, warn() {}, error() {} },
    waterfall: async () => [],
    __routes: routes,
    __events: events,
    __archived: archived,
    __archivedWrites: archivedWrites,
    __detached: detached,
    __store: store,
    __sessions: sessions,
    __registry: registry,
    sessionPersistence: undefined,
  }
  return ctx
}

/** One temp DSH layout: session root, storage root, and a session directory. */
async function layout() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'conv-admin-'))
  const sessions = path.join(root, 'sessions')
  const storages = path.join(root, 'storages')
  await mkdir(path.join(sessions, 'project', 'session-abc'), { recursive: true })
  await mkdir(path.join(storages, 'session_projcache', 'sessions'), { recursive: true })
  await writeFile(path.join(sessions, 'project', 'session-abc', 'session.v4.jsonl.zstd'), 'log')
  await writeFile(path.join(storages, 'session_projcache', 'sessions', 'session-abc.json'), '{}')
  return { root, sessions, storages }
}

/** Persistence service with just the seams the plugin asks for. */
function persistence(sessionRoot) {
  return {
    root: sessionRoot,
    async stat() {
      return { header: { id: 'session-abc' } }
    },
    async open() {
      return { close: async () => {} }
    },
  }
}

async function callDelete(ctx, body) {
  const route = ctx.__routes.get('/api/conversation-admin/delete')
  assert.ok(route, 'delete route was registered')
  const response = await route.fetch(new Request('http://local/api/conversation-admin/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

// ---------------------------------------------------------------------------
// 1. A warm conversation: bytes, cache, live entry and account slot all go.
// ---------------------------------------------------------------------------
{
  const dirs = await layout()
  const ctx = makeCtx()
  ctx.__storages = dirs.storages
  ctx.sessionPersistence = persistence(dirs.sessions)
  const session = { id: 'session-abc', header: { id: 'session-abc' } }
  ctx.__sessions.set('session-abc', entryFor(session))
  ctx.__registry.list()[0].sessionIds.push('session-abc')
  apply(ctx, {})

  const { status, body } = await callDelete(ctx, { sessionIds: ['session-abc'] })
  check('warm delete succeeds', () => assert.equal(status, 200))
  check('no archive tombstone is written', () => assert.deepEqual(ctx.__archivedWrites, []))
  check('archive set stays empty', () => assert.deepEqual([...ctx.__archived], []))
  check('live store entry is gone', () => assert.equal(ctx.__store.get('session-abc'), undefined))
  check('account slot is released', () => assert.deepEqual(ctx.__detached, ['session-abc']))
  check('result reports hidden=removed', () => assert.equal(body.results[0].hidden, 'removed'))
  check('result reports the eviction', () => assert.equal(body.results[0].evicted, true))
  check('session directory is gone', () => assert.equal(existsSync(path.join(dirs.sessions, 'project', 'session-abc')), false))
  check('projection cache record is gone', () => assert.equal(existsSync(path.join(dirs.storages, 'session_projcache', 'sessions', 'session-abc.json')), false))
  check('removal notice is emitted', () => assert.deepEqual(ctx.__events, [['api-session/removed', 'session-abc']]))
}

// ---------------------------------------------------------------------------
// 2. A store shape the plugin cannot reach: archive fallback, never a ghost.
// ---------------------------------------------------------------------------
{
  const dirs = await layout()
  const ctx = makeCtx({ storeMap: false })
  ctx.__storages = dirs.storages
  ctx.sessionPersistence = persistence(dirs.sessions)
  ctx.__sessions.set('session-abc', entryFor({ id: 'session-abc', header: { id: 'session-abc' } }))
  apply(ctx, {})

  const { body } = await callDelete(ctx, { sessionIds: ['session-abc'] })
  check('unreachable store still reports success', () => assert.equal(body.results[0].ok, true))
  check('unreachable store falls back to the durable hide', () => assert.equal(body.results[0].hidden, 'archived'))
  check('fallback writes the archive set', () => assert.deepEqual(ctx.__archivedWrites, ['session-abc']))
  check('fallback keeps the archive entry', () => assert.deepEqual([...ctx.__archived], ['session-abc']))
}

// ---------------------------------------------------------------------------
// 3. A warm conversation whose log is already gone is cleaned up, not refused.
//    (The exact ghost the reader saw: no log, no cache, still in the store.)
// ---------------------------------------------------------------------------
{
  const dirs = await layout()
  const ctx = makeCtx()
  ctx.__storages = dirs.storages
  ctx.sessionPersistence = persistence(dirs.sessions)
  await rm(path.join(dirs.sessions, 'project', 'session-abc'), { recursive: true, force: true })
  await rm(path.join(dirs.storages, 'session_projcache', 'sessions', 'session-abc.json'), { force: true })
  ctx.sessionPersistence.stat = async () => {
    throw new Error('missing')
  }
  ctx.__sessions.set('session-abc', entryFor({ id: 'session-abc', header: { id: 'session-abc' } }))
  ctx.__registry.list()[0].sessionIds.push('session-abc')
  apply(ctx, {})

  const { body } = await callDelete(ctx, { sessionIds: ['session-abc'] })
  check('logless warm delete succeeds', () => assert.equal(body.results[0].ok, true))
  check('logless warm delete reports logMissing', () => assert.equal(body.results[0].logMissing, true))
  check('logless warm delete evicts the entry', () => assert.equal(ctx.__store.get('session-abc'), undefined))
  check('logless warm delete writes no tombstone', () => assert.deepEqual(ctx.__archivedWrites, []))
}

// ---------------------------------------------------------------------------
// 4. Load-time purge: a v1.1.3 tombstone for a deleted conversation is cleared.
// ---------------------------------------------------------------------------
{
  const dirs = await layout()
  const ctx = makeCtx()
  ctx.__storages = dirs.storages
  ctx.sessionPersistence = {
    root: dirs.sessions,
    async stat() {
      throw new Error('missing')
    },
    async open() {
      throw new Error('missing')
    },
  }
  // session-abc has no log any more (v1.1.3 removed it), but it is still warm and
  // still archived: exactly the ghost the reader saw under 未分组.
  await rm(path.join(dirs.sessions, 'project', 'session-abc'), { recursive: true, force: true })
  ctx.__sessions.set('session-abc', entryFor({ id: 'session-abc', header: { id: 'session-abc' } }))
  ctx.__archived.add('session-abc')
  // A real archive with its log intact must survive the sweep untouched.
  await mkdir(path.join(dirs.sessions, 'project', 'session-keep'), { recursive: true })
  await writeFile(path.join(dirs.sessions, 'project', 'session-keep', 'session.v4.jsonl.zstd'), 'log')
  ctx.__archived.add('session-keep')
  // A log the backend cannot read is still a log: its directory is the proof.
  await mkdir(path.join(dirs.sessions, 'project', 'session-broken'), { recursive: true })
  await writeFile(path.join(dirs.sessions, 'project', 'session-broken', 'session.v4.jsonl.zstd'), 'corrupt')
  ctx.__archived.add('session-broken')
  ctx.sessionPersistence.stat = async (id) => {
    if (id === 'session-keep') return { header: { id } }
    throw new Error('missing')
  }
  apply(ctx, {})
  await new Promise(resolve => setTimeout(resolve, 50))

  check('stale tombstone is unarchived', () => assert.equal(ctx.__archived.has('session-abc'), false))
  check('stale tombstone loses its warm entry', () => assert.equal(ctx.__store.get('session-abc'), undefined))
  check('real archive with a log is kept', () => assert.equal(ctx.__archived.has('session-keep'), true))
  check('unreadable log is not mistaken for a deletion', () => assert.equal(ctx.__archived.has('session-broken'), true))
}

// ---------------------------------------------------------------------------
// 5. Preview never writes; an unknown id is refused.
// ---------------------------------------------------------------------------
{
  const dirs = await layout()
  const ctx = makeCtx()
  ctx.__storages = dirs.storages
  ctx.sessionPersistence = persistence(dirs.sessions)
  ctx.sessionPersistence.stat = async (id) => {
    if (id !== 'session-abc') throw new Error('missing')
    return { header: { id } }
  }
  ctx.__sessions.set('session-abc', entryFor({ id: 'session-abc', header: { id: 'session-abc' } }))
  apply(ctx, {})

  const preview = await callDelete(ctx, { sessionIds: ['session-abc'], preview: true })
  check('preview succeeds', () => assert.equal(preview.body.results[0].ok, true))
  check('preview removes nothing', () => assert.equal(existsSync(path.join(dirs.sessions, 'project', 'session-abc')), true))
  check('preview keeps the live entry', () => assert.notEqual(ctx.__store.get('session-abc'), undefined))

  const missing = await callDelete(ctx, { sessionIds: ['session-nope'] })
  check('unknown id is refused', () => assert.equal(missing.body.results[0].error, 'not-found'))

  const invalid = await callDelete(ctx, { sessionIds: ['../escape'] })
  check('invalid id is refused', () => assert.equal(invalid.status, 400))
}

if (fails.length > 0) {
  console.error(`\n${fails.length} failure(s)`)
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
