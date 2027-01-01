// @ts-check
import { tryBeginTask } from '@shelamkoff/rector-model/plugins/shared/tryBeginTask.js'
import { mentionWidgetSchema } from '@shelamkoff/rector-model/shared/inlineSchemas/mention.js'
import { decideMentionLabelEdit, mentionCharacterDeletion } from './labelEdit.js'
import { createMentionSelection } from './selection.js'
import { createMentionSuggestions } from './suggestions.js'
import { bindMentionInput, NATIVE_DELETION_INPUTS } from './input.js'

const STYLES_URL=new URL('./styles.css?no-inline', import.meta.url).href
const ICON='<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="7" r="4"/><path d="M5.5 21a6.5 6.5 0 0 1 13 0"/><path d="M19 8v6m-3-3h6"/></svg>'

/**
 * @typedef {Object} MentionV2Options
 * @property {string} [trigger='@'] Single-code-point trigger that starts mention search.
 * @property {(query:string,nextPageUrl:string|null,context:{signal:AbortSignal})=>Promise<any>} [searchFunction] Resolve mention candidates for the current query and optional next page.
 * @property {number} [debounceDelay=300] Delay in milliseconds before invoking mention search.
 * @property {string} [noResultsText] Fallback label shown when search returns no candidates.
 * @property {string} [dropdownClass] Additional class applied to the mention results popup.
 * @property {(data:{id:string|number,name:string})=>void} [onMentionSelect] Observer invoked after a mention is committed.
 * @property {(data:any,index:number,isActive:boolean)=>HTMLElement|null|undefined} [renderItem] Render one search-result row in the editor owner document.
 * @property {(text:string)=>HTMLElement|null|undefined} [renderNoResults] Render custom empty-search content.
 * @property {()=>HTMLElement|null|undefined} [renderLoading] Render custom loading content while fetching more results.
 */

/** Create an immutable inline mention-widget definition.
 * @param {MentionV2Options} [options] Consumer-owned options snapshotted by the factory.
 * @returns {import('@shelamkoff/rector-model/plugin-kit/types').InlinePluginDefinition<{id:string,name:string}>}
 */
export function createMentionPlugin(options={}){
  if(!options||typeof options!=='object'||Array.isArray(options))throw new TypeError('Mention options must be an object')
  const captured={...options}
  const trigger=captured.trigger??'@'
  if(typeof trigger!=='string'||Array.from(trigger).length!==1)throw new TypeError('Mention trigger must be exactly one Unicode code point')
  const snapshot=Object.freeze({...captured,trigger})

  return Object.freeze({
    type:'mention',
    label:Object.freeze({key:'title',fallback:'Mention'}),
    icon:ICON,
    styles:Object.freeze([STYLES_URL]),
    trigger,
    allowSpacesInQuery:true,
    schema:mentionWidgetSchema,
    toText:data=>trigger+data.name,
    editing:Object.freeze({
      handle(input,data){
        const inputType=input.inputType
        const deleting=NATIVE_DELETION_INPUTS.has(inputType)
        const inserting=(inputType==='insertText'||inputType==='insertReplacementText')
          &&typeof input.data==='string'
        if(!deleting&&!inserting)return null
        const display=trigger+data.name

        // A browser target range can cover a whole grapheme while native
        // Backspace removes only its final combining mark. For an interior
        // character edit, reconcile the browser's actual label through the
        // existing native-input owner instead of predicting its text change.
        if(input.position==='inside'&&input.deletionRange
          &&(inputType==='deleteContentBackward'||inputType==='deleteContentForward'))return null

        let interval=input.deletionRange??null
        if(!interval){
          // Word/line deletions without an explicit target interval belong
          // to native reconciliation. Character fallback alone may infer
          // exactly one whole Unicode code point from a collapsed caret.
          if(inputType!=='deleteContentBackward'&&inputType!=='deleteContentForward')return null
          let offset=input.offset
          if(input.position==='after')offset=display.length
          if(input.position==='before')offset=0
          interval=mentionCharacterDeletion(display,offset,
            inputType==='deleteContentBackward'?'backward':'forward')
          if(!interval)return null
        }
        return decideMentionLabelEdit({
          trigger,current:data,display,range:interval,
          replacement:inserting?input.data:'',
        })
      },
      reconcileNative(input,data){
        return decideMentionLabelEdit({
          trigger,current:data,display:input.beforeText,
          range:{start:0,end:input.beforeText.length},
          replacement:input.text,
        })
      },
    }),
    insertion:Object.freeze({
      trailingText:'\u00a0',
      createInitial(){
        return {kind:/** @type {'text'} */('text'),text:trigger}
      },
    }),
    setup(runtimeContext){
      return createMentionRuntime(runtimeContext, snapshot)
    },
  })
}

