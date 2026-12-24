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
