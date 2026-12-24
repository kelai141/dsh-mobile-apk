// Serialized into the installed WebView. No direct approval RPC or policy
// mutation: select the real exact virtual-screen question option then Submit.
// The caller owns phase state and never replays a dispatched DOM click.
export function grantQuestionStep({sid,prompt,phase}){
  const norm=value=>String(value??'').replace(/\s+/g,' ').trim()
  const choiceNames=['Allow for this session','本会话允许','允许本次会话','在本次会话中允许']
  const denyNames=['Deny','拒绝','不允许']
  const submitNames=['Submit','提交']
  const aliasQuestion=/Allow computer use to launch if needed, read, capture, and control Android virtual display virtual-1 \(all visible apps\)\?|Android virtual display virtual-1 \(all visible apps\).*本.{0,3}会话/
  if(document.documentElement.getAttribute('data-dsh-session-id')!==sid||
    !norm(document.body.innerText).includes(prompt)||!['select','submit'].includes(phase))return false
  const visible=(el,requireEnabled=true)=>{
    if(requireEnabled&&(el.disabled||el.getAttribute('aria-disabled')==='true'))return false
    const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2
    return r.width>0&&r.height>0&&el.contains(document.elementFromPoint(x,y))
  }
  const label=el=>norm(el.getAttribute('aria-label')||el.innerText).replace(/^\d+\s+/, '')
  const selector='button,[role=button],[role=radio],[role=option],label'
  const choices=[...document.querySelectorAll(selector)].filter(el=>choiceNames.includes(label(el))&&visible(el))
  if(choices.length!==1)return false
  const choice=choices[0]
  // Find the narrow visible question container containing the exact alias,
  // its deny alternative, and one enabled Submit. Never submit a whole page.
  let card=choice.parentElement
  let submit=null
  for(let depth=0;card&&card!==document.body&&depth<10;depth++,card=card.parentElement){
    if(!aliasQuestion.test(norm(card.innerText)))continue
    const controls=[...card.querySelectorAll(selector)]
    const denies=controls.filter(el=>denyNames.includes(label(el))&&visible(el))
    const submits=controls.filter(el=>submitNames.includes(label(el))&&visible(el,phase==='submit'))
    if(denies.length===1&&submits.length===1){submit=submits[0];break}
  }
  if(!submit)return false
  if(phase==='select'){choice.click();return true}
  // Only after caller recorded the exact choice click. Where official controls
  // expose a selection attribute, reject an explicitly unselected choice.
  for(const attr of ['aria-checked','aria-selected','aria-pressed'])if(choice.getAttribute(attr)==='false')return false
  submit.click()
  return true
}
