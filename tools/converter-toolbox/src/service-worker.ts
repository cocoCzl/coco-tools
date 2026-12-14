type Session = { workbenchTabId?: number }

declare const chrome: {
  action: { onClicked: { addListener(listener: () => void): void } }
  runtime: {
    getURL(path: string): string
    getContexts?(filter: {
      contextTypes: string[]
      documentUrls: string[]
    }): Promise<Array<{ tabId: number; windowId: number }>>
  }
  storage: {
    session: {
      get(keys: string[]): Promise<Session>
      set(value: Session): Promise<void>
      remove(key: string): Promise<void>
    }
  }
  tabs: {
    create(options: { url: string }): Promise<{ id?: number }>
    update(id: number, options: { active: boolean }): Promise<{ windowId: number }>
    onRemoved: { addListener(listener: (id: number) => void): void }
  }
  windows: { update(id: number, options: { focused: boolean }): Promise<void> }
}

const key = 'workbenchTabId'
let opening: Promise<void> | undefined
let pending = Promise.resolve()
function enqueue(work: () => Promise<void>): Promise<void> {
  const result = pending.then(work)
  pending = result.catch(() => {})
  return result
}
async function openWorkbench() {
  const session: Session = await chrome.storage.session.get([key]).catch(() => ({}))
  const url = chrome.runtime.getURL('index.html')
  // Only extension-owned TAB contexts can establish identity without tabs/host permissions.
  const contexts =
    typeof chrome.runtime.getContexts === 'function'
      ? await chrome.runtime
          .getContexts({ contextTypes: ['TAB'], documentUrls: [url] })
          .catch(() => [])
      : []
  contexts.sort(
    (a, b) =>
      Number(b.tabId === session.workbenchTabId) - Number(a.tabId === session.workbenchTabId),
  )
  for (const tab of contexts) {
    if (tab.tabId < 0) continue
    let windowId: number
    try {
      // A tab can move to another window after getContexts takes its snapshot.
      windowId = (await chrome.tabs.update(tab.tabId, { active: true })).windowId
    } catch {
      // The context may have closed while the action was being handled.
      continue
    }
    if (windowId >= 0) await chrome.windows.update(windowId, { focused: true }).catch(() => {})
    await chrome.storage.session.set({ [key]: tab.tabId }).catch(() => {})
    return
  }
  const tab = await chrome.tabs.create({ url })
  if (tab.id !== undefined) await chrome.storage.session.set({ [key]: tab.id }).catch(() => {})
}
function requestOpen() {
  if (!opening)
    opening = enqueue(openWorkbench).finally(() => {
      opening = undefined
    })
  return opening
}
chrome.action.onClicked.addListener(() => void requestOpen().catch(() => {}))
chrome.tabs.onRemoved.addListener(
  (id) =>
    void enqueue(async () => {
      const value = await chrome.storage.session.get([key])
      if (value.workbenchTabId === id) await chrome.storage.session.remove(key)
    }).catch(() => {}),
)
