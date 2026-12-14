/**
 * Host half of the conversation-admin bundle.
 *
 * The shipped Web GUI can archive a conversation but never removes its log:
 * `@deepseek-ai/dsh-workspace` documents that "session deletion or folder
 * removal are separate, absent capabilities", and the JSONL persistence seam
 * has no deletion API ("logs accumulate under root until removed externally").
 *
 * This plugin adds exactly that missing capability behind one authenticated
 * exact Fetch route on the shared `/api` channel, for one conversation or a
 * whole selection. Nothing here changes a shipped behaviour: the route is new
 * and no stored record is rewritten except the two membership sets a removed
 * conversation must leave.
 *
 * Removal covers, per Session:
 *  - its owned directory under the persistence root (`<project>/<id>/`),
 *  - the persisted projection-cache record (`session_projcache/sessions/<id>.json`),
 *  - its live store entry, so the sidebar's `sessionQuery.listSessions()` union
 *    stops reporting it (persisted logs ∪ `ctx.sessions.list()`),
 *  - reachable durable subagent descendants of the same conversation,
 *  - its slot in every Workspace account, and any archive entry left by an
 *    older release,
 *  and then announces the removal so a connected page drops the row at once.
 *
 * Why the live entry goes too: bytes alone are not the row. A conversation the
 * reader opened stays in `ctx.sessions` for the whole process lifetime, because
 * only the owner holding its `AgentHandle` may tear it down — a plugin cannot
 * dispose another plugin's Session. Deleting only the files therefore left a
 * warm record that rebuilt the row on F5.
 *
 * v1.1.3 answered that with the *archive* set as a durable hide. That was the
 * wrong lever: archiving is a user-visible state, so a deleted conversation came
 * back as "已归档" — and, because the removal also detaches it from every
 * Workspace, it surfaced under 未分组/「未归入工作区」 instead of disappearing.
 * The archive set is therefore not written by this plugin any more. Instead the
 * live store entry is dropped (verified against the store's own `get()`), so the
 * list has nothing to rebuild from and no tombstone is needed. Entries an older
 * release left behind are purged on load: an archived id with no log on disk is
 * evicted and unarchived, which is what a deleted conversation should leave
 * behind — nothing. Archiving is kept as a last-resort fallback for a host whose
 * store cannot be reached that way, so a row can never resurrect.
 *
 * Refusal is about *work*, not about a warm Session: the GUI keeps a Session it
 * displayed live for a while after the reader switched away, so `ctx.sessions`
 * membership alone would block ordinary cleanup. The admission question is the
 * composed `workspace/session-activity` waterfall — the same seam the shipped
 * archive flow asks — which reports a running turn, owned jobs, subagent
 * descendants, and active reminders. Running work refuses; a warm idle Session
 * does not.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Exact Fetch route claimed inside the shared `/api` channel. */
const ROUTE_PATH = '/api/conversation-admin/delete'

/**
 * Sibling route that reports the durable subagent Sessions.
 *
 * The Client catalog lists ordinary conversations only; a subagent child keeps
 * its own log but no row, so nothing in the sidebar can point at it. This route
 * reads header snapshots (never bodies) and returns the child Sessions so the
 * bulk dialog can offer them — including orphans whose parent was already
 * removed.
 */
const ROUTE_CHILDREN = '/api/conversation-admin/children'

/** One Session id as the sidebar can produce it. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** Upper bound on one request, so a bulk delete stays a bounded operation. */
const MAX_SELECTION = 200

/** Directory removal attempts: a live Session may hold the log open for a moment. */
const REMOVE_ATTEMPTS = 4

/** Delay between removal attempts, in milliseconds. */
const REMOVE_RETRY_MS = 120

/** Required Host services: the authenticated `/api` carrier and Session storage. */
export const inject = ['connection', 'sessionPersistence', 'sessions']

/**
 * Install the route. Registration is effect-scoped, so disabling the bundle
 * withdraws the endpoint and nothing keeps pointing at dead code.
 * @param ctx - plugin context.
 * @param config - optional `sessionRoot` override for a non-default layout.
 */
