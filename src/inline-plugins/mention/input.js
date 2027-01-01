// @ts-check
import { containedTextRange } from '@shelamkoff/rector-model/shared/containedTextRange.js'
import { decideMentionLabelEdit, mentionCharacterDeletion } from './labelEdit.js'

export const NATIVE_DELETION_INPUTS=new Set([
  'deleteContentBackward','deleteContentForward',
  'deleteWordBackward','deleteWordForward',
  'deleteSoftLineBackward','deleteSoftLineForward',
  'deleteHardLineBackward','deleteHardLineForward','deleteEntireSoftLine',
])

function deleteCharacter(entry, text, offset, backward, selection, replaceLabelRange) {
  const { span } = entry
  const direction = backward ? 'backward' : 'forward'
  const outside = backward ? offset === 0 : offset === text.length
  if (!outside) {
    const range = mentionCharacterDeletion(text, offset, direction)
    if (range) replaceLabelRange(entry, text, range.start, range.end, '')
    return
  }

  const adjacent = backward ? span.previousSibling : span.nextSibling
  if (adjacent?.nodeType !== 3 || !adjacent.textContent) return
  entry.context.commitDomMutation(() => {
    const value = adjacent.textContent ?? ''
    const range = mentionCharacterDeletion(value, backward ? value.length : 0, direction)
    if (!range) return
    adjacent.textContent = value.slice(0, range.start) + value.slice(range.end)
    if (backward) selection.setCaret(adjacent, range.start)
    else selection.setCaret(span.firstChild ?? span, text.length)
  })
}

