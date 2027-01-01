import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createMentionPlugin } from '@shelamkoff/rector-plugin-mention'

function editor(t, options = {}, authority = {}) {
  const { window } = new JSDOM('<p contenteditable="true"></p>', { pretendToBeVisual: true })
  const { document } = window
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const field = document.querySelector('p')
  const lifetime = new window.AbortController()
  const pending = []
  const selected = []
  const resumed = []
  let data = { id: 'm', name: 'Ada' }
  const plugin = createMentionPlugin({
    debounceDelay: 0,
    searchFunction(query, cursor, { signal }) {
      return new Promise((resolve, reject) => pending.push({ query, cursor, signal, resolve, reject }))
    },
    onMentionSelect: value => selected.push(value),
    ...options,
  })
  const runtime = plugin.setup({
    ownerDocument: document, signal: lifetime.signal, t: (_, fallback) => fallback,
    resumeTrigger(anchor, text, caret) { resumed.push({ anchor, text, caret }) },
    showPopup(_, element, dispose) {
      document.body.append(element)
      return { close() {
        if (!element.isConnected) return
        element.remove()
        dispose()
      } }
    },
  })
  const widget = runtime.create('m', data, {
    blockId: 'p', fieldKey: 'text', signal: lifetime.signal, isReadOnly: () => false,
    getData: () => data,
    beginTask() {
      const controller = new window.AbortController()
      return {
        signal: controller.signal,
        cancel: () => controller.abort(),
        commit(change) {
          if (controller.signal.aborted) return false
          data = change(data)
          widget.update(data)
          return true
        },
      }
    },
    updateData(change) { data = change(data); widget.update(data) },
    commitDomMutation(change) { change() },
    ...authority,
  })
  widget.element.dataset.inlinePlugin = 'mention'
  field.append(widget.element)
  t.after(() => { widget.destroy(); runtime.destroy(); lifetime.abort(); window.close() })
  const tick = () => new Promise(resolve => window.setTimeout(resolve, 0))
  const edit = async name => {
    data = { ...data, name }
    widget.update(data)
    widget.afterNativeEdit({ text: '@' + name, caret: name.length + 1, labelChanged: true })
    await tick()
  }
  return { window, document, field, widget, tick, pending, selected, resumed, edit, current: () => data }
}

for (const state of ['read-only', 'revoked']) {
  test('a ' + state + ' edit cannot report a successful mention selection', async t => {
    let unavailable = false, writes = 0
    const { document, pending, selected, edit, tick, current } = editor(t, {}, {
      isReadOnly: () => state === 'read-only' && unavailable,
      updateData() { writes++ }, // A revoked occurrence silently skips the producer.
    })
    await edit('Ad')
    pending[0].resolve([{ id: 2, name: 'Adam' }])
    await tick()
    unavailable = true
    document.querySelector('[role=option]').click()
    assert.deepEqual(selected, [])
    assert.deepEqual(current(), { id: 'm', name: 'Ad' })
    assert.equal(writes, state === 'read-only' ? 0 : 1)
  })
}

test('read-only retires an open edit search and prevents late rows from becoming selectable', async t => {
  const { document, field, widget, pending, selected, edit, tick, current } = editor(t)
  await edit('Ad')
  assert.equal(pending[0].query, 'Ad')
  assert.ok(document.querySelector('[role=listbox]'))
  widget.setReadOnly(true)
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(document.querySelector('[role=listbox]'), null)
  assert.equal(field.hasAttribute('aria-activedescendant'), false)
  widget.setReadOnly(false)
  pending[0].resolve([{ id: 2, name: 'Adam' }])
  await tick()
  assert.equal(document.querySelector('[role=option]'), null)
  assert.deepEqual(selected, [])
  assert.deepEqual(current(), { id: 'm', name: 'Ad' })
  assert.equal(widget.element.textContent, '@Ad')
})

test('failed searches are reported separately from empty and canceled searches', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  const { document, edit, tick, pending } = editor(t)
  const status = () => document.querySelector('[role=status]')?.textContent
  await edit('Ad')
  pending[0].reject(new Error('offline'))
  await tick()
  assert.equal(status(), 'Could not load mentions')
  assert.equal(warning.mock.callCount(), 1)
  await edit('Ada')
  pending[1].resolve([])
  await tick()
  assert.equal(status(), 'No results')
  await edit('Ab')
  await edit('Abc')
  assert.equal(pending[2].signal.aborted, true)
  pending[2].reject(new Error('canceled'))
  pending[3].resolve([])
  await tick()
  assert.equal(status(), 'No results')
  assert.equal(warning.mock.callCount(), 1)
})