function createMentionRuntime(runtimeContext, snapshot) {
  const { trigger } = snapshot
  let destroyed=false
  let compositionSession=null
  let focusVersion=0
  const onFocusIn=()=>{focusVersion++}
  const widgetEntries=new Map()
  const selection = createMentionSelection(runtimeContext.ownerDocument, widgetEntries)
  const { setCaret, fieldForSpan, ownsEvent, ownedAtCaret, offsetInSpan, caretOffsetInSpan } = selection
  const isComposing = () => compositionSession !== null
  const suggestions = createMentionSuggestions(runtimeContext, snapshot, {
    isComposing,
    releaseLabel(entry, text = entry.span.textContent ?? '', offset = caretOffsetInSpan(entry) ?? 0) {
      unwrapMention(entry, text, offset)
    },
  })
  const { close, schedule, handleSessionKeydown } = suggestions

  const startEditSession=(entry,nextText,nextOffset,version=focusVersion)=>{
    const current=()=>focusVersion===version&&entry.canEdit()
    if(!current())return
    const field=fieldForSpan(entry.span)
    if(!field)return
    const query=nextText.startsWith(trigger)?nextText.slice(trigger.length):nextText
    const session={
      blockId:entry.context.blockId,
      fieldKey:entry.context.fieldKey,
      query,
      range:Object.freeze({start:0,end:0}),
      anchor:field,
      editEntry:entry,
      commit(payload,options){
        if(!entry.canEdit())return false
        try{
          // A revoked parent can skip the producer without throwing.
          let accepted=false
          entry.context.updateData(()=>{accepted=true;return payload},options)
          return accepted
        }catch{return false}
      },
      cancel(){close(session)},
    }
    schedule(session)
    if(!current())return
    entry.span.classList.add('oe-ip--mention--editing')
    const text=entry.span.firstChild
    if(text?.nodeType===3)setCaret(text,Math.min(nextOffset,text.data.length))
  }

  const removeMention=(entry)=>{
    close()
    if(!entry.canEdit())return
    const span=entry.span
    const field=fieldForSpan(span)
    entry.context.commitDomMutation(()=>{
      const previous=span.previousSibling
      const next=span.nextSibling
      span.remove()
      if(previous?.nodeType===3){
        setCaret(previous,previous.textContent?.length??0)
      }else if(next){
        const range=runtimeContext.ownerDocument.createRange()
        const selection=runtimeContext.ownerDocument.defaultView?.getSelection?.()
        try{
          range.setStartBefore(next)
          range.collapse(true)
          selection?.removeAllRanges()
          selection?.addRange(range)
        }catch{}
      }else if(field){
        const range=runtimeContext.ownerDocument.createRange()
        const selection=runtimeContext.ownerDocument.defaultView?.getSelection?.()
        try{
          range.selectNodeContents(field)
          range.collapse(false)
          selection?.removeAllRanges()
          selection?.addRange(range)
        }catch{}
      }
    })
  }

  const unwrapMention=(entry,text,offset=0,version=focusVersion)=>{
    close()
    if(!entry.canEdit())return
    entry.context.commitDomMutation(()=>{
      const node=runtimeContext.ownerDocument.createTextNode(text)
      entry.span.replaceWith(node)
      if(version===focusVersion)setCaret(node,Math.min(offset,node.data.length))
    })
  }

  const applyLabelDecision=(entry,decision,version=focusVersion)=>{
    if(decision.kind==='remove')return removeMention(entry)
    // The text belongs to the field before the new search starts. Only
    // choosing a result can attach an entity to this label again.
    const field=fieldForSpan(entry.span)
    unwrapMention(entry,decision.text,decision.caret,version)
    if(!destroyed&&version===focusVersion&&decision.text.startsWith(trigger)){
      runtimeContext.resumeTrigger?.(field,decision.text,decision.caret)
    }
  }
  runtimeContext.ownerDocument.addEventListener('focusin',onFocusIn,{
    capture:true,signal:runtimeContext.signal,
  })
  runtimeContext.ownerDocument.addEventListener('compositionstart',event=>{
    const entry=ownedAtCaret()
    if(!entry?.canEdit()||!ownsEvent(entry,event))return
    const selection=runtimeContext.ownerDocument.defaultView?.getSelection?.()
    const anchor=caretOffsetInSpan(entry),focus=selection?offsetInSpan(entry,selection.focusNode,selection.focusOffset):null
    if(anchor===null||focus===null)return
    const version=focusVersion
    close()
    if(!entry.canEdit())return
    const task=tryBeginTask(entry.context)
    if(!task)return
    compositionSession={entry,task,anchor,focus,focusVersion:version}
  },{capture:true,signal:runtimeContext.signal})
  const finishComposition=(session,confirmed)=>{
    const {entry,task,anchor,focus,focusVersion:version}=session
    if(!entry.canEdit()||task.signal.aborted){
      task.cancel()
      return
    }
    if(!confirmed){
      task.cancel()
      if(!entry.canEdit())return
      entry.project(entry.context.getData())
      const node=entry.span.firstChild,selection=runtimeContext.ownerDocument.defaultView?.getSelection?.()
      if(focusVersion===version&&node?.nodeType===3)selection?.setBaseAndExtent(node,Math.min(anchor,node.data.length),node,Math.min(focus,node.data.length))
      return
    }
    const text=entry.span.textContent??'',offset=caretOffsetInSpan(entry)??text.length
    task.cancel()
    if(!entry.canEdit()||text===trigger+entry.context.getData().name)return
    applyLabelDecision(entry,text?{kind:'replace-text',text,caret:offset}:{kind:'remove'},version)
  }
  runtimeContext.ownerDocument.addEventListener('compositionend',event=>{
    const session=compositionSession
    if(session&&!ownsEvent(session.entry,event))return
    compositionSession=null
    // Changing contenteditable can end IME during a host projection or
    // read-only transition. Commit only after that phase has completed.
    if(session)queueMicrotask(()=>finishComposition(session,!!event.data))
  },{capture:true,signal:runtimeContext.signal})

  runtimeContext.ownerDocument.addEventListener('selectionchange',()=>{
    const entry=suggestions.current?.editEntry
    if(entry&&ownedAtCaret()!==entry)close()
  },{signal:runtimeContext.signal})

  bindMentionInput(runtimeContext, trigger, selection, suggestions, { isComposing, applyLabelDecision })

  return {
    create(id,initial,context){
      if(destroyed)throw new Error('Mention inline runtime is destroyed')
      const span=runtimeContext.ownerDocument.createElement('span')
      span.className='oe-ip oe-ip--mention'
      let data={...initial}
      let readOnly=context.isReadOnly()
      let dead=false
      const canEdit=()=>!dead&&!destroyed&&!readOnly&&!runtimeContext.signal.aborted
        &&!context.signal?.aborted&&span.isConnected&&span.ownerDocument===runtimeContext.ownerDocument
        &&!context.isReadOnly()
      const entry={span,context,canEdit,dead,project:null}
      widgetEntries.set(span,entry)

      const project=next=>{
        data={...next}
        span.dataset.value=data.id
        const label=trigger+data.name
        if(span.textContent!==label)span.textContent=label
        span.contentEditable=readOnly?'false':'true'
        if(readOnly)span.contentEditable='false'
        else span.removeAttribute('contenteditable')
        span.tabIndex=readOnly?-1:0
        if(readOnly)span.classList.remove('oe-ip--mention--editing')
      }
      entry.project=project
      project(data)

      return {
        element:span,
        update(next){if(!dead)project(next)},
        afterNativeEdit(notice){
          if(!canEdit())return
          if(notice.caret===null){
            if(suggestions.current?.editEntry===entry)close()
            return
          }
          if(notice.labelChanged||suggestions.current?.editEntry===entry){
            startEditSession(entry,notice.text,notice.caret)
          }
        },
        setReadOnly(value){
          readOnly=value
          // A mode change may interrupt IME without compositionend.
          if(value&&compositionSession?.entry===entry){
            const task=compositionSession.task
            compositionSession=null
            task.cancel()
          }
          project(data)
          if(value&&suggestions.current?.editEntry===entry)close(suggestions.current)
        },
        focus(){if(canEdit())span.focus()},
        destroy(){
          dead=true
          entry.dead=true
          widgetEntries.delete(span)
          if(compositionSession?.entry===entry){
            compositionSession.task.cancel()
            compositionSession=null
          }
          if(suggestions.current?.editEntry===entry)close()
        },
      }
    },
    onTriggerQuery(session){
      if(!destroyed)schedule(session)
    },
    onTriggerKeydown(event,session){
      return handleSessionKeydown(event,session)
    },
    onTriggerCancel(){
      close()
    },
    destroy(){
      destroyed=true
      try{runtimeContext.ownerDocument.removeEventListener('focusin',onFocusIn,{capture:true})}catch{}
      compositionSession?.task.cancel()
      compositionSession=null
      suggestions.destroy()
    },
  }
}
