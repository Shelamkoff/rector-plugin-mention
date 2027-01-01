import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createMentionPlugin } from '@shelamkoff/rector-plugin-mention'

test('replacing a mention search retires stale results, keyboard selection and the popup together', async t => {
  const { window } = new JSDOM('<div contenteditable="true">@ad</div>', { pretendToBeVisual: true })
  const { document, AbortController, KeyboardEvent } = window
  // jsdom has no layout. Scrolling does not participate in the selection.
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const anchor = document.querySelector('div')
  const lifetime = new AbortController()
  const pending = []
  const commits = []
  const selected = []
  const plugin = createMentionPlugin({
    debounceDelay: 0,
    searchFunction(query, cursor, { signal }) {
      return new Promise(resolve => pending.push({ query, cursor, signal, resolve }))
    },
    onMentionSelect: item => selected.push(item),
  })
  const runtime = plugin.setup({
    ownerDocument: document, signal: lifetime.signal, t: (_, fallback) => fallback,
    showPopup(_, element, dispose) {
      document.body.append(element)
      return { close() {
        if (!element.isConnected) return
        element.remove()
        dispose()
      } }
    },
  })
  t.after(() => { runtime.destroy(); lifetime.abort(); window.close() })
  const session = query => ({
    anchor, range: { start: 0, end: query.length + 1 }, query,
    commit(data, options) { commits.push({ data, options }); return true },
    cancel() {},
  })
  const tick = () => new Promise(resolve => window.setTimeout(resolve, 0))
  const first = session('a')
  runtime.onTriggerQuery(first)
  await tick()
  const current = session('ad')
  runtime.onTriggerQuery(current)
  await tick()
  assert.deepEqual(pending.map(r => r.query), ['a', 'ad'])
  assert.equal(pending[0].signal.aborted, true)
  pending[1].resolve([{ id: 8, name: 'Adam' }, { id: 21, name: 'Ada', details: 'Editor' }])
  await tick()
  pending[0].resolve([{ id: 1, name: 'Obsolete' }])
  await tick()
  const options = () => [...document.querySelectorAll('[role=option]')]
  assert.equal(options().length, 2)
  assert.match(options()[1].textContent, /Ada/)
  const key = (key, target = current) => runtime.onTriggerKeydown(new KeyboardEvent('keydown', { key }), target)
  assert.equal(key('Enter', first), 'pass')
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent('keydown', { key: 'Enter', ...flags })
    assert.equal(runtime.onTriggerKeydown(event, current), 'pass')
    assert.deepEqual(commits, [])
  }
  assert.equal(anchor.getAttribute('aria-activedescendant'), options()[0].id)
  assert.equal(key('ArrowDown'), 'handled')
  assert.equal(key('Enter'), 'handled')
  assert.deepEqual(commits, [{ data: { id: '21', name: 'Ada' }, options: { trailingText: '\u00a0' } }])
  assert.deepEqual(selected, [{ id: 21, name: 'Ada' }])
  assert.equal(document.querySelector('[role=listbox]'), null)
  runtime.onTriggerQuery(session('late'))
  await tick()
  runtime.onTriggerCancel()
  assert.equal(pending[2].signal.aborted, true)
  pending[2].resolve([{ id: 2, name: 'Late' }])
  await tick()
  assert.equal(options().length, 0)
  assert.equal(commits.length, 1)
})

function popupFixture(t, options = {}) {
  const { window } = new JSDOM('<div contenteditable="true">@ad</div>')
  const { document, AbortController } = window
  const anchor = document.querySelector('div')
  const lifetime = new AbortController()
  const cleanups = []
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const commits = []
  const runtime = createMentionPlugin({ debounceDelay: 1000, ...options }).setup({
    ownerDocument: document, signal: lifetime.signal, t: (_, fallback) => fallback,
    showPopup(_, element, dispose) {
      document.body.append(element)
      cleanups.push(dispose)
      return { close() { element.remove() } }
    },
  })
  t.after(() => { runtime.destroy(); lifetime.abort(); window.close() })
  const query = text => runtime.onTriggerQuery({
    anchor, range: { start: 0, end: text.length + 1 }, query: text,
    commit(data) { commits.push(data); return true },
    cancel() {},
  })
  const tick = () => new Promise(resolve => window.setTimeout(resolve, 0))
  return { anchor, runtime, query, cleanups, document, commits, tick }
}

test('invalid optional metadata on another page leaves all mentions selectable', async t => {
  const { query, document, commits, tick } = popupFixture(t, {
    debounceDelay: 0,
    searchFunction: async (_, cursor) => cursor
      ? [{ id: 2, name: 'Bob', details: { toString: null } }, { id: 3, name: 'Cy', avatar: { toString: null } }]
      : { items: [{ id: 1, name: 'Ada', details: 'Editor' }], nextPageUrl: 'more' },
  })
  query('a')
  await tick()
  const list = document.querySelector('[role=listbox]')
  list.dispatchEvent(new document.defaultView.Event('scroll'))
  await tick()
  const rows = [...list.querySelectorAll('[role=option]')]
  assert.deepEqual(rows.map(row => row.querySelector('.oe-mention-name').textContent), ['Ada', 'Bob', 'Cy'])
  assert.equal(rows[0].querySelector('.oe-mention-details').textContent, 'Editor')
  assert.equal(rows[1].querySelector('.oe-mention-details'), null)
  assert.equal(rows[2].querySelector('img'), null)
  rows[2].click()
  assert.deepEqual(commits, [{ id: '3', name: 'Cy' }])
})