test('navigating mentions keeps the page loading status until the new options arrive', async t => {
  const { field, document, window, edit, tick, pending } = editor(t)
  const key = key => field.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }))
  const status = () => document.querySelector('[role=status]')?.textContent
  await edit('Ad')
  pending[0].resolve({ items: [{ id: 1, name: 'Ada' }, { id: 2, name: 'Adam' }], nextPageUrl: 'page-2' })
  await tick()
  key('ArrowDown')
  key('ArrowDown')
  assert.equal(pending[1].cursor, 'page-2')
  assert.equal(status(), 'Loading...')
  key('ArrowUp')
  assert.match(document.querySelector('[aria-selected=true]').textContent, /Ada/)
  assert.equal(status(), 'Loading...')
  key('ArrowDown')
  key('ArrowDown')
  assert.equal(pending.length, 2)
  assert.equal(document.querySelectorAll('[role=status]').length, 1)
  pending[1].resolve([{ id: 3, name: 'Adrian' }])
  await tick()
  assert.equal(status(), undefined)
  assert.equal(document.querySelectorAll('[role=option]').length, 3)
})

test('paging an edited mention retries a failed page and ignores stale choices after committing', async t => {
  const { field, document, window, widget, edit, tick, pending, selected, current } = editor(t)
  const key = key => {
    const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key })
    field.dispatchEvent(event)
    return event.defaultPrevented
  }
  await edit('Ad')
  pending[0].resolve({ items: [{ id: 'm', name: 'Ada' }], nextPageUrl: 'page-2' })
  await tick()
  const original = document.querySelector('[role=option]')
  assert.equal(original.getAttribute('aria-selected'), 'true')
  assert.equal(key('ArrowDown'), true)
  assert.equal(pending[1].cursor, 'page-2')
  pending[1].reject(new Error('offline'))
  await tick()
  assert.equal(document.querySelector('[role=status]').textContent, 'Could not load mentions')
  assert.match(document.querySelector('[role=listbox]').textContent, /Ada/)
  assert.equal(key('ArrowDown'), true)
  assert.equal(pending[2].cursor, 'page-2')
  pending[2].resolve({ items: [null, { id: 8, name: 'Adam' }, { id: {}, name: 'Invalid' }] })
  await tick()
  assert.equal(document.querySelectorAll('[role=option]').length, 2)
  assert.equal(key('ArrowDown'), true)
  assert.match(document.querySelector('[aria-selected=true]').textContent, /Adam/)
  assert.equal(key('Enter'), true)
  original.click()
  assert.deepEqual(current(), { id: '8', name: 'Adam' })
  assert.equal(widget.element.textContent, '@Adam')
  assert.deepEqual(selected, [{ id: 8, name: 'Adam' }])
  assert.equal(document.querySelector('[role=listbox]'), null)
})

test('copy preserves a backward label range and cut releases the edited text', t => {
  const { field, widget, current, window, resumed } = editor(t)
  const span = widget.element
  const select = (a, b) => window.getSelection().setBaseAndExtent(span.firstChild, a, span.firstChild, b)
  const clipboard = (type, data) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    field.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
  }
  select(4, 2)
  const values = []
  const output = {
    setData(format, text) { values.push([format, text]) },
    getData(format) { return values.findLast(([key]) => key === format)?.[1] ?? '' },
  }
  clipboard('copy', output)
  assert.equal(span.textContent, '@Ada')
  clipboard('cut', output)
  assert.deepEqual(values, [['text/plain', 'da'], ['text/plain', 'da']])
  assert.equal(field.textContent, '@A')
  assert.equal(span.isConnected, false)
  assert.deepEqual(current(), { id: 'm', name: 'Ada' })
  assert.deepEqual(resumed, [{ anchor: field, text: '@A', caret: 2 }])
})

test('paste ignores a moved caret and resumes autocomplete after a valid replacement', t => {
  const { field, widget, window, resumed } = editor(t)
  const span = widget.element
  const select = (a, b) => window.getSelection().setBaseAndExtent(span.firstChild, a, span.firstChild, b)
  const paste = getData => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { types: ['text/plain'], getData } })
    field.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
  }
  select(1, 4)
  paste(() => { select(3, 3); return 'other' })
  assert.equal(span.textContent, '@Ada')
  assert.equal(resumed.length, 0)
  select(2, 4)
  paste(() => 'nne')
  assert.equal(field.textContent, '@Anne')
  assert.equal(span.isConnected, false)
  assert.deepEqual(resumed, [{ anchor: field, text: '@Anne', caret: 5 }])
})

