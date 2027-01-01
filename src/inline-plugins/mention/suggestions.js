// @ts-check
import { uid } from '@shelamkoff/rector-model/plugin-kit/index.js'
import { createOwnedTimer } from '@shelamkoff/rector-model/shared/ownedTimer.js'
import { ownArrayItems } from '@shelamkoff/rector-model/shared/jsonData.js'
import { invokeObserver, reportWarning } from '@shelamkoff/rector-model/shared/invokeObserver.js'
import { findNodeAtOffset } from '@shelamkoff/rector-model/shared/textOffset.js'
import { loadingRow, renderSuggestionRows } from './suggestionRows.js'

/** @param {HTMLElement} field @param {number} offset */
function caretRect(field,offset){
  const point=findNodeAtOffset(field,offset,'end')
  const range=field.ownerDocument.createRange()
  range.setStart(point.node,point.offset)
  range.collapse(true)
  const rect=range.getClientRects()[0]
  return rect&&rect.height>0?rect:null
}

function normalizeResult(raw) {
  const page = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  const source = page ? page.items : raw
  const items = []
  if (Array.isArray(source)) {
    for (const item of ownArrayItems(source, 'Mention results')) {
      if (!item || typeof item !== 'object') continue
      const { id, name, ...metadata } = item
      if ((typeof id === 'string' || Number.isFinite(id)) && typeof name === 'string') {
        items.push({ ...metadata, id, name })
      }
    }
  }
  const nextPageUrl = page?.nextPageUrl
  const cursor = typeof nextPageUrl === 'string' && nextPageUrl ? nextPageUrl : null
  return { items, cursor }
}

