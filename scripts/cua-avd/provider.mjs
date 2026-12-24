// Synthetic model only. All CUA declarations/results must come from the installed APK.
// No credentials, model request body, window content or raw tree are persisted.
import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'

const forbidden = /ANDROID_(?:SCOPE_UNAVAILABLE|VIRTUAL_SCREEN_MISSING|TREE_UNAVAILABLE|READER_UNAVAILABLE|SESSION_PERMISSION_DENIED|VIRTUAL_STARTER_NOT_SHOWN|VIRTUAL_PREPARATION_UNKNOWN|VIRTUAL_PRESENTATION_UNAVAILABLE|VIRTUAL_PREPARATION_REFUSED)/
const oldPhone = /^(?:android_ui_|android_act_|cuaStatus$|cua_status$|android_screen_|android_app_)/
export function resultValue(block) {
  assert.ok(block && !block.is_error, 'tool result is an error')
  const text = typeof block.content === 'string' ? block.content
    : block.content?.find(x=>x.type === 'text')?.text
  assert.equal(typeof text,'string','missing text result')
  try{return JSON.parse(text)}catch{throw Error('tool result JSON parse failed')}
}
function latestResult(messages, id) {
  const hits = messages.flatMap(m=>Array.isArray(m.content) ? m.content : []).filter(x=>x.type==='tool_result'&&x.tool_use_id===id)
  assert.equal(hits.length,1,'missing or duplicate actual tool result')
  return hits[0]
}
export function modelFixture(marker, reply) {
  const state={turns:0,done:false,scenario:null,evidence:[]}
  const begin=(label,prompt,expect,reader,answer,action=null) => {
    assert.ok(!state.scenario || state.scenario.finished,'previous scenario incomplete')
    state.scenario={label,prompt,expect,reader,answer,action,finished:false,step:0,ops:[],reviewed:false}
    return state.scenario
  }
  begin('no-connector',marker,'absent',null,reply)
  function emit(res,model,id,action) {
    const event=(type,payload={})=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n')
    res.writeHead(200,{'content-type':'text/event-stream'})
    event('message_start',{message:{id:'msg_'+id,type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:8,output_tokens:0}}})
    if(action.method){
      event('content_block_start',{index:0,content_block:{type:'tool_use',id:action.id,name:'cua',input:{}}})
      event('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({method:action.method,params:action.params})}})
    }else{
      event('content_block_start',{index:0,content_block:{type:'text',text:''}})
      event('content_block_delta',{index:0,delta:{type:'text_delta',text:action.text}})
    }
    event('content_block_stop',{index:0})
    event('message_delta',{delta:{stop_reason:action.method?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:7}})
    event('message_stop')
    res.end()
  }
  const finish=(sc,text,error=null)=>{
    sc.finished=true;sc.error=error
    state.evidence.push({scenario:sc.label,expected:sc.expect,reader:sc.reader,declared:sc.declared,
      methods:sc.ops.map(o=>o.method),timings:sc.ops.filter(o=>Number.isSafeInteger(o.durationMs)).map(o=>({method:o.method,ms:o.durationMs})),seedSeen:sc.seedSeen===true,capabilities:sc.capabilities??null,capabilityObservation:sc.capabilityObservation??null,action:sc.actionResult??null,textResult:sc.textResult??null,screenshot:sc.screenshot??null,screenCapture:sc.screenCapture??null,
      ...(error?{error}:{})})
    return{text}
  }
  const next=(sc,method,params={})=>{
    const id='toolu_'+sc.label.replace(/[^a-z0-9]/g,'_')+'_'+sc.step++
    const op={id,method,params,requestedAt:Date.now()};sc.ops.push(op);sc.pending=op
    return op
  }
  function decide(input){
    const sc=state.scenario
    const {messages,tools}=input
    assert.ok(Array.isArray(messages),'missing messages')
    assert.ok(messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes(sc.prompt)),'no exact scenario prompt')
    const names=(tools??[]).map(t=>t.name)
    assert.equal(names.some(n=>oldPhone.test(n)),false,'legacy phone or private status tool is model-visible')
    assert.ok(names.filter(n=>n==='cua').length<=1,'duplicate cua tool')
    sc.declared=names.includes('cua')
    if(sc.finished) return{text:sc.error?'AVD_FAILURE':sc.answer}
    if(!sc.pending){
      if(sc.expect==='absent'){
        assert.equal(sc.declared,false,'CUA must be absent')
        return finish(sc,sc.answer)
      }
      if(sc.expect==='denied' && !sc.declared) return finish(sc,sc.answer)
      assert.equal(sc.declared,true,'CUA missing from actual standard-session declaration')
      return next(sc,'getCapabilities',{})
    }
    const op=sc.pending
    const block=latestResult(messages,op.id)
    op.durationMs=Math.max(0,Date.now()-op.requestedAt)
    if(sc.expect==='denied'){
      const text=JSON.stringify(block.content)
      assert.ok(block.is_error && /ANDROID_SESSION_PERMISSION_DENIED|permission/i.test(text),'expected read-only permission denial')
      return finish(sc,sc.answer)
    }
    if(block.is_error && op.method==='invoke' && sc.action==='deny'){
      assert.ok(sc.denied===true,'no genuine approval denial click received')
      assert.ok(/ANDROID_ACTION_APPROVAL_DENIED|read-only session requires official approval/.test(JSON.stringify(block.content)), 'invoke did not receive approval denial')
      sc.actionResult='denied-no-readback-yet'
      return next(sc,'getState',{appHandle:sc.appHandle,windowId:sc.windowId})
    }
    if(block.is_error){
      const code=JSON.stringify(block.content).match(forbidden)?.[0]??'TOOL_ERROR'
      throw Error(op.method+':'+code)
    }
    if(op.method==='screenshot'){
      const image=Array.isArray(block.content)&&block.content.find(x=>x.type==='image'&&x.source?.type==='base64'&&
        /^image\/(?:png|jpeg|webp)$/.test(x.source.media_type)&&typeof x.source.data==='string'&&x.source.data.length>0)
      assert.ok(image,'actual model result has no screenshot image')
      const bytes=Buffer.from(image.source.data,'base64'),mediaType=image.source.media_type
      const magic=mediaType==='image/png'?bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a':
        mediaType==='image/jpeg'?bytes.subarray(0,2).toString('hex')==='ffd8':
        bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'
      assert.ok(bytes.length>8&&magic,'model screenshot bytes do not match actual media type')
      sc.screenCapture={mediaType,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),previewSameCapture:'not-verified'}
      sc.screenshot='image-returned'
      return finish(sc,sc.answer)
    }
    const val=resultValue(block)
    if(op.method==='getCapabilities'){
      // Capture only bounded capability enums/booleans, not tree, screenshot,
      // arbitrary model result content, native handles or device identifiers.
      const known=(value,allowed)=>value==null?'missing':allowed.includes(value)?value:'other'
      const bool=value=>typeof value==='boolean'?value:null
      const a=val?.android??{}, permissions=val?.permissions??{}
      sc.capabilityObservation={
        platform:known(val?.platform,['android','linux','darwin','win32','windows','macos']),
        screenId:known(a.screenId,['virtual-1']),
        reader:known(a.reader,['a11y','shizuku']),
        treeRead:bool(a.treeRead),nodeClick:bool(a.nodeClick),nodeText:bool(a.nodeText),
        screenRecording:bool(a.screenRecording),sessionMode:known(a.sessionMode,['read-only','workspace-write','full-access','auto-review']),
        actionApprovalRequired:bool(a.actionApprovalRequired),accessibility:bool(permissions.accessibility),
        permissionsScreenRecording:bool(permissions.screenRecording),
        reason:a.reason==null?null:known(a.reason,['ANDROID_BACKEND_MISMATCH','ANDROID_SCOPE_UNAVAILABLE','ANDROID_TARGET_UNAVAILABLE','ANDROID_SESSION_PERMISSION_DENIED','ANDROID_BRIDGE_UNAVAILABLE','ANDROID_VIRTUAL_SCREEN_MISSING','ANDROID_TREE_UNAVAILABLE','ANDROID_READER_UNAVAILABLE','ANDROID_VIRTUAL_PREPARATION_UNKNOWN','ANDROID_VIRTUAL_PREPARATION_REFUSED','ANDROID_REFUSED','ANDROID_DELIVERY_REVOKED']),
        hasAndroid:!!val?.android
      }
      assert.equal(val.platform,'android','getCapabilities.platform mismatch')
      assert.equal(val.android?.screenId,'virtual-1','getCapabilities.android.screenId mismatch')
      assert.equal(val.android?.reader,sc.reader,'getCapabilities.android.reader mismatch')
      assert.equal(val.android?.treeRead,true,'getCapabilities.android.treeRead mismatch')
      const mode=sc.label.startsWith('read-only')?'read-only':'workspace-write'
      assert.equal(val.android?.sessionMode,mode,'getCapabilities.android.sessionMode mismatch')
      assert.equal(val.android?.actionApprovalRequired,mode==='read-only','getCapabilities.android.actionApprovalRequired mismatch')
      assert.equal(val.permissions?.accessibility,sc.reader==='a11y','getCapabilities.permissions.accessibility mismatch')
      sc.capabilities={reader:val.android.reader,treeRead:val.android.treeRead,sessionMode:val.android.sessionMode,actionApprovalRequired:val.android.actionApprovalRequired,
        nodeClick:val.android.nodeClick===true,nodeText:val.android.nodeText===true,
        screenRecording:val.permissions?.screenRecording===true}
      if(sc.expect==='capabilities-only')return finish(sc,sc.answer)
      return next(sc,'getApp',{selector:'virtual-1'})
    }
    if(op.method==='getApp'){
      assert.equal(val.running,true,'getApp.running mismatch')
      assert.ok(typeof val.appHandle==='string'&&val.appHandle.length>0,'getApp.appHandle absent')
      sc.appHandle=val.appHandle
      return next(sc,'listWindows',{appHandle:val.appHandle})
    }
    if(op.method==='listWindows'){
      assert.ok(Array.isArray(val)&&val.length===1,'wrong window count')
      const win=val[0]
      assert.ok(typeof win.windowId==='string'&&win.bounds?.width>0&&win.bounds?.height>0,'listWindows invalid id or bounds')
      sc.windowId=win.windowId
      return next(sc,'getState',{appHandle:sc.appHandle,windowId:sc.windowId})
    }
    if(op.method==='getState'){
      assert.equal(val.appHandle,sc.appHandle,'getState.appHandle mismatch')
      assert.equal(val.windowId,sc.windowId,'getState.windowId mismatch')
      assert.equal(val.truncated,false,'getState.truncated mismatch')
      const rows=JSON.parse(val.tree)
      assert.ok(Array.isArray(rows)&&rows.length>0,'empty or invalid real tree')
      const label=(r,pattern)=>[r.text,r.description].some(v=>typeof v==='string'&&pattern.test(v))
      const has=(pattern)=>rows.some(r=>label(r,pattern))
      sc.seedSeen=has(/DeepCode (?:虚拟屏|virtual screen)|CUA 本地测试页/)
      assert.ok(sc.seedSeen,'actual virtual-display seed or review page not observed')
      if(sc.action==='capture'){
        assert.equal(sc.capabilities.screenRecording,true,'screenshot capability absent in fresh capture-only observation')
        return next(sc,'screenshot',{appHandle:sc.appHandle,windowId:sc.windowId})
      }
      if(sc.action && !sc.actionResult){
        assert.equal(sc.capabilities.nodeClick,true,'connector did not advertise actual click in known fixture')
        if(sc.action==='click')assert.equal(sc.capabilities.nodeText,true,'connector did not advertise text entry in known fixture')
        assert.ok(has(/尚未点击/),'test button must be untouched')
        const node=rows.find(r=>r.invoke===true&&label(r,/^测试点击$/))
        assert.ok(node?.elementId&&val.snapshotId,'actual review page button or snapshot reference missing')
        sc.clickSnapshot=val.snapshotId
        return next(sc,'invoke',{appHandle:sc.appHandle,windowId:sc.windowId,snapshotId:val.snapshotId,elementId:node.elementId})
      }
      if(sc.actionResult==='denied-no-readback-yet'){
        assert.ok(has(/尚未点击/)&&!has(/^已点击$/),'denied click changed fixture')
        sc.actionResult='denied-confirmed-unchanged'
      }else if(sc.actionResult==='clicked-no-readback-yet'){
        assert.ok(has(/^已点击$/),'actual fixture text did not change')
        sc.actionResult='clicked-confirmed-readback'
        const edits=rows.filter(r=>r.setValue===true&&typeof r.elementId==='string')
        assert.equal(edits.length,1,'expected one actual editable fixture node')
        assert.ok(val.snapshotId&&val.snapshotId!==sc.clickSnapshot,'fresh post-click snapshot required before text action')
        sc.editValue='avdtext-'+sc.label
        sc.editSnapshot=val.snapshotId
        return next(sc,'setValue',{appHandle:sc.appHandle,windowId:sc.windowId,snapshotId:val.snapshotId,elementId:edits[0].elementId,value:sc.editValue})
      }
      if(sc.textResult==='set-no-readback-yet'){
        assert.ok(rows.some(r=>r.setValue===true&&r.text===sc.editValue),'actual fixture input text did not match single setValue')
        assert.ok(has(/^已点击$/),'text edit changed unrelated click state')
        sc.textResult='set-confirmed-readback'
      }
      if(sc.action==='click'&&sc.capabilities.screenRecording)return next(sc,'screenshot',{appHandle:sc.appHandle,windowId:sc.windowId})
      return finish(sc,sc.answer)
    }
    if(op.method==='setValue'){
      assert.equal(val.dispatched,true,'official setValue did not dispatch')
      sc.textResult='set-no-readback-yet'
      return next(sc,'getState',{appHandle:sc.appHandle,windowId:sc.windowId})
    }
    if(op.method==='invoke'){
      assert.notEqual(sc.action,'deny','read-only invoke returned success despite denial')
      assert.equal(val.dispatched,true,'official invoke did not dispatch')
      sc.actionResult='clicked-no-readback-yet'
      return next(sc,'getState',{appHandle:sc.appHandle,windowId:sc.windowId})
    }
    throw Error('unexpected method')
  }
  const server=createServer(async(req,res)=>{
    if(req.method==='GET'&&req.url==='/done')return res.writeHead(state.done?204:202).end()
    if(req.method!=='POST'||req.url!=='/v1/messages')return res.writeHead(404).end()
    try{
      let raw=''
      for await(const chunk of req){raw+=chunk;if(raw.length>4000000)throw Error('body')}
      const input=JSON.parse(raw)
      if(!Array.isArray(input.messages)||!input.messages.some(m=>m.role==="user"&&JSON.stringify(m.content).includes(state.scenario.prompt)))return res.writeHead(400).end()
      state.turns++
      let action
      try{action=decide(input)}catch(error){
        // only bounded invariant/error codes, not raw tool-result or model messages
        const message=String(error.message).split('\n')[0].slice(0,140)
        action=finish(state.scenario,'AVD_FAILURE',message)
      }
      emit(res,input.model,state.turns,action)
    }catch{if(!res.headersSent)res.writeHead(400);res.end()}
  })
  return {server,state,begin}
}
