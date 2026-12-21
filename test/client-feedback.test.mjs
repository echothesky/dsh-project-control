import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const CLIENT_SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flatten(value, target = []) {
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, target)
  } else if (value !== null && value !== undefined && value !== false && value !== true) {
    target.push(value)
  }
  return target
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return String(node)
  return node.children.map(textOf).join('')
}

function hasClass(node, name) {
  return String(node?.props?.className ?? '')
    .split(/\s+/)
    .includes(name)
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function findHostNode(root, predicate) {
  let found = null
  walk(root, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}

function allHostNodes(root, predicate) {
  const found = []
  walk(root, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

/** Load the real browser bundle in a VM with a tiny hooks renderer and fake fetch. */
function createClientHarness({ state, fetchImpl }) {
  const styleElements = []
  const document = {
    head: {
      appendChild(element) {
        styleElements.push(element)
        return element
      },
    },
    getElementById(id) {
      return styleElements.find((element) => element.id === id) ?? null
    },
    createElement(tagName) {
      return { tagName: tagName.toUpperCase(), id: '', textContent: '' }
    },
  }
  const timers = new Map()
  let timerSeq = 0
  const fetchCalls = []
  const scrollCalls = []
  const focusCalls = []

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          sandbox.definition = definition
        },
      },
      matchMedia() {
        return { matches: false }
      },
    },
    document,
    AbortController,
    console,
    setTimeout(callback, ms) {
      timerSeq += 1
      timers.set(timerSeq, { callback, ms })
      return timerSeq
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    async fetch(url, init = {}) {
      fetchCalls.push({ url: String(url), init })
      return fetchImpl(String(url), init)
    },
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  assert.ok(sandbox.definition, 'client bundle registers through __ModuleLoader__')

  let currentInstance = null
  let rootComponent = null
  let tree = null
  const rootInstance = { hooks: [], index: 0, pendingEffects: [], scheduled: false }

  const schedule = () => {
    if (rootInstance.scheduled) return
    rootInstance.scheduled = true
    queueMicrotask(() => {
      rootInstance.scheduled = false
      render()
    })
  }

  const sameDeps = (left, right) => {
    if (!left || !right || left.length !== right.length) return false
    return left.every((value, index) => Object.is(value, right[index]))
  }

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: flatten(children) }
    },
    useState(initial) {
      const instance = currentInstance
      const index = instance.index++
      if (!(index in instance.hooks)) {
        instance.hooks[index] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (update) => {
        const previous = instance.hooks[index]
        const next = typeof update === 'function' ? update(previous) : update
        if (Object.is(previous, next)) return
        instance.hooks[index] = next
        schedule()
      }
      return [instance.hooks[index], setState]
    },
    useRef(initial) {
      const instance = currentInstance
      const index = instance.index++
      if (!(index in instance.hooks)) instance.hooks[index] = { current: initial }
      return instance.hooks[index]
    },
    useMemo(factory, deps) {
      const instance = currentInstance
      const index = instance.index++
      const previous = instance.hooks[index]
      if (!previous || !sameDeps(previous.deps, deps)) {
        instance.hooks[index] = { value: factory(), deps }
      }
      return instance.hooks[index].value
    },
    useEffect(effect, deps) {
      const instance = currentInstance
      const index = instance.index++
      const previous = instance.hooks[index]
      if (!previous || deps === undefined || !sameDeps(previous.deps, deps)) {
        instance.pendingEffects.push({ index, effect, deps })
      }
    },
  }

  function attachRef(host) {
    const ref = host.props.ref
    if (!ref || typeof ref !== 'object') return
    const hasAutofocus = findHostNode(host, (node) => node.props?.['data-dsh-pc-autofocus'] === 'true') !== null
    ref.current = {
      scrollIntoView(options) {
        scrollCalls.push({ className: host.props.className ?? '', options })
      },
      focus(options) {
        focusCalls.push({ target: host.props.className || host.type, options })
      },
      querySelector(selector) {
        if (!hasAutofocus || !String(selector).includes('data-dsh-pc-autofocus')) return null
        return {
          focus(options) {
            focusCalls.push({ target: 'title-input', options })
          },
        }
      },
    }
  }

  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderNode).filter((item) => item !== null)
    if (typeof node !== 'object') return String(node)
    if (typeof node.type === 'function') {
      const previous = currentInstance
      currentInstance = { hooks: [], index: 0, pendingEffects: [] }
      try {
        const output = node.type({
          ...node.props,
          children: node.children.length === 1 ? node.children[0] : node.children,
        })
        return renderNode(output)
      } finally {
        currentInstance = previous
      }
    }
    const children = node.children.map(renderNode).filter((item) => item !== null)
    const host = { type: node.type, props: node.props ?? {}, children }
    attachRef(host)
    return host
  }

  function render() {
    if (rootComponent === null) return
    currentInstance = rootInstance
    rootInstance.index = 0
    rootInstance.pendingEffects = []
    let output
    try {
      output = rootComponent({ sessionId: 'session-ui' })
      tree = renderNode(output)
    } finally {
      currentInstance = null
    }
    const pendingEffects = rootInstance.pendingEffects
    rootInstance.pendingEffects = []
    for (const pending of pendingEffects) {
      const previous = rootInstance.hooks[pending.index]
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = pending.effect()
      rootInstance.hooks[pending.index] = {
        deps: pending.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : null,
      }
    }
  }

  const definition = sandbox.definition
  const plugin = definition.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected browser module: ${id}`)
  })
  const messages = {}
  const registered = {}
  const ctx = {
    locale: {
      register(namespace, language, catalog) {
        messages[language] = { ...(messages[language] ?? {}), ...catalog }
      },
      bind() {
        return (key) => messages.zh?.[key] ?? messages.en?.[key] ?? key
      },
    },
    slots: {
      inject(_name, callback) {
        callback()
      },
      register(options, component) {
        registered.options = options
        registered.component = component
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  rootComponent = registered.component
  assert.ok(rootComponent, 'project memory conversation view is registered')
  render()

  async function settle() {
    for (let index = 0; index < 8; index += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  async function click(node) {
    assert.ok(node, 'click target exists')
    assert.equal(typeof node.props.onClick, 'function', 'click target has an onClick handler')
    node.props.onClick({
      stopPropagation() {},
      preventDefault() {},
      target: node,
      currentTarget: node,
    })
    await settle()
  }

  return {
    ctx,
    plugin,
    styleElements,
    timers,
    fetchCalls,
    scrollCalls,
    focusCalls,
    get tree() {
      return tree
    },
    settle,
    click,
    render,
    async fireTimers() {
      const pending = [...timers.entries()]
      timers.clear()
      for (const [, timer] of pending) timer.callback()
      await settle()
    },
  }
}

function makeState(entries = []) {
  return {
    projectDir: 'C:/demo/project',
    counts: { total: entries.length, active: entries.filter((entry) => entry.status === 'active').length },
    brief: { chars: 120 },
    binding: { moduleId: 'core', source: 'path' },
    entries,
    modules: [],
    handoff: null,
    graph: null,
    autoRecall: null,
    briefHistory: null,
  }
}

function entry(overrides = {}) {
  return {
    id: 'dec-1',
    type: 'decision',
    title: 'Decision one',
    status: 'active',
    summary: 'First summary',
    path: 'entries/decision/dec-1.md',
    module: 'core',
    tags: ['ui'],
    scope: ['web'],
    updated: '2026-12-21T00:00:00.000Z',
    confidence: 0.9,
    reviewAfter: null,
    expiresAt: null,
    key: null,
    version: null,
    breaking: null,
    migration: null,
    ...overrides,
  }
}

function button(root, text) {
  return allHostNodes(root, (node) => node.type === 'button').find((node) => textOf(node).trim() === text) ?? null
}

function statusToast(root) {
  return findHostNode(root, (node) => node.props?.role === 'status' && hasClass(node, 'dsh-pc-toast')) ?? null
}

function alertToast(root) {
  return findHostNode(root, (node) => node.props?.role === 'alert' && hasClass(node, 'dsh-pc-toast')) ?? null
}

test('client panel injects interaction styles, exposes pressed/expanded state and loads row body with feedback', async () => {
  const entryBody = deferred()
  let stateFetches = 0
  const harness = createClientHarness({
    state: makeState([
      entry(),
      entry({
        id: 'con-1',
        type: 'constraint',
        title: 'Constraint two',
        summary: 'Second summary',
        path: 'entries/constraint/con-1.md',
        tags: [],
        scope: [],
        confidence: null,
      }),
    ]),
    async fetchImpl(url) {
      if (url.startsWith('/dsh-project/api/state')) {
        stateFetches += 1
        return jsonResponse({
          ok: true,
          ...makeState([
            entry(),
            entry({
              id: 'con-1',
              type: 'constraint',
              title: 'Constraint two',
              summary: 'Second summary',
              path: 'entries/constraint/con-1.md',
              tags: [],
              scope: [],
              confidence: null,
            }),
          ]),
        })
      }
      if (url.startsWith('/dsh-project/api/entry')) return entryBody.promise
      throw new Error(`unexpected request ${url}`)
    },
  })
  await harness.settle()

  assert.equal(stateFetches, 1)
  assert.equal(harness.styleElements.length, 1)
  const css = harness.styleElements[0].textContent
  assert.equal(harness.styleElements[0].id, 'dsh-project-control-feedback-styles')
  for (const marker of [
    '.dsh-pc-btn:hover:not(:disabled)',
    '.dsh-pc-btn:active:not(:disabled)',
    '.dsh-pc-btn:focus-visible',
    '.dsh-pc-btn:disabled',
    '.dsh-pc-btn[aria-busy="true"]',
    '.dsh-pc-row[aria-expanded="true"]',
    '.dsh-pc-toast-layer',
    'position: fixed',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.ok(css.includes(marker), `bundle styles include ${marker}`)
  }

  const add = button(harness.tree, '新增条目')
  const exportButton = button(harness.tree, '重新导出技能')
  const refresh = button(harness.tree, '刷新')
  assert.ok(add && exportButton && refresh)
  for (const node of [add, exportButton, refresh]) {
    assert.ok(hasClass(node, 'dsh-pc-btn'), 'header actions use the shared button interaction class')
    assert.equal(node.props.disabled, false)
  }

  const chips = allHostNodes(harness.tree, (node) => node.type === 'button' && hasClass(node, 'dsh-pc-chip'))
  assert.equal(chips.length, 7)
  assert.equal(chips[0].props['aria-pressed'], 'true')
  assert.ok(textOf(chips[0]).includes('✓'))
  assert.equal(chips[1].props['aria-pressed'], 'false')

  const decisionChip = chips.find((node) => textOf(node).includes('决策'))
  await harness.click(decisionChip)
  const reRenderedChips = allHostNodes(harness.tree, (node) => node.type === 'button' && hasClass(node, 'dsh-pc-chip'))
  const activeDecisionChip = reRenderedChips.find((node) => textOf(node).includes('决策'))
  assert.equal(activeDecisionChip.props['aria-pressed'], 'true')
  assert.ok(textOf(activeDecisionChip).includes('✓'))
  assert.equal(allHostNodes(harness.tree, (node) => hasClass(node, 'dsh-pc-row')).length, 1)

  const allChip = reRenderedChips[0]
  await harness.click(allChip)
  const rows = allHostNodes(harness.tree, (node) => hasClass(node, 'dsh-pc-row'))
  assert.equal(rows.length, 2)
  assert.equal(rows[0].props['aria-expanded'], 'false')
  await harness.click(rows[0])
  const expandedRow = allHostNodes(harness.tree, (node) => hasClass(node, 'dsh-pc-row'))[0]
  assert.equal(expandedRow.props['aria-expanded'], 'true')
  assert.equal(expandedRow.props['aria-busy'], 'true')
  assert.ok(findHostNode(expandedRow, (node) => hasClass(node, 'dsh-pc-spinner')))
  assert.ok(textOf(expandedRow).includes('加载中…'))

  entryBody.resolve(
    jsonResponse({
      ok: true,
      path: 'entries/decision/dec-1.md',
      body: '---\nid: dec-1\n---\n\n## Decision\n\nFull body text',
    }),
  )
  await harness.settle()
  const loadedRow = allHostNodes(harness.tree, (node) => hasClass(node, 'dsh-pc-row'))[0]
  assert.equal(loadedRow.props['aria-expanded'], 'true')
  assert.equal(loadedRow.props['aria-busy'], undefined)
  assert.ok(textOf(loadedRow).includes('Full body text'))
})

test('quick actions show targeted busy feedback, block duplicate writes and surface visible success/error toasts', async () => {
  const firstReject = deferred()
  let stateData = makeState([entry()])
  let mutateCalls = 0
  let rejectCalls = 0
  const harness = createClientHarness({
    state: stateData,
    async fetchImpl(url, init = {}) {
      if (url.startsWith('/dsh-project/api/state')) return jsonResponse({ ok: true, ...stateData })
      if (url === '/dsh-project/api/mutate') {
        mutateCalls += 1
        const payload = JSON.parse(init.body)
        if (payload.action === 'reject') {
          rejectCalls += 1
          return firstReject.promise
        }
        if (payload.action === 'restore') {
          return jsonResponse({ ok: false, error: '只读会话不能写入' }, 403)
        }
      }
      throw new Error(`unexpected request ${url}`)
    },
  })
  await harness.settle()

  const reject = button(harness.tree, '否决')
  assert.ok(reject)
  await harness.click(reject)
  assert.equal(rejectCalls, 1)
  assert.equal(mutateCalls, 1)

  const busyReject = button(harness.tree, '否决中…')
  assert.ok(busyReject, 'clicked quick action immediately changes its own label')
  assert.equal(busyReject.props['aria-busy'], 'true')
  assert.equal(busyReject.props.disabled, true)
  assert.ok(hasClass(busyReject, 'dsh-pc-btn--small'))
  assert.ok(findHostNode(busyReject, (node) => hasClass(node, 'dsh-pc-spinner')))
  const otherAction = button(harness.tree, '编辑')
  assert.equal(otherAction.props.disabled, true)
  assert.equal(otherAction.props['aria-busy'], undefined)

  await harness.click(reject)
  assert.equal(rejectCalls, 1, 'a second click while busy does not send another mutation')

  stateData = makeState([entry({ status: 'rejected' })])
  firstReject.resolve(jsonResponse({ ok: true, action: 'reject', entry: { id: 'dec-1', status: 'rejected' } }))
  await harness.settle()

  assert.equal(button(harness.tree, '否决中…'), null)
  assert.equal(button(harness.tree, '恢复') !== null, true)
  const success = statusToast(harness.tree)
  assert.ok(success, 'success toast is rendered in the panel')
  assert.ok(textOf(success).includes('已否决该条目。'))
  assert.ok(textOf(success).includes('✓'))
  assert.ok(findHostNode(success, (node) => node.props?.['aria-label'] === '关闭提示'))
  assert.equal(harness.timers.size, 1)
  assert.equal([...harness.timers.values()][0].ms, 5000)

  await harness.fireTimers()
  assert.equal(statusToast(harness.tree), null, 'success toast auto-dismisses')

  await harness.click(button(harness.tree, '恢复'))
  const error = alertToast(harness.tree)
  assert.ok(error, 'failed action renders an alert toast')
  assert.ok(textOf(error).includes('只读会话不能写入'))
  assert.ok(textOf(error).includes('!'))
  assert.equal(harness.timers.size, 0, 'errors do not auto-dismiss')
  assert.ok(button(harness.tree, '恢复'), 'busy label clears after an error')
  assert.equal(button(harness.tree, '恢复').props['aria-busy'], undefined)

  await harness.fireTimers()
  assert.ok(alertToast(harness.tree), 'error remains until dismissed')
  const close = findHostNode(alertToast(harness.tree), (node) => node.props?.['aria-label'] === '关闭提示')
  await harness.click(close)
  assert.equal(alertToast(harness.tree), null)
})

test('refresh and re-export expose per-button busy labels, lock re-entry and report completion', async () => {
  let stateData = makeState([entry()])
  let stateFetches = 0
  let pendingRefresh = null
  let exportGate = null
  let exportCalls = 0
  const harness = createClientHarness({
    state: stateData,
    async fetchImpl(url, init = {}) {
      if (url.startsWith('/dsh-project/api/state')) {
        stateFetches += 1
        if (stateFetches === 2) {
          pendingRefresh = deferred()
          return pendingRefresh.promise
        }
        return jsonResponse({ ok: true, ...stateData })
      }
      if (url === '/dsh-project/api/mutate') {
        const payload = JSON.parse(init.body)
        if (payload.action === 'export') {
          exportCalls += 1
          exportGate = deferred()
          return exportGate.promise
        }
      }
      throw new Error(`unexpected request ${url}`)
    },
  })
  await harness.settle()
  assert.equal(stateFetches, 1)

  const refresh = button(harness.tree, '刷新')
  await harness.click(refresh)
  const refreshing = button(harness.tree, '刷新中…')
  assert.ok(refreshing)
  assert.equal(refreshing.props['aria-busy'], 'true')
  assert.equal(refreshing.props.disabled, true)
  assert.ok(findHostNode(refreshing, (node) => hasClass(node, 'dsh-pc-spinner')))
  assert.equal(stateFetches, 2)
  await harness.click(refresh)
  assert.equal(stateFetches, 2, 'refresh ignores clicks while loading')

  pendingRefresh.resolve(jsonResponse({ ok: true, ...stateData }))
  await harness.settle()
  assert.ok(button(harness.tree, '刷新'))
  assert.equal(button(harness.tree, '刷新').props['aria-busy'], undefined)
  const refreshedToast = statusToast(harness.tree)
  assert.ok(refreshedToast && textOf(refreshedToast).includes('已刷新。'))
  await harness.click(findHostNode(refreshedToast, (node) => node.props?.['aria-label'] === '关闭提示'))
  assert.equal(statusToast(harness.tree), null)

  const exportButton = button(harness.tree, '重新导出技能')
  await harness.click(exportButton)
  const exporting = button(harness.tree, '重新导出中…')
  assert.ok(exporting)
  assert.equal(exporting.props['aria-busy'], 'true')
  assert.equal(exporting.props.disabled, true)
  assert.ok(findHostNode(exporting, (node) => hasClass(node, 'dsh-pc-spinner')))
  assert.equal(exportCalls, 1)
  await harness.click(exportButton)
  assert.equal(exportCalls, 1, 're-export ignores repeated clicks while running')
  assert.equal(button(harness.tree, '新增条目').props.disabled, true)

  exportGate.resolve(jsonResponse({ ok: true, written: [{ name: 'a' }, { name: 'b' }] }))
  await harness.settle()
  assert.ok(button(harness.tree, '重新导出技能'))
  assert.equal(button(harness.tree, '重新导出技能').props['aria-busy'], undefined)
  const exportedToast = statusToast(harness.tree)
  assert.ok(exportedToast && textOf(exportedToast).includes('技能已重新导出。 (2)'))
})

test('opening, previewing and saving the editor focuses its target and gives localized busy and success feedback', async () => {
  let stateData = makeState([])
  let stateFetches = 0
  const previewGate = deferred()
  const saveGate = deferred()
  const bodies = []
  const harness = createClientHarness({
    state: stateData,
    async fetchImpl(url, init = {}) {
      if (url.startsWith('/dsh-project/api/state')) {
        stateFetches += 1
        return jsonResponse({ ok: true, ...stateData })
      }
      if (url === '/dsh-project/api/mutate') {
        const payload = JSON.parse(init.body)
        bodies.push(payload)
        if (payload.action === 'preview') return previewGate.promise
        if (payload.action === 'create') {
          stateData = makeState([entry({ id: 'dec-new', title: payload.entry.title })])
          return saveGate.promise
        }
      }
      throw new Error(`unexpected request ${url}`)
    },
  })
  await harness.settle()
  assert.equal(stateFetches, 1)

  await harness.click(button(harness.tree, '新增条目'))
  const editor = findHostNode(harness.tree, (node) => hasClass(node, 'dsh-pc-panel-target') && node.type === 'section')
  assert.ok(editor, 'editor opens after clicking add')
  assert.equal(editor.props['aria-label'], '新增记忆条目')
  assert.equal(editor.props.tabIndex, -1)
  assert.ok(harness.scrollCalls.some((call) => call.className === 'dsh-pc-panel-target'))
  assert.ok(harness.focusCalls.some((call) => call.target === 'title-input' && call.options?.preventScroll === true))

  const titleInput = findHostNode(editor, (node) => node.type === 'input' && node.props?.['data-dsh-pc-autofocus'] === 'true')
  assert.ok(titleInput)
  titleInput.props.onChange({ target: { value: 'New editable decision' } })
  await harness.settle()

  const preview = button(harness.tree, '预览 diff')
  assert.ok(preview && hasClass(preview, 'dsh-pc-btn--secondary'))
  await harness.click(preview)
  const previewing = button(harness.tree, '处理中…')
  assert.ok(previewing)
  assert.equal(previewing.props['aria-busy'], 'true')
  assert.ok(findHostNode(previewing, (node) => hasClass(node, 'dsh-pc-spinner')))
  assert.equal(button(harness.tree, '保存').props.disabled, true)
  assert.equal(button(harness.tree, '取消').props.disabled, true)

  previewGate.resolve(
    jsonResponse({
      ok: true,
      diff: [{ type: 'add', text: 'title: New editable decision' }],
      summary: { added: 1, removed: 0 },
    }),
  )
  await harness.settle()
  assert.equal(button(harness.tree, '预览 diff').props['aria-busy'], undefined)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].entry.title, 'New editable decision')
  const diffPanel = findHostNode(
    harness.tree,
    (node) => node.type === 'section' && node.props?.role === 'region' && hasClass(node, 'dsh-pc-panel-target'),
  )
  assert.ok(diffPanel, 'diff preview panel is mounted')
  assert.ok(textOf(diffPanel).includes('title: New editable decision'))
  const previewToast = statusToast(harness.tree)
  assert.ok(previewToast && textOf(previewToast).includes('预览已更新，尚未保存。'))
  assert.ok(harness.scrollCalls.filter((call) => call.className === 'dsh-pc-panel-target').length >= 2)
  assert.ok(harness.focusCalls.some((call) => call.target === 'dsh-pc-panel-target'))

  const save = button(harness.tree, '保存')
  assert.ok(save && hasClass(save, 'dsh-pc-btn--primary'))
  await harness.click(save)
  const saving = button(harness.tree, '保存中…')
  assert.ok(saving)
  assert.equal(saving.props['aria-busy'], 'true')
  assert.ok(findHostNode(saving, (node) => hasClass(node, 'dsh-pc-spinner')))
  assert.equal(button(harness.tree, '预览 diff').props.disabled, true)

  saveGate.resolve(
    jsonResponse({
      ok: true,
      id: 'dec-new',
      diff: [{ type: 'add', text: 'title: New editable decision' }],
      summary: { added: 1, removed: 0 },
    }),
  )
  await harness.settle()
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1].action, 'create')
  assert.equal(bodies[1].entry.title, 'New editable decision')
  assert.equal(button(harness.tree, '保存'), null, 'editor closes after save')
  assert.ok(button(harness.tree, '编辑'), 'reloaded entries include the created row')
  const savedToast = statusToast(harness.tree)
  assert.ok(savedToast && textOf(savedToast).includes('已新增条目： dec-new'))
  assert.equal(stateFetches, 2)
})
