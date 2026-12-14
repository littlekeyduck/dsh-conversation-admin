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
 * whole selection. Nothing here changes a shipped behaviour: the route is new,
 * the archive path is untouched, and no stored record is rewritten.
 *
 * Removal covers, per Session:
 *  - the durable hide (`workspaceRegistry.archiveSession` + `Workspace.detachSession`),
 *  - its owned directory under the persistence root (`<project>/<id>/`),
 *  - the persisted projection-cache record (`session_projcache/sessions/<id>.json`),
 *  - reachable durable subagent descendants of the same conversation,
 *  and then announces the removal so a connected page drops the row at once.
 *
 * The durable hide is what makes a deletion survive a reload. Bytes alone do
 * not: the sidebar is built from `sessionQuery.listSessions()`, which unions the
 * persisted logs with `ctx.sessions.list()` — and a conversation the reader
 * opened stays in that store for the whole process lifetime, because only the
 * owner holding its `AgentHandle` may tear it down. Deleting only the files
 * therefore left a live in-memory record, and F5 rebuilt the row from it. The
 * registry's archive set is durable and the shipped sidebar hides archived rows
 * by default, so the row is gone even while the warm entry still exists; a later
 * start sweeps the tombstone once no Session backs it any more.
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

  // A tombstone outlives the bytes it hid. Once no Session backs it — no log on
  // disk and nothing live in the store — the archive entry is the only trace of
  // that conversation left, so drop it and leave no ghost id in the registry.
  ctx.inject(['workspaceRegistry', 'sessionPersistence'], (scope) => {
    void reclaimTombstones(scope)
  })
}

/**
 * Drop archive entries whose conversation has no log and no live Session.
 *
 * Deletion leaves an archive entry behind on purpose: it is the durable hide the
 * shipped sidebar honours while the warm Session still exists. After a restart
 * nothing backs that id any more, so keeping it only grows the registry.
 * @param ctx - plugin context carrying the registry and Session storage.
 */
async function reclaimTombstones(ctx) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.unarchiveSession !== 'function') return
  const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const store = ctx.get('sessions')
  let reclaimed = 0
  for (const id of archived.slice(0, MAX_SELECTION)) {
    if (typeof id !== 'string') continue
    try {
      if (typeof store?.get === 'function' && store.get(id) !== undefined) continue
      if (await readSnapshot(ctx.sessionPersistence, id) !== undefined) continue
      await registry.unarchiveSession(id)
      reclaimed += 1
    } catch (error) {
      ctx.logger?.debug?.('conversation-admin: tombstone sweep skipped %s: %s', id, describe(error))
    }
  }
  if (reclaimed > 0) ctx.logger?.debug?.('conversation-admin: reclaimed %d tombstone(s)', reclaimed)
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
      // Hide first: the archive entry is the only durable record that this row
      // must stay gone, and it can only be written while the Session is still
      // known to the registry (live, or with its log on disk).
      const hide = await tombstone(ctx, id)
      if (hide.busy === true) {
        results.push({ id, ok: false, error: 'in-use', detail: 'the conversation is still running work' })
        continue
      }
      const outcome = await remove(target)
      // A locked artifact leaves the bytes in place, so the durable hide must not
      // survive an error the user can still see: restore the row and its account.
      const restored = outcome.ok === true ? false : await restore(ctx, id, hide)
      results.push({
        id,
        ...outcome,
        archived: outcome.ok === true ? hide.archived : false,
        detached: outcome.ok === true ? hide.detached : [],
        restored,
        logMissing: target.body.logMissing === true,
      })
      if (outcome.ok) {
        removed.push(id)
        emitRemoved(ctx, id)
      }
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
 * Hide one conversation durably before its bytes go: archive it (the shipped
 * sidebar's default filter drops archived rows, and the archive set survives a
 * reload) and detach it from every Workspace account so nothing still names it.
 *
 * Archiving an id the registry cannot vouch for (a projection-cache-only ghost
 * with no log and no live Session) rejects with `WorkspaceUnknownSessionError`;
 * such an id has no row to hide, so the failure is informational.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param sessionId - the removed Session identity.
 * @returns what the durable hide actually did.
 */
async function tombstone(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return { archived: false, detached: [] }
  let archived = false
  if (typeof registry.archiveSession === 'function') {
    try {
      await registry.archiveSession(sessionId)
      archived = true
    } catch (error) {
      // A session that started running between the plan and this write must not
      // lose its log: the registry's own activity seam is the final word.
      if (error instanceof Error && error.name === 'WorkspaceActiveSessionError') {
        return { archived: false, detached: [], busy: true }
      }
      ctx.logger?.debug?.('conversation-admin: archive skipped for %s: %s', sessionId, describe(error))
    }
  }
  const detached = []
  const owners = []
  if (typeof registry.list === 'function') {
    for (const workspace of registry.list()) {
      if (workspace === undefined || workspace === null || typeof workspace.detachSession !== 'function') continue
      const member = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
      if (member) owners.push(workspace.id)
      try {
        // A no-op when this account never named the id: the entity's own write
        // path aborts unchanged records instead of rewriting the medium.
        await workspace.detachSession(sessionId)
        detached.push(workspace.id)
      } catch (error) {
        ctx.logger?.warn?.('conversation-admin: detach failed for %s in %s: %s', sessionId, workspace.id, describe(error))
      }
    }
  }
  return { archived, detached, owners }
}

/**
 * Undo a durable hide whose bytes could not be removed, so the sidebar keeps
 * showing a conversation that is still on disk.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param sessionId - the Session that stayed.
 * @param hide - the tombstone outcome to undo.
 * @returns whether anything was restored.
 */
async function restore(ctx, sessionId, hide) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return false
  let restored = false
  if (hide.archived === true && typeof registry.unarchiveSession === 'function') {
    try {
      await registry.unarchiveSession(sessionId)
      restored = true
    } catch (error) {
      ctx.logger?.warn?.('conversation-admin: unarchive failed for %s: %s', sessionId, describe(error))
    }
  }
  for (const workspaceId of hide.owners ?? []) {
    const workspace = typeof registry.get === 'function' ? registry.get(workspaceId) : undefined
    if (workspace === undefined || typeof workspace.attachSession !== 'function') continue
    try {
      await workspace.attachSession(sessionId)
      restored = true
    } catch (error) {
      ctx.logger?.warn?.('conversation-admin: re-attach failed for %s in %s: %s', sessionId, workspaceId, describe(error))
    }
  }
  return restored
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
 * The durable hide is already written by {@link tombstone}, so a locked artifact
 * no longer resurrects the row; it only means the bytes are still there, which
 * this outcome reports instead of pretending the delete finished.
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
      // A missing or locked cache record never fails the session removal: the
      // archive entry already hides the row, and a stale record is inert.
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
  // session as removable even with no directories: the remove step clears the
  // cache record and the removal notice drops the row. Only refuse when there
  // is truly no trace of the session at all.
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
 * @param settings - resolved plugin settings.
 * @param persistence - the composed Session persistence service.
 * @returns an absolute directory.
 */
function sessionRoot(settings, persistence) {
  if (settings.sessionRoot !== undefined) return settings.sessionRoot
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
