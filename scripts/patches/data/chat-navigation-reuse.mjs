// A new timeline can represent a step boundary inside the same turn. The
// navigation preview depends on visible nodes, not the step/timing metadata.
const marker = 'dsh-mobile chat navigation reuse'
const member = 'touch(turns,locations,nodes){if(turns.size===0)return;'
const rebuild = 'this.navigation.rebuild(input.timeline,this.locations,this.store);'
const touch = 'this.navigation.touch(turnsOf(contentOnly),this.locations,this.store);'
const original = 'if(structural||input.timeline!==this.timeline)' + rebuild + 'else ' + touch

// A move can dirty the old turn even when the upsert only carries the new one.
// changedTurnOrders includes removals and the previous and next turn of a move.
// Always use the projected upserts, including secondary label/skill changes.
const dispatch = `/* ${marker} */
if(structural||input.timeline!==this.timeline){
  const order=input.timeline.turnOrder,previous=this.timeline?.turnOrder;
  if(previous===void 0||(previous!==order&&!sameReferences$1(previous,order))){
    ${rebuild}
  }else{
    const dirty=turnsOf(upserts);
    for(const turn of changedTurnOrders)dirty.add(turn);
    for(const turn of input.changedTurns??EMPTY_TURNS)dirty.add(turn);
    this.navigation.reconcileTurns(dirty,order,this.locations,this.store);
  }
}else ${touch}`

// touch() can only replace existing items. Here a turn can gain its first
// visible node or lose its last one. Preserve both the array and index when
// nothing changed. Only copy ordered references after a real preview change.
const reconcile = `reconcileTurns(turns,order,locations,nodes){
  const edits=new Map;
  for(const turn of turns){
    const item=turnNavigationItem(turn,locations,nodes);
    if(!sameTurnNavigationItem(this.byTurn.get(turn),item))edits.set(turn,item);
  }
  if(edits.size===0)return;
  const next=[],byTurn=new Map;
  for(const turn of order){
    const item=edits.has(turn)?edits.get(turn):this.byTurn.get(turn);
    if(item===void 0)continue;
    next.push(item);
    byTurn.set(turn,item);
  }
  if(!sameReferences$1(this.current,next)){
    this.current=next;
    this.byTurn=byTurn;
  }
}`

// Fail closed on a different builder, changed location invalidation, or a
// different preview equality rule. replace() / replay always rebuild in full.
const guards = [
  'var MutableTurnNavigationIndex=class{current=EMPTY_ITEMS;byTurn=new Map;items(){return this.current}',
  member,
  'function sameTurnNavigationItem(left,right){if(left===void 0||right===void 0)return left===right;' +
    'return left.turn===right.turn&&left.anchorKey===right.anchorKey&&left.prompt===right.prompt&&left.response===right.response}',
  'function turnNavigationItem(turn,locations,nodes){const loaded=locations.getTurn(turn).map(key=>nodes.get(key))',
  'function sameReferences$1(left,right){return left.length===right.length&&left.every((value,index)=>value===right[index])}',
  'function turnsOf(nodes){const turns=new Set;for(const node of nodes){const turn=locationCoordinates(node.location).turn;' +
    'if(turn!==void 0)turns.add(turn)}return turns}',
  'if(previous?.turn!==void 0)changedTurns.add(previous.turn);if(position.turn!==void 0)changedTurns.add(position.turn)',
  'if(!positions.has(key)&&position.turn!==void 0)changedTurns.add(position.turn)',
  'this.store.replaceProcesses(this.order,this.locations);this.store.settleBottom(input.timeline.turnOrder,this.locations);' + rebuild,
  'apply(input){const upserts=this.skillNames.apply(this.referenceLabels.apply(input.upserts,this.store),this.store);',
  'changedTurnOrders=this.locations.rebuild(this.order,this.store)}this.locations.touch(contentOnly);',
]
const once = (s, anchor) => s.includes(anchor) && s.indexOf(anchor) === s.lastIndexOf(anchor)
const intact = source => guards.every(anchor => once(source, anchor))
const check = source => once(source, marker) && once(source, dispatch) &&
  once(source, reconcile + member) && !source.includes(original) && intact(source)

export const chatNavigationReuse = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js',
  scope: 'engine',
  check,
  apply(source) {
    if (check(source)) return source
    if (!intact(source) || !once(source, original) || source.includes(marker) || source.includes('reconcileTurns(')) {
      throw new Error('chat-navigation-reuse: unsupported or partial chat navigation index')
    }
    return source.replace(member, () => reconcile + member).replace(original, () => dispatch)
  },
}