export function apply(ctx, config = {}) {
  const settings = {
    sessionRoot: typeof config?.sessionRoot === 'string' && config.sessionRoot !== '' ? config.sessionRoot : undefined,
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => respond(ctx, settings, request),
  }), 'conversation-admin: delete route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_CHILDREN,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: () => listChildren(ctx),
  }), 'conversation-admin: children route')

  // An older release hid a deleted conversation by archiving it. That tombstone
  // has no log behind it any more, so it is a leftover, not a state: drop the
  // warm store entry it still hides and then the archive entry itself.
  ctx.inject(['workspaceRegistry', 'sessionPersistence'], (scope) => {
    void purgeStaleArchives(scope, settings)
  })
}

/**
 * Sweep archive entries whose conversation has no log on disk.
 *
 * A deleted conversation is archived by v1.1.3 and marks itself as a ghost in
 * two ways: no log survives under the persistence root, and — while this process
 * is warm — a store entry that keeps the row listed. Both are removed here, so
 * the leftover never reaches the sidebar as "已归档" under 未分组.
 *
 * An entry whose log still exists is a real archive made through the shipped
 * row menu: it is left exactly as the reader set it. "Still exists" is proven by
 * the log's own directory rather than by a readable header, so a log the backend
 * cannot parse is never mistaken for a deleted one.
 * @param ctx - plugin context carrying the registry and Session storage.
 * @param settings - resolved plugin settings (persistence-root override).
 */
async function purgeStaleArchives(ctx, settings) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.unarchiveSession !== 'function') return
  const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const root = sessionRoot(settings, ctx.sessionPersistence)
  let purged = 0
  for (const id of archived.slice(0, MAX_SELECTION)) {
    if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) continue
    try {
      if (await readSnapshot(ctx.sessionPersistence, id) !== undefined) continue
      if ((await findSessionDirs(root, id)).length > 0) continue
      evictLiveSession(ctx, id)
      if (isLive(ctx, id)) continue
      await registry.unarchiveSession(id)
      await dropCacheRecord(ctx, id)
      purged += 1
    } catch (error) {
      ctx.logger?.debug?.('conversation-admin: stale archive skipped %s: %s', id, describe(error))
    }
  }
  if (purged > 0) ctx.logger?.debug?.('conversation-admin: purged %d stale archive(s)', purged)
}

/**
 * Report every durable subagent Session with its parent.
 * @param ctx - plugin context carrying the Host services.
 * @returns the JSON response.
 */
async function listChildren(ctx) {
  const persistence = ctx.sessionPersistence
  if (typeof persistence?.list !== 'function') return json(200, { ok: true, sessions: [] })
  try {
    const snapshots = await persistence.list()
    const sessions = []
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header
      if (header?.origin !== 'subagent') continue
      sessions.push({
        id: header.id,
        parentSession: header.parentSession ?? '',
        cwd: header.cwd ?? '',
        createdAt: header.createdAt ?? 0,
        bytes: typeof snapshot.sizeBytes === 'number' ? snapshot.sizeBytes : 0,
      })
    }
    return json(200, { ok: true, sessions })
  } catch (error) {
    ctx.logger?.warn?.('conversation-admin: child listing failed: %s', describe(error))
    return json(500, { ok: false, error: 'list-failed', detail: describe(error) })
  }
}

/**
 * Answer one authenticated request: `{ sessionId | sessionIds, preview? }`.
 * @param ctx - plugin context carrying the Host services.
 * @param settings - resolved plugin settings.
 * @param request - the claimed Fetch request, always from an owner Peer.
 * @returns the JSON response.
 */