test('only an uncancelled click on a current mention option can commit a result', async t => {
  const { query, document, commits, tick } = popupFixture(t, {
    debounceDelay: 0,
    searchFunction: async () => [{ id: 1, name: 'Adam' }, { id: 2, name: 'Ada' }],
  })
  query('ad')
  await tick()
  const [first, second] = document.querySelectorAll('[role=option]')
  document.addEventListener('click', event => event.preventDefault(), { once: true, capture: true })
  first.click()
  assert.deepEqual(commits, [])
  document.body.append(first)
  first.click()
  assert.deepEqual(commits, [])
  second.click()
  assert.deepEqual(commits, [{ id: '2', name: 'Ada' }])
})

for (const attribute of ['class', 'role']) test(`an adopted mention row receives no further writes after ${attribute} changes`, async t => {
  const custom = () => document.createElement('adopted-row')
  const { query, document, commits, tick } = popupFixture(t, {
    debounceDelay: 0,
    searchFunction: async query => query ? [{ id: 8, name: 'Adam' }] : [],
    renderItem: custom, renderLoading: custom, renderNoResults: custom,
  })
  const host = document.createElement('aside')
  document.body.append(host)
  const { HTMLElement, customElements } = document.defaultView
  customElements.define('adopted-row', class extends HTMLElement {
    static observedAttributes = [attribute]
    attributeChangedCallback() {
      if (!this.parentNode) host.append(this)
    }
  })
  query('')
  assert.equal(document.querySelector('[role=listbox]').textContent, 'Loading...')
  await tick()
  assert.equal(document.querySelector('[role=listbox]').textContent, 'No results')
  query('ad')
  await tick()
  assert.equal(host.childElementCount, 4)
  if (attribute === 'class') {
    for (const row of host.children) {
      assert.deepEqual(row.getAttributeNames(), ['class'])
      assert.equal(row.classList.contains('oe-mention-item--active'), false)
    }
  }
  const item = document.querySelector('[role=listbox] [role=option]')
  assert.match(item.textContent, /Adam/)
  item.click()
  assert.deepEqual(commits, [{ id: '8', name: 'Adam' }])
})

test('retiring a mention popup restores the field attributes and keeps newer host changes', t => {
  const { anchor, runtime, query } = popupFixture(t)
  anchor.setAttribute('aria-controls', 'host-list')
  anchor.setAttribute('aria-haspopup', 'menu')
  anchor.setAttribute('aria-expanded', 'false')
  anchor.setAttribute('aria-activedescendant', 'host-choice')
  query('a')
  assert.equal(anchor.getAttribute('aria-haspopup'), 'listbox')
  assert.equal(anchor.hasAttribute('aria-activedescendant'), false)
  anchor.setAttribute('aria-autocomplete', 'both')
  runtime.onTriggerCancel()
  assert.equal(anchor.getAttribute('aria-controls'), 'host-list')
  assert.equal(anchor.getAttribute('aria-haspopup'), 'menu')
  assert.equal(anchor.getAttribute('aria-expanded'), 'false')
  assert.equal(anchor.getAttribute('aria-activedescendant'), 'host-choice')
  assert.equal(anchor.getAttribute('aria-autocomplete'), 'both')
})

test('late cleanup of a replaced popup cannot clear a new mention session on the same field', t => {
  const { anchor, query, cleanups } = popupFixture(t)
  query('a')
  query('ad')
  const current = anchor.ownerDocument.querySelector('[role=listbox]')
  cleanups[0]()
  assert.equal(anchor.getAttribute('aria-controls'), current.id)
  assert.equal(anchor.getAttribute('aria-expanded'), 'true')
  cleanups[1]()
  assert.equal(anchor.hasAttribute('aria-controls'), false)
  assert.equal(anchor.hasAttribute('aria-expanded'), false)
})

test('mention edits preserve the supplementary trigger in plain text until the trigger itself is deleted', () => {
  const plugin = createMentionPlugin({ trigger: '🌀' })
  const data = Object.freeze({ id: 'm', name: 'Ada🙂' })
  const { editing } = plugin
  assert.deepEqual(plugin.insertion.createInitial(), { kind: 'text', text: '🌀' })
  assert.equal(plugin.toText(data), '🌀Ada🙂')
  assert.deepEqual(editing.handle({ position: 'after', inputType: 'deleteContentBackward' }, data),
    { kind: 'replace-text', text: '🌀Ada', caret: 5 })
  assert.deepEqual(editing.handle({ position: 'before', inputType: 'deleteContentForward' }, data),
    { kind: 'replace-text', text: 'Ada🙂', caret: 0 })
  const target = { start: 5, end: 7 }
  assert.equal(editing.handle({ position: 'inside', inputType: 'deleteContentBackward', deletionRange: target }, data), null)
  assert.deepEqual(editing.reconcileNative({ beforeText: '🌀Ada🙂', text: '🌀Ада' }, data),
    { kind: 'replace-text', text: '🌀Ада', caret: 5 })
  assert.equal(editing.handle({ position: 'inside', inputType: 'deleteWordBackward' }, data), null)
  assert.equal(editing.handle({ position: 'inside', inputType: 'historyUndo' }, data), null)
})