/** One search and popup per editor, shared by trigger queries and native label edits. */
export function createMentionSuggestions(runtimeContext, snapshot, { isComposing, releaseLabel }) {
  const delay=Number.isFinite(snapshot.debounceDelay)?Math.max(0,Number(snapshot.debounceDelay)):300
  let destroyed=false
  let popup=null
  let popupHandle=null
  let popupPresentation=null
  let activeSession=null
  let items=[]
  let selected=0
  let cursor=null
  let query=''
  let searchController=null
  let timer=null
  let loadingMore=false
  let searchFailed=false
  let rowController=null
  const listboxId='oe-mention-'+uid()

  const view=runtimeContext.ownerDocument.defaultView??globalThis
  const Controller = view.AbortController ?? AbortController

  const abortSearch=()=>{
    const retired=searchController
    const pending=timer
    searchController=null
    timer=null
    loadingMore=false
    try { pending?.destroy() }
    catch (error) { reportWarning('[Rector Mention] Timer cancellation failed', error) }
    retired?.abort(runtimeContext.signal.reason)
  }
  // Attributes belong to this presentation, even when the next search
  // reuses the same field and listbox id.
  const clearAria=()=>{
    if(!popupPresentation)return
    const {session:{anchor},attributes}=popupPresentation
    for(const [name,{previous,applied}] of attributes){
      if(anchor.getAttribute(name)!==applied)continue
      if(previous===null)anchor.removeAttribute(name)
      else anchor.setAttribute(name,previous)
    }
    attributes.clear()
  }
  const syncAria=()=>{
    if(!popupPresentation)return
    const {session:{anchor},attributes,popup:surface}=popupPresentation
    const set=(name,applied)=>{
      const current=anchor.getAttribute(name)
      const saved=attributes.get(name)
      const previous=saved&&saved.applied===current?saved.previous:current
      attributes.set(name,{previous,applied})
      if(current===applied)return
      if(applied===null)anchor.removeAttribute(name)
      else anchor.setAttribute(name,applied)
    }
    if(!attributes.size){
      set('aria-controls',listboxId)
      set('aria-expanded','true')
      set('aria-haspopup','listbox')
      set('aria-autocomplete','list')
    }
    const active=surface.querySelector('.oe-mention-item--active[role="option"]')
    set('aria-activedescendant',active?.id||null)
  }
  const retireRows=()=>{
    rowController?.abort()
    rowController=null
  }
  const close=(expectedSession=activeSession)=>{
    if(expectedSession&&expectedSession!==activeSession)return
    retireRows()
    const session=activeSession
    if(session?.editEntry){
      const entry=session.editEntry
      if(!entry.dead&&entry.span.isConnected){
        entry.span.classList.remove('oe-ip--mention--editing')
        try{entry.project(entry.context.getData())}catch{}
      }
    }
    activeSession=null
    items=[]
    selected=0
    cursor=null
    query=''
    searchFailed=false
    clearAria()
    const handle=popupHandle
    const closingPopup=popup
    popupHandle=null
    popupPresentation=null
    popup=null
    // An abort listener can synchronously reopen Mention.
    abortSearch()
    handle?.close()
    closingPopup?.remove()
  }

  const render=(pendingStatus=null)=>{
    retireRows()
    const surface=popup
    if(!surface)return
    const controller = new Controller()
    rowController = controller
    const { signal } = controller
    const session = activeSession
    renderSuggestionRows(runtimeContext, snapshot, surface, {
      signal, items, selected, searchFailed, pendingStatus,
    }, index => {
      if (activeSession !== session) return
      selected = index
      commitSelected()
    })
    if (!signal.aborted) syncAria()
  }

  const showLoading = () => {
    const surface = popup
    if (!surface) return false
    const loader = loadingRow(runtimeContext, snapshot)
    if (popup !== surface) return false
    surface.appendChild(loader)
    return popup === surface
  }

  const commitSelected=()=>{
    const session=activeSession
    const item=items[selected]
    if(!session||!item)return
    const payload={id:String(item.id),name:item.name}
    if(session.commit(payload,{trailingText:'\u00a0'})){
      invokeObserver(()=>snapshot.onMentionSelect?.({id:item.id,name:item.name}))
      close(session)
    }
  }

  const load=async(nextPageUrl=null,append=false)=>{
    const session=activeSession
    if(!session||destroyed)return
    searchFailed=false
    if(typeof snapshot.searchFunction!=='function'){
      items=[]
      cursor=null
      render()
      return
    }
    searchController?.abort()
    const controller=new Controller()
    searchController=controller
    try{
      if(append){
        loadingMore=true
        if(!showLoading())return
      }
      const raw=await snapshot.searchFunction(query,nextPageUrl,{signal:controller.signal})
      if(controller.signal.aborted||session!==activeSession)return
      const normalized=normalizeResult(raw)
      // Reading a provider's result may synchronously start another query.
      if(controller.signal.aborted||session!==activeSession)return
      items=append?[...items,...normalized.items]:normalized.items
      cursor=normalized.cursor
      selected=Math.min(selected,Math.max(0,items.length-1))
      render()
    }catch(error){
      if(!controller.signal.aborted&&session===activeSession){
        reportWarning('[Rector Mention] Search failed', error)
        if(controller.signal.aborted||session!==activeSession)return
        searchFailed=true
        if(!append){
          items=[]
          cursor=null
        }
        render()
      }
    }finally{
      if(searchController===controller){
        searchController=null
        loadingMore=false
      }
    }
  }

  // Each query owns a fresh, detached surface. Reusing the connected
  // previous popup violates the host's lifetime contract and steals it.
  let scheduleEpoch=0
  const schedule=session=>{
    const epoch=++scheduleEpoch
    popupHandle?.close()
    if(destroyed||runtimeContext.signal.aborted||scheduleEpoch!==epoch)return
    clearAria()
    popupPresentation=null
    popupHandle=null
    abortSearch()
    if(destroyed||runtimeContext.signal.aborted||scheduleEpoch!==epoch)return
    retireRows()
    activeSession=session
    query=session.query.replace(/\u00a0/g,' ')
    items=[]
    selected=0
    cursor=null
    {
      popup=runtimeContext.ownerDocument.createElement('div')
      popup.id=listboxId
      popup.className=['oe-mention-dropdown','oe-mention-dropdown--active',snapshot.dropdownClass??''].filter(Boolean).join(' ')
      popup.setAttribute('role','listbox')
      const scrollPopup=popup
      scrollPopup.onscroll=()=>{
        if(!cursor||loadingMore||popup!==scrollPopup)return
        if(scrollPopup.scrollTop+scrollPopup.clientHeight>=scrollPopup.scrollHeight-24)void load(cursor,true)
      }
    }
    if(!showLoading())return
    const presentation={session,popup,attributes:new Map()}
    popupPresentation=presentation
    const measureAnchor=()=>session.editEntry?.span.getBoundingClientRect()
      ??caretRect(session.anchor,session.range.end)
    const handle=runtimeContext.showPopup(session.anchor,popup,()=>{
      if(popupPresentation===presentation){
        clearAria()
        popupPresentation=null
        popupHandle=null
        retireRows()
        session.editEntry?.span.classList.remove('oe-ip--mention--editing')
        activeSession=null
        popup=null
        abortSearch()
      }
    },measureAnchor)
    if(popupPresentation!==presentation){handle.close();return}
    popupHandle=handle
    syncAria()
    const current=()=>!destroyed&&popupPresentation===presentation&&activeSession===session
    if(!current())return
    const pending=createOwnedTimer(view,current,()=>{
      timer=null
      void load(null,false)
    },query?delay:0)
    timer=pending
    pending.request()
  }

  const handleSessionKeydown=(event,session)=>{
    if(destroyed||session!==activeSession||isComposing()
      ||event.defaultPrevented||event.isComposing||event.keyCode===229)return 'pass'
    if(event.key==='ArrowUp'||event.key==='ArrowDown'){
      if(!items.length)return 'pass'
      const next=selected+(event.key==='ArrowDown'?1:-1)
      if(next===items.length&&cursor&&!loadingMore){
        void load(cursor,true)
      }else{
        selected=Math.max(0,Math.min(next,items.length-1))
        render(loadingMore?popup?.querySelector('.oe-mention-loading'):null)
      }
      return 'handled'
    }
    if((event.key==='Enter'||(event.key==='Tab'&&!event.shiftKey))&&items.length){
      commitSelected()
      return 'handled'
    }
    if(event.key==='Escape'||event.key==='Enter'){
      if (session.editEntry) {
        releaseLabel(session.editEntry)
        return 'handled'
      }
      session.cancel()
      close(session)
      return 'handled'
    }
    return 'pass'
  }

  // One lifetime listener owns the current timer, search and rows. Completed
  // requests must not stay subscribed until the editor is destroyed.
  const onAbort=()=>close()
  runtimeContext.signal.addEventListener('abort',onAbort,{once:true})

  return {
    get current() { return activeSession },
    close,
    schedule,
    handleSessionKeydown,
    commitOrRelease(entry, text, offset) {
      if (items.length) commitSelected()
      else releaseLabel(entry, text, offset)
    },
    destroy() {
      destroyed = true
      runtimeContext.signal.removeEventListener('abort', onAbort)
      close()
    },
  }
}