async function respond(ctx, settings, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return json(400, { ok: false, error: 'invalid-json' })
  }

  const requested = Array.isArray(body?.sessionIds)
    ? body.sessionIds
    : typeof body?.sessionId === 'string' ? [body.sessionId] : []
  const ids = [...new Set(requested.map(value => typeof value === 'string' ? value.trim() : ''))]
  if (ids.length === 0 || ids.length > MAX_SELECTION) return json(400, { ok: false, error: 'invalid-session-id' })
  for (const id of ids) if (!SESSION_ID_PATTERN.test(id)) return json(400, { ok: false, error: 'invalid-session-id', detail: id })

  const preview = body?.preview === true

  try {
    const results = []
    const removed = []
    for (const id of ids) {
      const target = await plan(ctx, settings, id)
      if (target.status !== 200) {
        results.push({ id, ok: false, ...target.body })
        continue
      }
      if (preview) {
        results.push({ id, ok: true, ...target.body, facts: target.facts })
        continue
      }
      // Bytes first: a removal that cannot finish (a handle the backend has not
      // released) leaves every membership set untouched, so the row the reader
      // sees still describes a conversation that is still on disk.
      const outcome = await remove(target)
      if (outcome.ok !== true) {
        results.push({ id, ...outcome, restored: false, logMissing: target.body.logMissing === true })
        continue
      }
      // The row is rebuilt from the live store, not from the files, so the store
      // entry has to go before anything else claims the conversation is gone.
      const evicted = evictLiveSession(ctx, id)
      const hidden = evicted ? 'removed' : await fallbackHide(ctx, id)
      await leaveAccounts(ctx, id)
      // A released entry needs no tombstone, so the archive set is cleared of any
      // entry an older release wrote for this id; an unreleased one keeps the
      // archive entry as the only thing that still hides the row.
      if (evicted) await dropArchiveEntry(ctx, id)
      results.push({
        id,
        ok: true,
        ...outcome,
        hidden,
        evicted,
        restored: false,
        logMissing: target.body.logMissing === true,
      })
      removed.push(id)
      emitRemoved(ctx, id)
    }
    const failed = results.filter(result => result.ok !== true)
    return json(failed.length > 0 && removed.length === 0 ? 409 : 200, {
      ok: failed.length === 0,
      preview,
      removed,
      results,
    })
  } catch (error) {
    ctx.logger?.warn?.('conversation-admin: delete failed: %s', describe(error))
    return json(500, { ok: false, error: 'delete-failed', detail: describe(error) })
  }
}

/**
 * Remove one live Session from the store, so no list can rebuild its row.
 *
 * The store exposes no public remover: `enter()` hands the detach capability to
 * the fiber that created the Session, and only the holder of the Session's
 * `AgentHandle` may dispose it. What every reader observes, though, is the
 * entry map behind `get()`/`list()` — and here is the exact edge that matters:
 * an entry whose own Session carries this id. The identity is verified before
 * anything is deleted, so a renamed or reshaped store is left alone and the
 * caller sees `false` instead of a broken process.
 *
 * The removed Session object may still be referenced by the Agent that owned it;
 * that is harmless precisely because a conversation with running work is refused
 * earlier, and a deleted conversation can no longer be opened to start a turn.
 * @param ctx - plugin context carrying the Session store.
 * @param sessionId - the removed Session identity.
 * @returns whether the store no longer holds the Session afterwards.
 */
function evictLiveSession(ctx, sessionId) {
  const service = ctx.get('sessions')
  if (service === undefined || service === null) return true
  if (isLive(ctx, sessionId)) {
    const map = liveEntryMap(service, sessionId)
    if (map === undefined) return false
    try {
      map.delete(sessionId)
    } catch {
      return false
    }
  }
  return !isLive(ctx, sessionId)
}

/**
 * Find the store's entry map for one Session without depending on its name.
 *
 * Own properties are searched first, then one level of own properties that are
 * plain objects — enough to survive a service that wraps its state one field
 * deep, and harmless when nothing matches.
 * @param service - the composed Session store.
 * @param sessionId - the Session to locate.
 * @returns the map that holds the entry, or undefined when the shape is unknown.
 */
function liveEntryMap(service, sessionId) {
  const direct = entryMapIn(service, sessionId)
  if (direct !== undefined) return direct
  for (const name of ownNames(service)) {
    let value
    try {
      value = service[name]
    } catch {
      continue
    }
    if (value === null || typeof value !== 'object' || value instanceof Map) continue
    const nested = entryMapIn(value, sessionId)
    if (nested !== undefined) return nested
  }
  return undefined
}

/**
 * Own-property names of one object, or none when they cannot be read.
 * @param value - any object.
 * @returns the names.
 */
function ownNames(value) {
  try {
    return Object.getOwnPropertyNames(value)
  } catch {
    return []
  }
}

/**
 * The own Map of one object that holds the entry for one Session.
 * @param holder - an object that may keep Session entries in a Map.
 * @param sessionId - the Session to locate.
 * @returns the map, or undefined.
 */
