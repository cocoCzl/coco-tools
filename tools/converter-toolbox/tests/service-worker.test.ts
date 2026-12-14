import assert from 'node:assert/strict'
import test from 'node:test'

type Listener = () => void

test('工作台身份验证、连续点击、导航离开、跨窗口和旧关闭事件不误复用或删除登记', async () => {
  let action: Listener | undefined
  let removed: ((id: number) => void) | undefined
  let stored: number | undefined
  let created = 0
  let activated = 0
  let focused = 0
  let contexts: Array<{ tabId: number; windowId: number }> = []
  ;(globalThis as Record<string, unknown>).chrome = {
    action: {
      onClicked: {
        addListener(listener: Listener) {
          action = listener
        },
      },
    },
    runtime: {
      async getContexts(filter: { documentUrls: string[] }) {
        assert.deepEqual(filter.documentUrls, ['chrome-extension://test/index.html'])
        return contexts.slice()
      },
      getURL(path: string) {
        return `chrome-extension://test/${path}`
      },
    },
    storage: {
      session: {
        async get() {
          return stored === undefined ? {} : { workbenchTabId: stored }
        },
        async set(value: { workbenchTabId: number }) {
          stored = value.workbenchTabId
        },
        async remove() {
          stored = undefined
        },
      },
    },
    tabs: {
      async create() {
        created += 1
        const id = 41 + created
        contexts = [{ tabId: id, windowId: 7 + created }]
        return { id }
      },
      async update() {
        activated += 1
        return { windowId: contexts[0].windowId }
      },
      onRemoved: {
        addListener(listener: (id: number) => void) {
          removed = listener
        },
      },
    },
    windows: {
      async update(id: number) {
        assert.equal(id, contexts[0].windowId)
        focused += 1
      },
    },
  }
  await import(`../src/service-worker.ts?test=${Date.now()}`)
  action?.()
  action?.()
  action?.()
  await new Promise((resolve) => setImmediate(resolve))
  action?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(created, 1)
  assert.equal(activated, 1)
  assert.equal(focused, 1)
  contexts = []
  removed?.(42)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stored, undefined)
  action?.()
  removed?.(42) // Late close event is serialized after the new registration.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(created, 2)
  assert.equal(stored, 43)
  contexts = [] // The tab still exists, but has navigated to an ordinary page.
  action?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(created, 3)
  assert.equal(stored, 44)
  assert.equal(activated, 1)
  await import(`../src/service-worker.ts?restart=${Date.now()}`)
  action?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(created, 3)
  assert.equal(activated, 2)
  assert.equal(focused, 2)
})

test('身份 API 缺失或失败时安全新建，缓存和窗口聚焦失败不重复建页', async () => {
  let action: Listener = () => {}
  let api: 'missing' | 'failed' | 'working' = 'missing'
  let readFails = false
  let writeFails = false
  let focusFails = false
  let contexts: Array<{ tabId: number; windowId: number }> = []
  let created = 0
  let activated = 0
  let currentWindow = 7
  let focusedWindow: number | undefined
  const runtime = {
    getURL: () => 'chrome-extension://test/index.html',
    get getContexts() {
      if (api === 'missing') return undefined
      return async () => {
        if (api === 'failed') throw new Error('context unavailable')
        return contexts
      }
    },
  }
  ;(globalThis as Record<string, unknown>).chrome = {
    action: {
      onClicked: {
        addListener: (listener: Listener) => {
          action = listener
        },
      },
    },
    runtime,
    storage: {
      session: {
        get: async () => {
          if (readFails) throw new Error('cache')
          return { workbenchTabId: 1 }
        },
        set: async () => {
          if (writeFails) throw new Error('cache')
        },
        remove: async () => {},
      },
    },
    tabs: {
      create: async () => {
        created++
        return { id: created }
      },
      update: async () => {
        activated++
        return { windowId: currentWindow }
      },
      onRemoved: { addListener() {} },
    },
    windows: {
      update: async (id: number) => {
        focusedWindow = id
        if (focusFails) throw new Error('window moved')
      },
    },
  }
  await import(`../src/service-worker.ts?failures=${Date.now()}`)
  const click = async () => {
    action()
    await new Promise((resolve) => setImmediate(resolve))
  }
  await click()
  assert.equal(created, 1)
  api = 'failed'
  await click()
  assert.equal(created, 2)
  api = 'working'
  contexts = [{ tabId: 1, windowId: 7 }]
  readFails = true
  await click()
  assert.equal(activated, 1)
  assert.equal(created, 2)
  readFails = false
  writeFails = true
  await click()
  assert.equal(activated, 2)
  assert.equal(created, 2)
  writeFails = false
  currentWindow = 9 // Tab moved after the context snapshot was taken.
  await click()
  assert.equal(focusedWindow, 9)
  assert.equal(activated, 3)
  assert.equal(created, 2)
  focusFails = true
  await click()
  assert.equal(activated, 4)
  assert.equal(created, 2)
})
