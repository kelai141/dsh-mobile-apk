import {point} from '../candidate-avd/session.mjs'
/** Dispatch once only, after the proven official UI point guard binds actual
 * session and exact draft in one evaluation. No retries on unknown dispatch. */
export async function guardedTouchSend(device,sid,prompt,{ime,waitFor}){
  const target=await waitFor('official send target stable and exact',async()=>{
    if(await ime())return false
    return device.evaluate(point,{target:'send',sid,marker:prompt})
  },15)
  if(!target||await ime())throw Error('scenario send changed before touch')
  const finalTarget=await device.evaluate(point,{target:'send',sid,marker:prompt})
  if(!finalTarget)throw Error('scenario send changed at dispatch')
  await device.evaluate.touch(finalTarget)
}