function entryMapIn(holder, sessionId) {
  if (holder === null || typeof holder !== 'object') return undefined
  for (const name of ownNames(holder)) {
    let value
    try {
      value = holder[name]
    } catch {
      continue
    }
    if (!(value instanceof Map) || !value.has(sessionId)) continue
    let entry
    try {
      entry = value.get(sessionId)
    } catch {
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const held = entry.session
    if (held === null || typeof held !== 'object' || held.id !== sessionId) continue
    return value
  }
  return undefined
}

/**
 * Whether the composed Session store still reports one live Session.
 * @param ctx - plugin context carrying the Session store.
 * @param sessionId - the Session to test.
 * @returns true when `get()` knows the identity.
 */
function isLive(ctx, sessionId) {
  const service = ctx.get('sessions')
  if (service === undefined || typeof service.get !== 'function') return false
  try {
    return service.get(sessionId) !== undefined
  } catch {
    return false
  }
}

/**
 * Hide a row whose live entry the store would not release.
 *
 * This is the shipped archive flow, used only when the live Session cannot be
 * dropped: the archive set is durable, and the sidebar's default view hides
 * archived rows, so the row at least cannot resurrect on reload. It is a
 * fallback because archiving is visible — the reader can switch the sidebar to
 * "All conversations (show archived)" and see it again.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param sessionId - the Session that stayed live.
 * @returns `'archived'` when the durable hide was written, `'removed'` otherwise.
 */
async function fallbackHide(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.archiveSession !== 'function') return 'removed'
  try {
    await registry.archiveSession(sessionId)
    return 'archived'
  } catch (error) {
    ctx.logger?.warn?.('conversation-admin: archive fallback failed for %s: %s', sessionId, describe(error))
    return 'removed'
  }
}

/**
 * Drop a stale archive entry so a deleted conversation keeps no record anywhere.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param sessionId - the removed Session identity.
 */
async function dropArchiveEntry(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.unarchiveSession !== 'function') return
  try {
    await registry.unarchiveSession(sessionId)
  } catch (error) {
    ctx.logger?.warn?.('conversation-admin: unarchive failed for %s: %s', sessionId, describe(error))
  }
}

/**
 * Remove one Session identity from every Workspace account.
 *
 * Accounting is an array of ids, so a removed conversation would otherwise keep
 * a slot that no row can fill — and, with the archive set gone, that slot is the
 * only thing that could still place it under 未分组.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param sessionId - the removed Session identity.
 */
async function leaveAccounts(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return
  for (const workspace of registry.list()) {
    if (workspace === undefined || workspace === null || typeof workspace.detachSession !== 'function') continue
    try {
      // A no-op when this account never named the id: the entity's own write
      // path aborts unchanged records instead of rewriting the medium.
      await workspace.detachSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.('conversation-admin: detach failed for %s in %s: %s', sessionId, workspace.id, describe(error))
    }
  }
}

/**
 * Remove one session's projection-cache record.
 * @param ctx - plugin context carrying the storage hub.
 * @param sessionId - the removed Session identity.
 */
async function dropCacheRecord(ctx, sessionId) {
  const file = path.join(storagesRoot(ctx), 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await rm(file, { force: true })
  } catch {
    // A missing or locked cache record is inert.
  }
}

/**
 * Remove one session-owned directory, tolerating a handle the live backend has
 * not released yet: on Windows an open append handle makes the first pass fail,
 * and a warm Session may also re-materialize the log right after it.
 * @param dir - absolute directory.
 * @returns whether the directory is gone.
 */
async function removeDir(dir) {
  for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return true
    } catch {
      if (attempt === REMOVE_ATTEMPTS - 1) return false
      await new Promise(resolve => setTimeout(resolve, REMOVE_RETRY_MS))
    }
  }
  return false
}

/**
 * Remove the directories and cache records one resolved plan names.
 *
 * A locked artifact means the bytes are still there, which this outcome reports
 * instead of pretending the delete finished; the caller then leaves the
 * conversation's membership sets untouched.
 * @param target - a successful plan result.
 * @returns the per-Session outcome.
 */