export function bindMentionInput(runtimeContext, trigger, selection, suggestions, { isComposing, applyLabelDecision }) {
  const {
    ownsEvent, ownedAtNode, ownedAtCaret, ownedAtDeletionBoundary,
    labelBoundaryOffset, setCaret, caretOffsetInSpan,
  } = selection
  const replaceLabelRange=(entry,text,start,end,value)=>{
    const decision=decideMentionLabelEdit({
      trigger,current:entry.context.getData(),display:text,
      range:{start,end},replacement:value,
    })
    applyLabelDecision(entry,decision)
  }

  const handleWidgetClipboard=event=>{
    if(event.defaultPrevented||event.cancelable===false||isComposing())return
    const native=runtimeContext.ownerDocument.defaultView?.getSelection?.()
    if(!native?.anchorNode||!native.focusNode)return
    const anchorOwner=ownedAtNode(native.anchorNode)
    const focusOwner=ownedAtNode(native.focusNode)
    const entry=anchorOwner??focusOwner
    if(!entry?.canEdit()
      ||(anchorOwner&&focusOwner&&anchorOwner!==focusOwner)
      ||!ownsEvent(entry,event))return
    const anchor=labelBoundaryOffset(entry,native.anchorNode,native.anchorOffset)
    const focus=labelBoundaryOffset(entry,native.focusNode,native.focusOffset)
    if(anchor===null||focus===null)return
    const start=Math.min(anchor,focus),end=Math.max(anchor,focus)
    const text=entry.span.textContent??''
    if(event.type==='copy'&&start===end)return

    // A proved-owned operation is consumed even when ClipboardData rejects
    // the read/write or the requested format is missing.
    event.preventDefault()
    const clipboard=event.clipboardData
    if(!clipboard)return
    let originalData=null
    if(event.type==='paste'||event.type==='cut'){
      try{originalData=entry.context.getData()}catch{return}
    }
    const stillOwned=()=>{
      if(!entry.canEdit()
        ||entry.span.textContent!==text||!ownsEvent(entry,event))return false
      const current=runtimeContext.ownerDocument.defaultView?.getSelection?.()
      if(!current?.anchorNode||!current.focusNode)return false
      const a=labelBoundaryOffset(entry,current.anchorNode,current.anchorOffset)
      const f=labelBoundaryOffset(entry,current.focusNode,current.focusOffset)
      if(a!==anchor||f!==focus)return false
      if(ownedAtNode(current.anchorNode)!==entry
        &&ownedAtNode(current.focusNode)!==entry)return false
      try{
        const latest=entry.context.getData()
        return latest.id===originalData.id&&latest.name===originalData.name
      }catch{return false}
    }
    if(event.type==='paste'){
      let value
      try {
        if(!Array.from(clipboard.types??[]).includes('text/plain'))return
        value=clipboard.getData('text/plain')
      }catch{return}
      if(typeof value!=='string'||!value||!stillOwned())return
      replaceLabelRange(entry,text,start,end,value)
      return
    }
    if(start===end)return
    const selected=text.slice(start,end)
    try{
      clipboard.setData('text/plain',selected)
      if(event.type==='cut'&&clipboard.getData('text/plain')!==selected)return
    }catch{return}
    if(event.type==='cut'&&stillOwned()){
      replaceLabelRange(entry,text,start,end,'')
    }
  }

  const handleWidgetBeforeInput=event=>{
    if(event.defaultPrevented||event.cancelable===false||event.isComposing||isComposing())return
    const native=runtimeContext.ownerDocument.defaultView?.getSelection?.()
    const deleting=NATIVE_DELETION_INPUTS.has(event.inputType)
    const replacing=event.inputType==='insertReplacementText'&&typeof event.data==='string'
    const browserRange=deleting||replacing?event.getTargetRanges?.()[0]:null
    if(replacing&&browserRange){
      const target=ownedAtNode(browserRange.startContainer)
      const range=target?containedTextRange(target.span,browserRange):null
      if(!target?.canEdit()||!range||!ownsEvent(target,event))return
      event.preventDefault()
      replaceLabelRange(target,target.span.textContent??'',range.start,range.end,event.data)
      return
    }
    const inside=ownedAtCaret()??(native&&!native.isCollapsed?ownedAtNode(native.focusNode):null)
    let entry=inside??ownedAtDeletionBoundary(event.inputType)
    if(!entry&&browserRange){
      const candidate=ownedAtNode(browserRange.startContainer)
      if(candidate&&containedTextRange(candidate.span,browserRange))entry=candidate
    }
    if(!entry?.canEdit()||!ownsEvent(entry,event))return
    const offset=native&&!native.isCollapsed?0:inside?caretOffsetInSpan(entry)
      :event.inputType==='deleteContentBackward'?(entry.span.textContent?.length??0):0
    if(offset===null)return
    const span=entry.span
    const text=span.textContent??''
    const atStart=offset===0
    const atEnd=offset===text.length
    if(event.inputType==='insertText'&&typeof event.data==='string'
      &&native?.isCollapsed
      &&(atStart||atEnd&&suggestions.current?.editEntry!==entry)){
      suggestions.close()
      return
    }

    if(native&&!native.isCollapsed){
      if(!native.rangeCount)return
      const range=native.getRangeAt(0)
      const start=labelBoundaryOffset(entry,range.startContainer,range.startOffset)
      const end=labelBoundaryOffset(entry,range.endContainer,range.endOffset)
      if(start===null||end===null)return
      const inserting=(event.inputType==='insertText'||event.inputType==='insertReplacementText'||event.inputType==='insertCompositionText')&&typeof event.data==='string'
      if(!inserting&&!deleting)return
      event.preventDefault()
      const value=inserting?event.data:''
      replaceLabelRange(entry,text,start,end,value)
      return
    }

    const deletionRange=containedTextRange(span,browserRange)
    if(deletionRange&&native?.isCollapsed&&inside===entry
      &&(event.inputType==='deleteContentBackward'||event.inputType==='deleteContentForward'))return
    if(deletionRange){
      event.preventDefault()
      replaceLabelRange(entry,text,deletionRange.start,deletionRange.end,'')
      return
    }
    // A range crossing this label's boundary belongs to the native
    // field reconciliation path. Do not clip its neighboring author text.
    if(browserRange)return

    if (event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward') {
      event.preventDefault()
      const backward = event.inputType === 'deleteContentBackward'
      if (backward && text === trigger && offset >= trigger.length) {
        replaceLabelRange(entry, text, 0, trigger.length, '')
      } else {
        deleteCharacter(entry, text, offset, backward, selection, replaceLabelRange)
      }
      return
    }

    if(
      (event.inputType==='insertText'||event.inputType==='insertCompositionText')
      &&typeof event.data==='string'
    ){
      if(atStart||atEnd&&suggestions.current?.editEntry!==entry){
        event.preventDefault()
        entry.context.commitDomMutation(()=>{
          const node=runtimeContext.ownerDocument.createTextNode(event.data)
          if(atStart)span.before(node)
          else span.after(node)
          setCaret(node,event.data.length)
        })
        return
      }
      event.preventDefault()
      replaceLabelRange(entry,text,offset,offset,event.data)
      return
    }

    if((event.inputType==='insertLineBreak'||event.inputType==='insertParagraph')
      &&suggestions.current?.editEntry===entry){
      event.preventDefault()
      suggestions.commitOrRelease(entry, text, offset)
    }
  }

  const handleEditKeydown=event=>{
    const entry=ownedAtCaret()
    if(!entry?.canEdit()||suggestions.current?.editEntry!==entry||!ownsEvent(entry,event))return
    const result=suggestions.handleSessionKeydown(event,suggestions.current)
    if(result==='handled'){
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const capture = { capture: true, signal: runtimeContext.signal }
  const { ownerDocument } = runtimeContext
  ownerDocument.addEventListener('beforeinput', handleWidgetBeforeInput, capture)
  for (const type of ['copy', 'cut', 'paste']) {
    ownerDocument.addEventListener(type, handleWidgetClipboard, capture)
  }
  ownerDocument.addEventListener('keydown', handleEditKeydown, capture)
}
