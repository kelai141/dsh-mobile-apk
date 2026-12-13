// Only the model response is synthetic. Never read a user's keys or log a request.
import {createServer} from 'node:http'
export function modelFixture(marker, reply) {
  const state = {turns: 0, done: false}
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/done") return res.writeHead(state.done ? 204 : 202).end()
    if (req.method !== 'POST' || req.url !== '/v1/messages') return res.writeHead(404).end()
    try {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 4000000) throw Error('body')
      }
      const {messages, model} = JSON.parse(raw)
      const match = messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(marker))
      if (!match) return res.writeHead(400).end()
      state.turns++
      const event = (type, payload = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({type, ...payload}) + '\n\n')
      res.writeHead(200, {'content-type':'text/event-stream'})
      event('message_start', {message:{id:'msg_smoke',type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:8,output_tokens:0}}})
      event('content_block_start',{index:0,content_block:{type:'text',text:''}})
      event('content_block_delta',{index:0,delta:{type:'text_delta',text:reply}})
      event('content_block_stop',{index:0})
      event('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:7}})
      event('message_stop')
      res.end()
    } catch { res.writeHead(400).end() }
  })
  return {server, state}
}
