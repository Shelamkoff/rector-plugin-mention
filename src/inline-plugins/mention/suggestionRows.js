// @ts-check
import { synchronousResult } from '@shelamkoff/rector-model/shared/synchronousResult.js'
import { setSafeUrlAttribute } from '@shelamkoff/rector-model/shared/sanitize/sanitizeUrl.js'

// An option keeps its index and listeners for one render only. A retired
// row may be detached again, so a parent check alone cannot establish ownership.
const usedRows = new WeakSet()

/** Custom element callbacks can move a row while the plugin sets its attributes.
 * @param {Document} document
 * @param {() => HTMLElement | null | undefined} render
 * @param {(row: HTMLElement, available: () => boolean) => void} decorate
 */
function renderOptionalRow(document, render, decorate) {
  try {
    const row = synchronousResult(render())
    const Element = document.defaultView?.HTMLElement
    if (!Element || !(row instanceof Element) || usedRows.has(row)) return null
    const available = () => row.ownerDocument === document && !row.parentNode && !row.isConnected
    if (!available()) return null
    usedRows.add(row)
    decorate(row, available)
    return available() ? row : null
  } catch {
    return null
  }
}

function defaultRow(document, item) {
  const row = document.createElement('button')
  row.type = 'button'
  if (typeof item.avatar === 'string' && item.avatar) {
    const image=document.createElement('img')
    image.className='oe-mention-avatar'
    image.alt=''
    setSafeUrlAttribute(image,'src',item.avatar,'media')
    row.appendChild(image)
  }else{
    const placeholder=document.createElement('span')
    placeholder.className='oe-mention-avatar-placeholder'
    placeholder.textContent=(item.name||'?').charAt(0).toUpperCase()
    row.appendChild(placeholder)
  }
  const info=document.createElement('span')
  info.className='oe-mention-info'
  const name=document.createElement('span')
  name.className='oe-mention-name'
  name.textContent=item.name
  info.appendChild(name)
  if (typeof item.details === 'string' && item.details) {
    const details=document.createElement('span')
    details.className='oe-mention-details'
    details.textContent=item.details
    info.appendChild(details)
  }
  row.appendChild(info)
  return row
}

function statusRow(document, className, fallback, render) {
  const decorate = (row, available = () => true) => {
    row.classList.add(className)
    if (available()) row.setAttribute('role', 'status')
  }
  const custom = render && renderOptionalRow(document, render, decorate)
  if (custom) return custom
  const row = document.createElement('div')
  if (className === 'oe-mention-no-results') row.className = 'oe-mention-item'
  row.textContent = fallback()
  decorate(row)
  return row
}

export function loadingRow(context, options) {
  return statusRow(context.ownerDocument, 'oe-mention-loading',
    () => context.t('loading', 'Loading...'), () => options.renderLoading?.())
}

export function renderSuggestionRows(context, options, surface, state, onSelect) {
  const { ownerDocument: document } = context
  const { items, selected, signal, searchFailed, pendingStatus } = state
  surface.replaceChildren()
  if (signal.aborted) return
  if (searchFailed) {
    const text = context.t('searchError', 'Could not load mentions')
    if (signal.aborted) return
    surface.appendChild(statusRow(document, 'oe-mention-no-results', () => text, null))
    if (!items.length) return
  }
  if (!items.length) {
    const text = options.noResultsText ?? context.t('noResults', 'No results')
    const row = statusRow(document, 'oe-mention-no-results', () => text, () => options.renderNoResults?.(text))
    if (!signal.aborted) surface.appendChild(row)
    return
  }

  for (const [index, item] of items.entries()) {
    const active = index === selected
    const decorate = (row, available = () => true) => {
      row.classList.add('oe-mention-item')
      if (!available()) return
      row.classList.toggle('oe-mention-item--active', active)
      if (!available()) return
      row.dataset.index = String(index)
      if (!available()) return
      row.id = surface.id + '-option-' + index
      if (!available()) return
      row.setAttribute('aria-selected', String(active))
      if (available()) row.setAttribute('role', 'option')
    }
    const custom = renderOptionalRow(document, () => options.renderItem?.({ ...item }, index, active), decorate)
    if (signal.aborted) return
    const row = custom ?? defaultRow(document, item)
    if (!custom) decorate(row)
    const isCurrent = () => !signal.aborted && row.parentNode === surface
      && row.ownerDocument === document && surface.isConnected
    row.addEventListener('mousedown', event => {
      if (isCurrent()) event.preventDefault()
    }, { signal })
    row.addEventListener('click', event => {
      if (isCurrent() && !event.defaultPrevented) onSelect(index)
    }, { signal })
    surface.appendChild(row)
    if (signal.aborted) return
  }
  if (pendingStatus) surface.appendChild(pendingStatus)
  const active = surface.querySelector('.oe-mention-item--active')
  queueMicrotask(() => {
    if (!signal.aborted && active?.isConnected && surface.contains(active)) {
      active.scrollIntoView({ block: 'nearest' })
    }
  })
}
