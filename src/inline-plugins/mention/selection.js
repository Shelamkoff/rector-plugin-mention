// @ts-check

/** Resolve offsets only for widgets belonging to this editor. */
export function createMentionSelection(document, widgetEntries) {
  const setCaret=(node,offset)=>{
    const selection=document.defaultView?.getSelection?.()
    if(!selection)return
    const range=document.createRange()
    try{
      range.setStart(node,offset)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }catch{}
  }
  const fieldForSpan=span=>span.parentElement?.closest?.('[contenteditable="true"]')??span.parentElement??span
  const ownsEvent=(entry,event)=>{
    if(event.target?.closest?.('input, textarea, select, button'))return false
    return event.target===fieldForSpan(entry.span)||entry.span.contains(event.target)
  }
  const ownedAtNode=node=>{
    if(!node)return null
    const element=node.nodeType===1?node:node.parentElement
    const span=element?.closest?.('[data-inline-plugin="mention"]')
    const entry=span?widgetEntries.get(span):null
    return entry&&span.isConnected?entry:null
  }
  const ownedAtCaret=()=>ownedAtNode(document.defaultView?.getSelection?.()?.anchorNode)
  const ownedAtDeletionBoundary=inputType=>{
    const selection=document.defaultView?.getSelection?.()
    if(!selection?.isCollapsed||!selection.anchorNode)return null
    const node=selection.anchorNode,offset=selection.anchorOffset
    let adjacent=null
    if(inputType==='deleteContentBackward'){
      if(node.nodeType===3&&offset===0)adjacent=node.previousSibling
      else if(node.nodeType===1&&offset>0)adjacent=node.childNodes[offset-1]
    }else if(inputType==='deleteContentForward'){
      if(node.nodeType===3&&offset===(node.textContent?.length??0))adjacent=node.nextSibling
      else if(node.nodeType===1)adjacent=node.childNodes[offset]
    }
    const entry=adjacent?widgetEntries.get(adjacent):null
    return entry&&entry.span.isConnected?entry:null
  }
  const offsetInSpan=(entry,node,offset)=>{
    if(!node||!entry.span.contains(node))return null
    try{
      const range=document.createRange()
      range.selectNodeContents(entry.span)
      range.setEnd(node,offset)
      return range.toString().length
    }catch{return null}
  }
  const caretOffsetInSpan=entry=>{
    const selection=document.defaultView?.getSelection?.()
    return selection?offsetInSpan(entry,selection.anchorNode,selection.anchorOffset):null
  }
  /** A boundary immediately outside the label is equivalent to its
   * first/last text position, but only when the other endpoint actually
   * belongs to this same owned label.
   */
  const labelBoundaryOffset=(entry,node,at)=>{
    const span=entry.span,text=span.textContent??''
    if(span.contains(node))return offsetInSpan(entry,node,at)
    if(node===span.nextSibling&&at===0)return text.length
    if(node===span.previousSibling&&node.nodeType===3
      &&at===(node.textContent?.length??0))return 0
    if(node===span.parentNode){
      const index=Array.prototype.indexOf.call(node.childNodes,span)
      if(at===index)return 0
      if(at===index+1)return text.length
    }
    return null
  }
  return {
    setCaret, fieldForSpan, ownsEvent, ownedAtNode, ownedAtCaret, ownedAtDeletionBoundary,
    offsetInSpan, caretOffsetInSpan, labelBoundaryOffset,
  }
}