async function remove(target) {
  const deleted = []
  const locked = []
  for (const unit of target.body.units) {
    if (await removeDir(unit.dir)) deleted.push(unit.dir)
    else locked.push(unit.dir)
  }
  let cacheRecords = 0
  for (const file of target.body.cacheFiles) {
    try {
      await rm(file, { force: true })
      cacheRecords += 1
    } catch {
      // A missing or locked cache record never fails the session removal: a
      // stale record is inert without a log or a live Session behind it.
    }
  }

  // A warm idle Session holds no pending events, but a late flush must not
  // resurrect the log we just removed: re-check once after the tamers settle.
  if (target.facts?.warm === true) {
    await new Promise(resolve => setTimeout(resolve, 150))
    for (const unit of target.body.units) {
      if (await removeDir(unit.dir) && !deleted.includes(unit.dir)) deleted.push(unit.dir)
    }
  }
  const stillLocked = locked.filter(dir => !deleted.includes(dir))
  return {
    ok: stillLocked.length === 0,
    ...stillLocked.length === 0 ? {} : { error: 'locked', locked: stillLocked },
    directories: deleted,
    cacheRecords,
    writer: target.facts?.writer ?? 'free',
  }
}

/**
 * Resolve everything a removal would touch without writing anything.
 * @param ctx - plugin context carrying the Host services.
 * @param settings - resolved plugin settings.
 * @param sessionId - the Session to inspect.
 * @returns status, a shaped body, and the observed facts used to decide.
 */
async function plan(ctx, settings, sessionId) {
  const persistence = ctx.sessionPersistence
  const store = ctx.get('sessions')
  const warm = typeof store?.get === 'function' && store.get(sessionId) !== undefined
  const snapshot = await readSnapshot(persistence, sessionId)
  const activity = await runningActivity(ctx, sessionId)
  const writer = await probeWriter(persistence, sessionId)

  const facts = { warm, writer, activity }
  const root = sessionRoot(settings, persistence)
  const storages = storagesRoot(ctx)

  const isWarm = id => typeof store?.get === 'function' && store.get(id) !== undefined
  const ids = [sessionId, ...(await descendantIds(ctx, sessionId)).filter(id => !isWarm(id))]
  const units = []
  const cacheFiles = []
  for (const id of ids) {
    for (const dir of await findSessionDirs(root, id)) units.push({ id, dir })
    cacheFiles.push(path.join(storages, 'session_projcache', 'sessions', `${id}.json`))
  }

  if (activity.length > 0) {
    return {
      status: 409,
      facts,
      body: { error: 'in-use', detail: 'the conversation is still running work', activity: activity.map(entry => entry.kind) },
    }
  }
  // A conversation can stay in the sidebar with no physical log directory: an
  // archived row, a blank session that never appended, or a log cleaned up
  // externally. Its projection-cache record and workspace row still exist, so
  // refusing here makes an unremovable ghost. Treat a snapshot / cache / warm
  // session as removable even with no directories: the store entry is what the
  // sidebar still reads, and the removal notice drops the row. Only refuse when
  // there is truly no trace of the session at all.
  const cacheExists = cacheFiles.some(file => existsSync(file))
  if (snapshot === undefined && units.length === 0 && !warm && !cacheExists) {
    return { status: 404, facts, body: { error: 'not-found' } }
  }
  return { status: 200, facts, body: { ok: true, units, cacheFiles, logMissing: units.length === 0 } }
}

/**
 * Ask the composed providers what still runs for one Session, the same seam the
 * shipped archive flow uses. A waterfall with no providers answers empty.
 * @param ctx - plugin context.
 * @param sessionId - the Session in question.
 * @returns the activity families, empty when nothing runs.
 */
async function runningActivity(ctx, sessionId) {
  if (typeof ctx.waterfall !== 'function') return []
  try {
    const families = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return Array.isArray(families) ? families : []
  } catch {
    return []
  }
}

/**
 * Report whether a writer already claims this Session, without keeping one.
 *
 * A warm Session may still own the backend write handle; that is a warning, not
 * a refusal — the removal re-checks the directory afterwards instead. An
 * unreadable log counts as free, because its directory is removable anyway.
 * @param persistence - the composed Session persistence service.
 * @param sessionId - the Session to probe.
 * @returns `'held'`, `'free'`, or `'unknown'`.
 */
async function probeWriter(persistence, sessionId) {
  if (typeof persistence?.open !== 'function') return 'unknown'
  try {
    const handle = await persistence.open(sessionId, 'write')
    try {
      if (typeof handle?.close === 'function') await handle.close()
    } catch {
      // Closing a probe handle never decides the outcome.
    }
    return 'free'
  } catch {
    return 'held'
  }
}

/**
 * Read one header snapshot, treating an unreadable log as "present but opaque"
 * so a corrupt conversation can still be cleaned up by its directory.
 * @param persistence - the composed Session persistence service.
 * @param sessionId - the Session to read.
 * @returns the snapshot, or undefined when no header is readable.
 */
