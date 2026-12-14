/**
 * Browser half of the conversation-admin bundle.
 *
 * Two additions, both additive to the shipped UI:
 *  - a destructive row in a conversation's `...` menu, after pin / rename /
 *    fork / archive / id, with one confirmation dialog;
 *  - a sidebar-foot entry that opens the workspace-grouped deletion panel, since
 *    archived conversations hide their row decoration and cannot be picked in
 *    place.
 *
 * The deletion panel is organised per Workspace, mirroring the sidebar: one
 * section per Workspace account (plus 未归入工作区 for Sessions no Workspace
 * claims), each with its own member list, its own selection, and its own
 * "clear this workspace" confirmation. Untitled Sessions — the blank, never-used
 * ones the shipped sidebar also keeps out of sight — are not listed at all.
 *
 * Nothing shipped is replaced or restyled: the menu row is the shared
 * `MenuItemButton`, the dialogs are the same modal shell the archive flow uses,
 * and a successful removal is announced by the Host, so the sidebar list drops
 * the rows without a reload.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-conversation-admin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { useState, useMemo, useEffect, useSyncExternalStore } = React

    /** Locale namespace of this plugin's copy. */
    const NS = 'conversationAdmin'

    /** Simplified Chinese dictionary (key-set source of truth). */
    const zh = {
      'menu.delete': '删除对话',
      'action.bulk': '批量删除对话',
      'dialog.title': '删除对话',
      'dialog.desc': '“{title}”及其全部消息将从磁盘永久删除，无法恢复。归档只是从列表中隐藏，删除不会。',
      'dialog.untitled': '未命名对话',
      'dialog.confirm': '永久删除',
      'dialog.deleting': '正在删除…',
      'dialog.openHint': '这是你正在查看的对话，先切换到别的对话再删除。',
      'bulk.title': '删除对话',
      'bulk.desc': '按工作区列出可删除的对话：勾选后永久删除，无法恢复。共 {count} 个已选中。',
      'bulk.empty': '当前没有可删除的对话。',
      'bulk.selectAll': '全选',
      'bulk.clear': '清空',
      'bulk.loading': '正在读取工作区…',
      'bulk.groupUngrouped': '未归入工作区',
      'bulk.workspaceCount': '{count} 个对话',
      'bulk.selectedCount': '已选 {count}',
      'bulk.deleteGroup': '清空该工作区',
      'bulk.groupConfirm': '删除“{label}”的 {count} 个对话？此操作不可恢复。',
      'bulk.groupConfirmYes': '删除这 {count} 个',
      'bulk.childOf': '属于：{parent}',
      'bulk.childOrphan': '父对话已删除',
      'bulk.childTitle': '子代理 {id}',
      'bulk.childTag': '子代理',
      'bulk.archivedTag': '已归档',
      'bulk.confirm': '删除所选（{count}）',
      'bulk.deleting': '正在删除 {count} 个…',
      'bulk.failed': '{count} 个未删除：{detail}',
      'bulk.openHint': '当前对话',
      cancel: '取消',
      close: '关闭',
      'reason.busy': '正在运行',
      'reason.inUse': '仍在使用中，请稍后再试',
      'reason.missing': '日志已不存在',
      'reason.locked': '日志文件仍被占用',
      'reason.unknown': '未知错误',
      'error.inUse': '该对话正在运行任务（回合、后台任务、子代理或提醒），先停止后再删除。',
      'error.notFound': '该对话的记录已经不存在了。',
      'error.logMissing': '找不到该对话的日志文件，可能已被手动清理。',
      'error.invalid': '请求参数不正确，删除未执行。',
      'error.failed': '删除失败：{detail}',
    }

    /** English dictionary, checked against the Chinese key set. */
    const en = {
      'menu.delete': 'Delete conversation',
      'action.bulk': 'Delete conversations',
      'dialog.title': 'Delete conversation',
      'dialog.desc': '"{title}" and all of its messages will be permanently removed from disk. Archiving only hides a conversation; this does not.',
      'dialog.untitled': 'Untitled conversation',
      'dialog.confirm': 'Delete permanently',
      'dialog.deleting': 'Deleting…',
      'dialog.openHint': 'This is the conversation you are viewing. Switch to another one, then delete it.',
      'bulk.title': 'Delete conversations',
      'bulk.desc': 'Conversations are listed per workspace. Checked ones are permanently removed from disk. {count} selected.',
      'bulk.empty': 'No conversation can be deleted right now.',
      'bulk.selectAll': 'Select all',
      'bulk.clear': 'Clear',
      'bulk.loading': 'Loading workspaces…',
      'bulk.groupUngrouped': 'Not in a workspace',
      'bulk.workspaceCount': '{count} conversation(s)',
      'bulk.selectedCount': '{count} selected',
      'bulk.deleteGroup': 'Clear this workspace',
      'bulk.groupConfirm': 'Delete {count} conversation(s) in "{label}"? This cannot be undone.',
      'bulk.groupConfirmYes': 'Delete these {count}',
      'bulk.childOf': 'of "{parent}"',
      'bulk.childOrphan': 'parent removed',
      'bulk.childTitle': 'Subagent {id}',
      'bulk.childTag': 'subagent',
      'bulk.archivedTag': 'archived',
      'bulk.confirm': 'Delete {count}',
      'bulk.deleting': 'Deleting {count}…',
      'bulk.failed': '{count} not deleted: {detail}',
      'bulk.openHint': 'currently open',
      cancel: 'Cancel',
      close: 'Close',
      'reason.busy': 'still running',
      'reason.inUse': 'still in use, retry later',
      'reason.missing': 'log already gone',
      'reason.locked': 'log file still locked',
      'reason.unknown': 'unknown error',
      'error.inUse': 'This conversation still runs work (turn, job, subagent, or reminder). Stop it first.',
      'error.notFound': 'This conversation no longer exists.',
      'error.logMissing': 'No stored log was found for this conversation; it may already have been cleaned up.',
      'error.invalid': 'The request was malformed, so nothing was deleted.',
      'error.failed': 'Delete failed: {detail}',
    }

    /** The single-conversation confirmation awaiting an answer, or null. */
    let pendingSingle = null
    /** Whether the workspace-grouped selection dialog is open. */
    let bulkOpen = false
    const listeners = new Set()

    const notify = () => {
      for (const listener of listeners) listener()
    }
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
    const readState = () => ({ single: pendingSingle, bulk: bulkOpen })
    let snapshot = readState()
    const publish = () => {
      snapshot = readState()
      notify()
    }
    const openSingle = (sessionId, title) => {
      pendingSingle = { sessionId, title: typeof title === 'string' ? title : '' }
      publish()
    }
    const closeSingle = () => {
      if (pendingSingle === null) return
      pendingSingle = null
      publish()
    }
    const openBulk = () => {
      bulkOpen = true
      publish()
    }
    const closeBulk = () => {
      if (!bulkOpen) return
      bulkOpen = false
      publish()
    }

    /**
     * Ask the Host to remove conversations.
     * @param sessionIds - the Sessions to delete.
     * @returns the Host's JSON body.
     */
    async function sendDelete(sessionIds) {
      const response = await fetch('/api/conversation-admin/delete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds }),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (payload === null) throw new Error('http-' + String(response.status))
      return payload
    }

    /**
     * Copy for one failed Session result.
     * @param result - one Host result row.
     * @param t - namespace translator.
     * @returns one short reason.
     */
    function reasonFor(result, t) {
      const code = typeof result?.error === 'string' ? result.error : 'error'
      if (code === 'in-use') return t('reason.busy')
      if (code === 'not-found' || code === 'log-missing') return t('reason.missing')
      if (code === 'locked') return t('reason.locked')
      return code
    }

    /** Shared modal error line. */
    function ErrorLine({ children }) {
      return h('div', {
        role: 'alert',
        style: {
          marginTop: '8px',
          fontSize: '12px',
          color: 'var(--dsw-alias-state-error-primary)',
          overflowWrap: 'anywhere',
        },
      }, children)
    }

    /** A no-op snapshot hook, so a missing injection renders an empty list rather than throwing. */
    const emptyHook = () => undefined
    /** Stable empty values for the snapshot fallbacks. */
    const EMPTY_STATE = Object.freeze({})
    const EMPTY_IDS = Object.freeze([])
    const EMPTY_MAP = Object.freeze({})

    /** Bucket key of Sessions that no Workspace account claims. */
    const UNGROUPED = ''

    /**
     * Compare two absolute directories the way a Workspace path is stored.
     * @param value - a path from a Workspace or a Session header.
     * @returns a comparison key, empty for a missing path.
     */
    function pathKey(value) {
      if (typeof value !== 'string') return ''
      const trimmed = value.replace(/[/\\]+$/, '')
      return trimmed === '' ? '' : trimmed.replace(/\\/g, '/').toLowerCase()
    }

    /**
     * The label the sidebar shows for one Workspace.
     * @param workspace - one Workspace view.
     * @returns a non-empty label.
     */
    function workspaceLabel(workspace) {
      const title = typeof workspace?.title === 'string' ? workspace.title.trim() : ''
      if (title !== '') return title
      const full = typeof workspace?.path === 'string' ? workspace.path.replace(/[/\\]+$/, '') : ''
      if (full === '') return 'workspace'
      const head = Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\'))
      const base = full.slice(head + 1)
      return base !== '' ? base : full
    }

    /**
     * The dialog one menu row raises.
     * @param props - copy and the pending request read from the store.
     * @returns the open dialog, or null.
     */
    function DeleteSessionDialog(props) {
      const single = useSyncExternalStore(subscribe, () => snapshot.single, () => snapshot.single)
      const bulk = useSyncExternalStore(subscribe, () => snapshot.bulk, () => snapshot.bulk)
      if (single !== null) return h(SingleDialog, { key: single.sessionId, request: single, t: props.t, useSessions: props.useSessions })
      if (bulk) return h(BulkDialog, { t: props.t, ...props })
      return null
    }

    /** One conversation's confirmation dialog. */
    function SingleDialog({ request, t, useSessions }) {
      const [deleting, setDeleting] = useState(false)
      const [error, setError] = useState(null)
      // The conversation the reader is looking at right now keeps a main-view
      // retention; deleting it under the open transcript is never useful.
      const inView = (useSessions ?? emptyHook)(state => (state?.byId?.[request.sessionId]?.retainedBy?.mainView ?? 0)) > 0

      const close = () => {
        if (deleting) return
        closeSingle()
      }
      const confirm = () => {
        if (inView) return
        setDeleting(true)
        setError(null)
        sendDelete([request.sessionId]).then((payload) => {
          setDeleting(false)
          const result = payload?.results?.[0]
          if (payload?.ok === true) closeSingle()
          else setError(result?.error === 'in-use' ? t('error.inUse') : t('error.failed', { detail: reasonFor(result, t) }))
        }).catch((reason) => {
          setDeleting(false)
          setError(t('error.failed', { detail: reason instanceof Error ? reason.message : String(reason) }))
        })
      }

      return h(primitives.Modal, {
        open: true,
        onClose: close,
        closeLabel: t('close'),
        title: t('dialog.title'),
        description: t('dialog.desc', { title: request.title === '' ? t('dialog.untitled') : request.title }),
        footer: h(React.Fragment, null,
          h(primitives.Button, { variant: 'outline', disabled: deleting, onClick: close }, t('cancel')),
          h(primitives.Button, {
            variant: 'outline',
            disabled: deleting || inView,
            onClick: confirm,
            style: { color: 'var(--dsw-alias-state-error-primary)' },
          }, deleting ? t('dialog.deleting') : t('dialog.confirm'))),
      }, inView ? h(ErrorLine, null, t('dialog.openHint')) : null, error === null ? null : h(ErrorLine, null, error))
    }

    /**
     * The deletion panel: one section per Workspace, each listing that
     * Workspace's conversations (archived ones tagged, subagent Sessions folded
     * under their parent's Workspace) with a per-section selection and a
     * per-section confirmation.
     *
     * Untitled Sessions — `blank: true`, the never-used ones the shipped sidebar
     * hides as well — are deliberately absent: they carry no content worth a
     * management decision, and listing them only produced noise.
     *
     * Running and currently-viewed rows stay visible but unselectable; the Host
     * refuses running work as well.
     */
    function BulkDialog(props) {
      const { t } = props
      const useList = props.useSessions ?? emptyHook
      const useSpaces = props.useWorkspaces ?? emptyHook
      // The snapshot identity is stable per store generation, so selecting the
      // state itself keeps `useSyncExternalStore` from re-rendering in a loop.
      const listState = useList(state => state) ?? EMPTY_STATE
      const spaceState = useSpaces(state => state) ?? EMPTY_STATE
      const ids = Array.isArray(listState.ids) ? listState.ids : EMPTY_IDS
      const byId = listState.byId ?? EMPTY_MAP
      const archivedIds = Array.isArray(spaceState.archivedSessionIds)
        ? spaceState.archivedSessionIds
        : Array.isArray(spaceState.rowState?.archivedSessionIds) ? spaceState.rowState.archivedSessionIds : EMPTY_IDS
      const workspaceItems = Array.isArray(spaceState.items) ? spaceState.items : EMPTY_IDS
      const spacesLoading = typeof spaceState.state === 'string' && spaceState.state !== 'ready'

      const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])

      /** Ordinary Sessions worth a management decision, newest first. */
      const sessions = useMemo(() => {
        const out = []
        for (const id of ids) {
          const row = byId[id]
          if (row === undefined) continue
          if (typeof row.depth === 'number' && row.depth > 0) continue
          if (row.blank === true) continue
          const title = typeof row.title === 'string' ? row.title.trim() : ''
          if (title === '') continue
          out.push({
            id,
            kind: 'session',
            title,
            updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
            archived: archivedSet.has(id),
            running: row.running === true,
            open: (row.retainedBy?.mainView ?? 0) > 0,
            parentSession: '',
            cwd: typeof row.cwd === 'string' ? row.cwd : '',
            note: '',
            full: '',
          })
        }
        return out
      }, [ids, byId, archivedSet])

      // A subagent Session keeps its own log but no catalog row, so the Client
      // list never carries it; the Host reports those identifiers instead.
      const [children, setChildren] = useState(EMPTY_IDS)
      useEffect(() => {
        let live = true
        fetch('/api/conversation-admin/children', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }).then(response => response.json()).then((payload) => {
          if (!live || Array.isArray(payload?.sessions) !== true) return
          setChildren(payload.sessions)
        }).catch(() => {})
        return () => {
          live = false
        }
      }, [])

      /**
       * Workspace sections in sidebar order, plus the ungrouped bucket last.
       * A section keeps its Workspace identity even when its member list is
       * empty, so an empty section can simply be dropped from the render.
       */
      const groups = useMemo(() => {
        const owner = new Map()
        const byPath = new Map()
        const buckets = new Map()
        const order = []
        for (const workspace of workspaceItems) {
          if (workspace === undefined || workspace === null) continue
          const key = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : ''
          if (key === '' || buckets.has(key)) continue
          buckets.set(key, {
            key,
            label: workspaceLabel(workspace),
            path: typeof workspace.path === 'string' ? workspace.path : '',
            rows: [],
          })
          order.push(key)
          for (const memberId of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : EMPTY_IDS) {
            if (!owner.has(memberId)) owner.set(memberId, key)
          }
          const key2 = pathKey(workspace.path)
          if (key2 !== '' && !byPath.has(key2)) byPath.set(key2, key)
        }
        buckets.set(UNGROUPED, { key: UNGROUPED, label: t('bulk.groupUngrouped'), path: '', rows: [] })
        order.push(UNGROUPED)

        const push = (key, row) => {
          const bucket = buckets.get(key) ?? buckets.get(UNGROUPED)
          bucket.rows.push(row)
        }

        for (const row of sessions) push(owner.get(row.id) ?? UNGROUPED, row)

        for (const child of children) {
          if (child === undefined || child === null) continue
          const parentId = typeof child.parentSession === 'string' ? child.parentSession : ''
          const parent = byId[parentId]
          const parentTitle = typeof parent?.title === 'string' && parent.title.trim() !== '' ? parent.title.trim() : undefined
          const key = owner.get(parentId) ?? byPath.get(pathKey(child.cwd)) ?? UNGROUPED
          push(key, {
            id: child.id,
            kind: 'child',
            title: t('bulk.childTitle', { id: String(child.id).slice(0, 8) }),
            full: child.id,
            updatedAt: typeof child.createdAt === 'number' ? child.createdAt : 0,
            archived: false,
            running: false,
            open: false,
            parentSession: parentId,
            cwd: typeof child.cwd === 'string' ? child.cwd : '',
            note: parentTitle === undefined ? t('bulk.childOrphan') : t('bulk.childOf', { parent: parentTitle }),
          })
        }

        const out = []
        for (const key of order) {
          const bucket = buckets.get(key)
          if (bucket === undefined || bucket.rows.length === 0) continue
          out.push({
            ...bucket,
            rows: [...bucket.rows].sort((left, right) => right.updatedAt - left.updatedAt),
          })
        }
        return out
      }, [workspaceItems, sessions, children, byId, t])

      const allRows = useMemo(() => groups.flatMap(group => group.rows), [groups])
      const selectable = useMemo(() => allRows.filter(row => !row.running && !row.open), [allRows])

      const [selected, setSelected] = useState(() => new Set())
      const [deleting, setDeleting] = useState(false)
      const [failure, setFailure] = useState(null)
      const [confirmGroup, setConfirmGroup] = useState(null)

      // A removed row must not stay in the selection; the live list updates on
      // its own, so prune against the current model instead of tracking replies.
      const liveIds = useMemo(() => new Set(allRows.map(row => row.id)), [allRows])
      useEffect(() => {
        setSelected((current) => {
          let changed = false
          const next = new Set()
          for (const id of current) {
            if (liveIds.has(id)) next.add(id)
            else changed = true
          }
          return changed ? next : current
        })
      }, [liveIds])

      const toggle = (id) => {
        setSelected((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const toggleGroup = (rows) => {
        const target = rows.filter(row => !row.running && !row.open)
        setSelected((current) => {
          const next = new Set(current)
          const all = target.every(row => next.has(row.id))
          for (const row of target) {
            if (all) next.delete(row.id)
            else next.add(row.id)
          }
          return next
        })
      }
      const close = () => {
        if (deleting) return
        closeBulk()
      }

      /**
       * Remove one batch and fold the answer back into the dialog.
       * @param targetIds - the Sessions to delete.
       */
      const removeIds = (targetIds) => {
        if (targetIds.length === 0 || deleting) return
        setDeleting(true)
        setFailure(null)
        sendDelete(targetIds).then((payload) => {
          setDeleting(false)
          setConfirmGroup(null)
          const removed = new Set(Array.isArray(payload?.removed) ? payload.removed : [])
          const failed = Array.isArray(payload?.results) ? payload.results.filter(row => row?.ok !== true) : []
          setSelected(current => new Set([...current].filter(id => !removed.has(id))))
          if (failed.length === 0) return
          const reasons = [...new Set(failed.map(row => reasonFor(row, t)))].join('；')
          setFailure(t('bulk.failed', { count: failed.length, detail: reasons }))
        }).catch((reason) => {
          setDeleting(false)
          setFailure(t('error.failed', { detail: reason instanceof Error ? reason.message : String(reason) }))
        })
      }

      const rowNode = row => h('label', { key: row.id, className: 'ca-row' },
        h('input', {
          type: 'checkbox',
          checked: selected.has(row.id),
          disabled: deleting || row.open || row.running,
          onChange: () => toggle(row.id),
        }),
        h('span', { className: 'ca-name', title: row.full === '' ? row.title : row.full }, row.title),
        row.kind === 'child' ? h('span', { className: 'ca-tag' }, t('bulk.childTag')) : null,
        row.archived ? h('span', { className: 'ca-tag' }, t('bulk.archivedTag')) : null,
        row.open
          ? h('span', { className: 'ca-time' }, t('bulk.openHint'))
          : row.running
            ? h('span', { className: 'ca-time' }, t('reason.busy'))
            : h('span', { className: 'ca-time' }, row.note !== ''
              ? row.note + ' · ' + new Date(row.updatedAt).toLocaleDateString()
              : new Date(row.updatedAt).toLocaleString()))

      const groupNode = (group) => {
        const groupSelectable = group.rows.filter(row => !row.running && !row.open)
        const picked = groupSelectable.filter(row => selected.has(row.id)).length
        const all = groupSelectable.length > 0 && picked === groupSelectable.length
        const confirming = confirmGroup === group.key
        return h('div', { key: group.key === UNGROUPED ? 'ungrouped' : group.key, className: 'ca-group-box' },
          h('div', { className: 'ca-group' },
            h('input', {
              type: 'checkbox',
              checked: all,
              disabled: deleting || groupSelectable.length === 0,
              'aria-label': group.label,
              ref: (node) => {
                if (node !== null) node.indeterminate = picked > 0 && !all
              },
              onChange: () => toggleGroup(group.rows),
            }),
            h('span', { className: 'ca-group-name', title: group.path === '' ? group.label : group.path }, group.label),
            h('span', { className: 'ca-group-count' }, t('bulk.workspaceCount', { count: group.rows.length })),
            picked > 0 ? h('span', { className: 'ca-group-count' }, t('bulk.selectedCount', { count: picked })) : null,
            h('button', {
              type: 'button',
              className: 'ca-danger',
              disabled: deleting || groupSelectable.length === 0 || confirming,
              onClick: () => setConfirmGroup(confirming ? null : group.key),
            }, t('bulk.deleteGroup'))),
          confirming
            ? h('div', { className: 'ca-confirm' },
                h('span', null, t('bulk.groupConfirm', { label: group.label, count: groupSelectable.length })),
                h('button', {
                  type: 'button',
                  className: 'ca-danger',
                  disabled: deleting,
                  onClick: () => removeIds(groupSelectable.map(row => row.id)),
                }, deleting ? t('dialog.deleting') : t('bulk.groupConfirmYes', { count: groupSelectable.length })),
                h('button', {
                  type: 'button',
                  disabled: deleting,
                  onClick: () => setConfirmGroup(null),
                }, t('cancel')))
            : null,
          group.rows.map(rowNode))
      }

      const styles = h('style', null, [
        // The shared modal is a 380px confirmation box; this panel is a list, so
        // it claims more width and never grows past the viewport: the rows scroll
        // inside `.ca-list`, whose height follows the window.
        '.ca-dialog{width:min(600px,100%);max-height:calc(100vh - 48px)}',
        '.ca-toolbar{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.ca-toolbar span.ca-fill{flex:1}',
        '.ca-toolbar button{font:inherit;color:var(--dsw-alias-brand-primary);background:none;border:none;padding:0;cursor:pointer}',
        '.ca-toolbar button:disabled{color:var(--dsw-alias-state-idle-primary);cursor:default}',
        // One scroll host for every workspace section: groups with many rows keep
        // the panel inside the viewport instead of pushing the footer off-screen.
        '.ca-list{max-height:max(160px, min(58vh, 520px, calc(100vh - 260px)));overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:2px 0}',
        '.ca-group-box+.ca-group-box{border-top:1px solid var(--dsw-alias-border-l1)}',
        // Sticky section headers stay readable while the member rows scroll.
        '.ca-group{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-layer-2);display:flex;align-items:center;gap:8px;padding:8px 10px 4px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.ca-group-name{font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:40%}',
        '.ca-group-count{white-space:nowrap}',
        '.ca-group button{margin-left:auto;font:inherit;font-size:12px;background:none;border:none;padding:0;cursor:pointer;white-space:nowrap}',
        '.ca-group button.ca-danger{color:var(--dsw-alias-state-error-primary)}',
        '.ca-group button:disabled{color:var(--dsw-alias-state-idle-primary);cursor:default}',
        '.ca-confirm{display:flex;align-items:center;gap:8px;padding:6px 10px;margin:2px 10px 6px;font-size:12px;background:var(--dsw-alias-bg-layer-2);border-radius:6px;color:var(--dsw-alias-label-secondary)}',
        '.ca-confirm span{flex:1;min-width:0}',
        '.ca-confirm button{font:inherit;font-size:12px;background:none;border:none;padding:0;cursor:pointer;white-space:nowrap;color:var(--dsw-alias-brand-primary)}',
        '.ca-confirm button.ca-danger{color:var(--dsw-alias-state-error-primary)}',
        '.ca-confirm button:disabled{color:var(--dsw-alias-state-idle-primary);cursor:default}',
        '.ca-row{display:flex;align-items:center;gap:8px;padding:5px 10px 5px 28px;font-size:13px;cursor:pointer}',
        '.ca-row:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.ca-row span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.ca-row span.ca-name{flex:1;min-width:0}',
        '.ca-row span.ca-tag{flex:none;font-size:11px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}',
        '.ca-row span.ca-time{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      ].join(''))

      const toolbar = h('div', { className: 'ca-toolbar' },
        h('span', null, t('bulk.desc', { count: selected.size })),
        h('span', { className: 'ca-fill' }),
        h('button', {
          type: 'button',
          disabled: deleting || selectable.length === 0,
          onClick: () => setSelected(new Set(selectable.map(row => row.id))),
        }, t('bulk.selectAll')),
        h('button', {
          type: 'button',
          disabled: deleting || selected.size === 0,
          onClick: () => setSelected(new Set()),
        }, t('bulk.clear')))

      const listBox = groups.length === 0
        ? h('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary)' } },
            spacesLoading ? t('bulk.loading') : t('bulk.empty'))
        : h('div', { className: 'ca-list', role: 'group' }, groups.map(groupNode))

      return h(primitives.Modal, {
        open: true,
        onClose: close,
        closeLabel: t('close'),
        title: t('bulk.title'),
        className: 'ca-dialog',
        footer: h(React.Fragment, null,
          h(primitives.Button, { variant: 'outline', disabled: deleting, onClick: close }, t('cancel')),
          h(primitives.Button, {
            variant: 'outline',
            disabled: deleting || selected.size === 0,
            onClick: () => removeIds([...selected]),
            style: { color: 'var(--dsw-alias-state-error-primary)' },
          }, deleting
            ? t('bulk.deleting', { count: selected.size })
            : t('bulk.confirm', { count: selected.size }))),
      }, h('div', null, styles, toolbar, listBox), failure === null ? null : h(ErrorLine, null, failure))
    }

    /**
     * The sidebar-foot entry that opens the deletion panel.
     * @param props - the host's wide/compact flag and copy.
     * @returns the button.
     */
    function BulkDeleteEntry(props) {
      const { t, wide } = props
      return h(primitives.Tooltip, { label: t('action.bulk'), side: 'top', align: 'start', delayMs: 400 },
        h('button', {
          type: 'button',
          'aria-label': t('action.bulk'),
          onClick: () => openBulk(),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            width: 'auto',
            maxWidth: '100%',
            padding: '6px 8px',
            border: 'none',
            borderRadius: '8px',
            background: 'none',
            color: 'var(--dsw-alias-label-secondary)',
            font: 'inherit',
            fontSize: '13px',
            cursor: 'pointer',
          },
          onMouseEnter: (event) => {
            event.currentTarget.style.background = 'var(--dsw-alias-bg-layer-2)'
            event.currentTarget.style.color = 'var(--dsw-alias-label-primary)'
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.background = 'none'
            event.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
          },
        },
        h(primitives.IconTrashOutlineRegular, { size: 14 }),
        wide === false ? null : h('span', null, t('action.bulk'))))
    }

    /**
     * The conversation menu row: `...` -> Delete conversation.
     * @param props - owner share (`sessionId`, `displayTitle`), the menu hook, and copy.
     * @returns the row.
     */
    function DeleteSessionMenuItem(props) {
      const { sessionId, displayTitle, t } = props
      const [, setMenuOpen] = props.useMenuOpenState()
      return h(primitives.MenuItemButton, {
        icon: h(primitives.IconTrashOutlineRegular, { size: 14 }),
        danger: true,
        separatorBefore: true,
        onSelect: () => {
          setMenuOpen(false)
          openSingle(sessionId, displayTitle)
        },
      }, t('menu.delete'))
    }

    return {
      inject: ['slots', 'locale'],
      /**
       * Register copy, the menu row, the sidebar-foot entry, and the dialogs.
       * @param ctx - client plugin context.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'conversation-admin: dictionaries')
        const t = ctx.locale.bind(NS)

        // Order 500 keeps the row after the shipped archive (400) and id (450)
        // rows; `separatorBefore` sets the destructive action apart.
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'conversation-admin.delete',
          order: 500,
          locale: NS,
          label: () => t('menu.delete'),
        }, DeleteSessionMenuItem))

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'conversation-admin.bulk',
          order: 40,
          locale: NS,
          label: () => t('action.bulk'),
        }, BulkDeleteEntry))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'conversation-admin.delete-dialog',
          order: 900,
          locale: NS,
          label: () => t('dialog.title'),
        }, DeleteSessionDialog))
      },
    }
  },
})
