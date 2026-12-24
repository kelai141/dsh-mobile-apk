import {randomUUID} from 'node:crypto'
import {rpc} from '../candidate-avd/session.mjs'
// Pinned exact RC2 generated Typert contract: session/prompt, direct service
// sessionController, SessionPromptRequest {requestId,sessionId,mode,content}.
// Same owner-authenticated WebView gateway as the installed app's own UI.
// No model/tool/permission API bypass; unknown acceptance is never replayed.
export async function admitOfficialPrompt(evaluate,sid,prompt,{invoke=rpc,id=randomUUID}={}){
  if(typeof sid!=='string'||!sid||typeof prompt!=='string'||!prompt.trim())throw Error('invalid official prompt')
  if(!await evaluate(expected=>document.documentElement.getAttribute('data-dsh-session-id')===expected,sid)){
    throw Error('official session changed before admission')
  }
  const requestId=id()
  const result=await invoke(evaluate,'session/prompt',{request:{
    requestId,sessionId:sid,mode:'queue',content:[{type:'text',text:prompt}],clientTimeZone:'UTC'
  }})
  if(result?.accepted!==true)throw Error('official session/prompt admission refused')
  return requestId
}