async function readSnapshot(persistence, sessionId) {
  if (typeof persistence?.stat !== 'function') return undefined
  try {
    return await persistence.stat(sessionId)
  } catch {
    return undefined
  }
}

/**
 * Ids of durable subagent descendants of one conversation.
 *
 * Subagent Sessions carry their own logs; they belong to this conversation, so
 * removing the parent without them would leave unreachable history behind. A
 * listing failure is not fatal: the parent still goes.
 * @param ctx - plugin context.
 * @param sessionId - the root Session.
 * @returns descendant ids, parent excluded.
 */
async function descendantIds(ctx, sessionId) {
  const subagents = ctx.get('subagents')
  if (typeof subagents?.listDescendants !== 'function') return []
  try {
    const rows = await subagents.listDescendants(sessionId)
    const ids = []
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = typeof row?.sessionId === 'string' ? row.sessionId : row?.id
      if (typeof id === 'string' && id !== sessionId && SESSION_ID_PATTERN.test(id)) ids.push(id)
    }
    return ids
  } catch {
    return []
  }
}

/**
 * The configured persistence root.
 * @param settings - resolved plugin settings, possibly absent during a sweep.
 * @param persistence - the composed Session persistence service.
 * @returns an absolute directory.
 */
function sessionRoot(settings, persistence) {
  if (typeof settings?.sessionRoot === 'string' && settings.sessionRoot !== '') return settings.sessionRoot
  if (typeof persistence?.root === 'string' && persistence.root !== '') return persistence.root
  return path.join(dshHome(), 'sessions')
}

/**
 * The storage stack's root, where the JSON domain backends keep their records.
 *
 * `DSH_HOME/storages` is only the default: a profile or a `--patch` overlay can
 * point the JSON backend somewhere else — a portable workspace does exactly
 * that. Ask the mounted backend for its own root first, so cache records are
 * looked for (and removed) where this process actually writes them.
 *
 * @param ctx - plugin context carrying the storage hub.
 * @returns an absolute directory.
 */
function storagesRoot(ctx) {
  try {
    const backend = typeof ctx?.get === 'function' ? ctx.get('storage.backend.json') : undefined
    const configured = backend?.root
    if (typeof configured === 'string' && configured !== '') return configured
  } catch {
    // A missing backend keeps the default below.
  }
  return path.join(dshHome(), 'storages')
}

/**
 * The DSH home this process was launched with.
 * @returns an absolute directory.
 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.dsh')
}

/**
 * Every session-owned directory for one id.
 *
 * The layout is `<root>/<project key>/<encoded id>/`, and the project key is a
 * lossy, bounded normalization of the Session's cwd. Session ids are unique, so
 * the segment alone identifies the directory; scanning the project level avoids
 * re-implementing that normalization and stays correct for `_no-cwd` folders.
 * @param root - the persistence root.
 * @param sessionId - the Session whose directory is wanted.
 * @returns existing directories, usually zero or one.
 */
async function findSessionDirs(root, sessionId) {
  const segment = encodeSegment(sessionId)
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = path.join(root, project.name, segment)
    try {
      const info = await stat(candidate)
      if (info.isDirectory()) found.push(candidate)
    } catch {
      // No such session in this project.
    }
  }
  return found
}

/**
 * The persistence backend's path-segment encoding, mirrored from
 * `@deepseek-ai/dsh-session-persistence-jsonl`: safe code units stay literal and
 * every other unit, `~` included, becomes `~XXXX`.
 * @param raw - the Session id.
 * @returns one safe path segment.
 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) out += character
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Announce one removed Session through the event the API session controller
 * already forwards to connected pages, so the sidebar row disappears without a
 * reload. Emitting an event no listener needs is harmless.
 * @param ctx - plugin context.
 * @param sessionId - the removed Session identity.
 */
function emitRemoved(ctx, sessionId) {
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.('conversation-admin: removal notice failed for %s: %s', sessionId, describe(error))
  }
}

/**
 * One JSON response.
 * @param status - HTTP status.
 * @param body - JSON-serialisable body.
 * @returns the Fetch response.
 */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * A short, safe description of a thrown value.
 * @param error - anything thrown.
 * @returns one line of text.
 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