test('browser replacement releases the old identity and keeps the trigger', t => {
  const { field, widget, window, resumed } = editor(t)
  const text = widget.element.firstChild
  window.getSelection().setBaseAndExtent(text, 1, text, 4)
  const replace = new window.InputEvent('beforeinput', {
    inputType: 'insertReplacementText', data: 'Анна', bubbles: true, cancelable: true,
  })
  field.dispatchEvent(replace)
  assert.equal(replace.defaultPrevented, true)
  assert.equal(field.textContent, '@Анна')
  assert.equal(widget.element.isConnected, false)
  assert.deepEqual(resumed, [{ anchor: field, text: '@Анна', caret: 5 }])
})

test('IME cancellation restores the selected label and only confirmed composition starts a search', async t => {
  const { field, widget, current, window, resumed, tick } = editor(t)
  const span = widget.element
  const selection = window.getSelection()
  const compose = (type, data) => field.dispatchEvent(new window.CompositionEvent(type, { data, bubbles: true }))
  selection.setBaseAndExtent(span.firstChild, 1, span.firstChild, 4)
  compose('compositionstart', '')
  span.textContent = '@仮'
  compose('compositionend', '')
  await tick()
  assert.equal(span.textContent, '@Ada')
  assert.equal(selection.toString(), 'Ada')
  assert.equal(resumed.length, 0)
  compose('compositionstart', '')
  span.textContent = '@東京'
  selection.collapse(span.firstChild, 3)
  compose('compositionend', '東京')
  await Promise.resolve()
  await tick()
  assert.deepEqual(current(), { id: 'm', name: 'Ada' })
  assert.equal(field.textContent, '@東京')
  assert.equal(span.isConnected, false)
  assert.deepEqual(resumed, [{ anchor: field, text: '@東京', caret: 3 }])
})

test('read-only interrupts composition without releasing a valid mention', async t => {
  const { field, widget, current, window, resumed, tick } = editor(t)
  const span = widget.element
  window.getSelection().collapse(span.firstChild, 3)
  field.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }))
  span.textContent = '@大阪'
  widget.setReadOnly(true)
  field.dispatchEvent(new window.CompositionEvent('compositionend', { data: '大阪', bubbles: true }))
  await tick()
  assert.equal(span.textContent, '@Ada')
  assert.deepEqual(current(), { id: 'm', name: 'Ada' })
  assert.equal(resumed.length, 0)
})

test('empty results are announced and a later successful search replaces the status', async t => {
  const { edit, pending, tick, document, field } = editor(t, { noResultsText: 'Никого нет' })
  await edit('z')
  pending[0].resolve([])
  await tick()
  assert.equal(document.querySelector('[role=status]').textContent, 'Никого нет')
  assert.equal(field.hasAttribute('aria-activedescendant'), false)
  await edit('a')
  pending[1].resolve([{ id: 1, name: 'Anna' }])
  await tick()
  assert.equal(document.querySelector('[role=status]'), null)
  assert.match(document.querySelector('[role=option]').textContent, /Anna/)
  assert.equal(field.getAttribute('aria-activedescendant'), document.querySelector('[role=option]').id)
})

for (const key of ['Enter', ' ']) {
  test('an unmatched native label edit releases its identity on ' + (key === ' ' ? 'Space' : key), async t => {
    const { edit, pending, tick, document, field, window, resumed, selected } = editor(t)
    await edit('Adz')
    pending[0].resolve([])
    await tick()
    const options = { bubbles: true, cancelable: true }
    const event = key === ' '
      ? new window.InputEvent('beforeinput', { ...options, inputType: 'insertText', data: key })
      : new window.KeyboardEvent('keydown', { ...options, key })
    field.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
    assert.equal(document.querySelector('[role=listbox]'), null)
    assert.equal(field.firstChild.nodeType, 3)
    assert.equal(field.textContent, key === ' ' ? '@Adz ' : '@Adz')
    assert.equal(window.getSelection().anchorOffset, field.textContent.length)
    assert.deepEqual(selected, [])
    assert.deepEqual(resumed, key === ' ' ? [{ anchor: field, text: '@Adz ', caret: 5 }] : [])
  })
}

test('deleting a selected mention returns the caret to the preceding author text', t => {
  const { field, widget, window } = editor(t)
  const span = widget.element
  const previous = field.ownerDocument.createTextNode('Hi ')
  field.prepend(previous)
  field.append('!')
  const selection = window.getSelection()
  selection.setBaseAndExtent(span.firstChild, 0, span.firstChild, span.textContent.length)
  const remove = new window.InputEvent('beforeinput', {
    inputType: 'deleteContentBackward', bubbles: true, cancelable: true,
  })
  field.dispatchEvent(remove)
  assert.equal(remove.defaultPrevented, true)
  assert.equal(span.isConnected, false)
  assert.equal(field.textContent, 'Hi !')
  assert.equal(selection.anchorNode, previous)
  assert.equal(selection.anchorOffset, 3)
})
