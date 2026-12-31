// No accounts, browsers, external MCP endpoints or user configuration.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
const moduleURL = new URL('mirabase-legacy-sse.mjs', import.meta.url)
const app = fileURLToPath(moduleURL)
const key = 'fixture-' + randomUUID()
const other = 'other-' + randomUUID()
const auth = { Authorization: 'Bearer ' + key }
const version = '2024-11-05'
const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo:{name:'fixture',version:'1'} } }
const listed = { jsonrpc: '2.0', id: 'look', method: 'tools/list' }
const ready = { jsonrpc: '2.0', method: 'notifications/initialized' }
const call = id => ({ jsonrpc:'2.0', id, method:'tools/call', params:{ name:'fixture.read', arguments:{} } })
const reply = (id, result) => ({ jsonrpc:'2.0', id, result })
const sendKeys = [key,other]
const clean = s => assert.ok(sendKeys.every(k => !s.includes(k)), 'Unexpected credential echo')
async function until(check) {
  for (let n=0;n<250;n++) { if (check()) return; await sleep(10) }
  assert.fail('Local bridge timed out')
}
function start(env, args=[app,'--start']) {
  const p = spawn(process.execPath, args, {env, stdio:['ignore','pipe','pipe']})
  let out = '', err = ''
  p.stdout.setEncoding('utf8').on('data', c => {out+=c})
  p.stderr.setEncoding('utf8').on('data', c => {err+=c})
  const closed = once(p, 'close').then(([code])=>{ clean(out + err); return {out,err,code} })
  return {p,closed,read:()=>out}
}
async function fixture(t, suffix = '/mcp') {
  const seen = []
  const mock = createServer(async (req,res) => {
    let text = ''
    for await (const piece of req) text += piece
    const m=JSON.parse(text)
    seen.push({ method:m.method, id:m.id, path:req.url, authorization:req.headers.authorization===auth.Authorization,
      session:req.headers['mcp-session-id']==='upstream-session', protocol:req.headers['mcp-protocol-version'] })
    if(m.id===4) return res.writeHead(307,{location:'/bad'}).end()
    if(m.id===5) return res.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({error:key}))
    if(m.id===6) return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply(6,{text:key})))
    if(m.id===7) return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply(999,{})))
    if(m.id===8) return res.writeHead(403,{'content-type':'application/json'}).end(JSON.stringify(reply(8,{isError:true, content:[]})))
    if(m.method==='notifications/initialized') return res.writeHead(202).end()
    if(m.method==='tools/list') return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply(m.id,{tools:[{name:'fixture.read'}]})))
    const result = m.method==='initialize' ? {protocolVersion:version, capabilities:{tools:{}}, serverInfo:{name:'fake',version:'1'}} :
       {content:[{type:'text',text:'分片测试 🐳'}]}
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8', ...(m.method==='initialize'?{'mcp-session-id':'upstream-session'}:{})})
    res.write(': ping\r\nid: 1\r\nevent: message\r\n')
    if(m.id===2) res.write('data: {"jsonrpc":"2.0",\r\ndata: "method":"notifications/progress","params":{"progressToken":1,"progress":1}}\r\n\r\n')
    const data=Buffer.from('data: '+ JSON.stringify(reply(m.id,result))+'\r\n\r\n')
    for(const byte of data){ res.write(Buffer.from([byte]));if(byte===13||byte>=224) await sleep(1) }
    res.end()
  })
  mock.listen(0,'127.0.0.1')
  await once(mock,'listening')
  const url='http://127.0.0.1:'+mock.address().port+suffix
  const child=start({ MIRABASE_MCP_URL:url, MIRABASE_AGENT_AUTH:other })
  t.after(async()=>{child.p.kill();const {err,out}=await child.closed;mock.closeAllConnections();mock.close();assert.equal(err,'');assert.match(out,/^http:\/\/127\.0\.0\.1:\d+\/sse\n$/)})
  await until(()=>child.read().includes('\n'))
  return {seen,local:child.read().trim()}
}
async function http(url,headers=auth,content=undefined) {
  const req=request(url,{method:content===undefined?'GET':'POST',headers:content===undefined?headers:{'Content-Type':'application/json',...headers}})
  const reply=once(req,'response')
  req.end(content===undefined?undefined:typeof content==='string'?content:JSON.stringify(content))
  const [res]=await reply
  if(res.statusCode!==200) res.resume()
  return res
}
async function connect(local) {
  const response=await http(local)
  assert.equal(response.statusCode,200)
  assert.match(response.headers['content-type'],/text\/event-stream/)
  const frames=[]
  let rest=''
  response.setEncoding('utf8').on('data',part=>{
    clean(part)
    rest+=part
    while(rest.includes('\n\n')){
      const end=rest.indexOf('\n\n')
      const next=rest.slice(0,end)
      rest=rest.slice(end+2)
      clean(next)
      if(!next.startsWith(':')) frames.push(next)
    }
  })
  await until(()=>frames.length>0)
  const endpoint=frames.shift().replace('event: endpoint\ndata: ','')
  assert.equal(new URL(endpoint).origin,new URL(local).origin)
  assert.match(new URL(endpoint).pathname,/^\/messages$/)
  assert.match(new URL(endpoint).search,/^\?sessionId=[0-9a-f-]{36}$/)
  const receive=async()=>{await until(()=>frames.length>0);return JSON.parse(frames.shift().replace('event: message\ndata: ',''))}
  const send=async msg=>assert.equal((await http(endpoint,auth,msg)).statusCode,202)
  return {endpoint,receive,send,close:()=>response.destroy()}
}

test('manual start only, mandatory endpoint, restricted schemes, no debug or proxy', async()=>{
  const ok='http://127.0.0.1:49999/mcp'
  const cfg=MIRABASE_MCP_URL=>({MIRABASE_MCP_URL})
  for(const [env,args] of [[{},undefined],[cfg(ok),[app]],[cfg('http://example.invalid/mcp')],[cfg(ok+'?x=y')],[cfg(ok+'?toolsets=core,memory&toolsets=core,memory')],[cfg(ok+'?toolsets=core,memory&x=true')],[cfg(ok+'?toolsets=core,admin')],[cfg(ok+'?toolsets=core,memory,knowledge,admin')],[cfg(ok+'/orders')],[cfg('https://user@example.invalid/mcp')],[{...cfg(ok),NODE_DEBUG:'any'}],[{...cfg(ok),NODE_USE_ENV_PROXY:'1'}]]){
    const child=start(env,args)
    const timer=setTimeout(()=>child.p.kill(),2000)
    const result=await child.closed
    clearTimeout(timer)
    assert.equal(result.out,'')
    assert.equal(result.code,1)
  }
  const imported=start(cfg(ok),['--input-type=module','-e','import '+JSON.stringify(moduleURL.href)])
  const result=await imported.closed
  assert.equal(result.code,0);assert.equal(result.out,'')
})
test('legacy endpoint, negotiated version, tools/list and tools/call, progress, UTF-8, 202 notification',async t=>{
  const {seen,local}=await fixture(t)
  const conn=await connect(local)
  await conn.send(init);assert.equal((await conn.receive()).result.protocolVersion,version)
  await conn.send(ready);await until(()=>seen.length===2)
  await conn.send(listed);assert.equal((await conn.receive()).result.tools[0].name,'fixture.read')
  await conn.send(call(2));assert.equal((await conn.receive()).method,'notifications/progress')
  assert.equal((await conn.receive()).result.content[0].text,'分片测试 🐳')
  assert.deepEqual(seen.map(x=>x.method),['initialize','notifications/initialized','tools/list','tools/call'])
  assert.ok(seen.every(x=>x.path==='/mcp' && x.authorization))
  assert.ok(seen.slice(1).every(x=>x.session && x.protocol===version))
  conn.close()
})
test('host and origin pinning, no ambient credential, one owner, both requests require auth, stale endpoint rejected',async t=>{
  const {seen,local}=await fixture(t)
  const invalid={Authorization:'Bearer '+other}
  for(const [headers,code] of [[{},401],[{...auth,Host:'evil.invalid'},403],[{...auth,Origin:'null'},403],[{...auth,Origin:'https://evil.invalid'},403],[{...auth,'X-Forwarded-Host':'a'},403]]){
    assert.equal((await http(local,headers)).statusCode,code)
  }
  assert.equal((await http(local+'?key=x')).statusCode,404)
  const conn=await connect(local)
  assert.equal((await http(local)).statusCode,409)
  assert.equal((await http(local,invalid)).statusCode,403)
  for(const [headers,code] of [[{},401],[invalid,403],[{...auth,Host:'evil.invalid'},403],[{...auth,Origin:'https://evil.invalid'},403],[{...auth,'Content-Type':'text/plain'},415]]){
    assert.equal((await http(conn.endpoint,headers,init)).statusCode,code)
  }
  assert.equal((await http(conn.endpoint+'&x=1',auth,init)).statusCode,404)
  assert.equal((await http(conn.endpoint,auth,'{')).statusCode,400)
  assert.equal((await http(conn.endpoint,auth,{...init,method:'arbitrary/send'})).statusCode,400)
  assert.equal((await http(conn.endpoint,auth,listed)).statusCode,409)
  conn.close();await sleep(35)
  assert.equal((await http(local,invalid)).statusCode,403)
  const fresh=await connect(local)
  assert.notEqual(fresh.endpoint,conn.endpoint)
  assert.equal((await http(conn.endpoint,auth,init)).statusCode,404)
  assert.deepEqual(seen,[])
  fresh.close()
})
test('no redirect, no replay, no credential echo, error IDs and 403 result preserved',async t=>{
  const {seen,local}=await fixture(t)
  const conn=await connect(local)
  await conn.send(init);await conn.receive();await conn.send(ready);await until(()=>seen.length===2)
  for(const id of [4,5,6,7,8]){
    await conn.send(call(id))
    const response=await conn.receive()
    assert.equal(response.id,id)
    if(id===8) assert.equal(response.result.isError,true)
    else assert.equal(response.error.code,-32000)
  }
  assert.equal(seen.length,7)
  assert.ok(seen.every(x=>x.path==='/mcp'))
  conn.close()
})

test('only the Console toolsets are sent, preserving comma encoding and full upstream path',async t=>{
  for(const path of ['/mcp?toolsets=core,memory','/mcp?toolsets=core,memory,knowledge','/mcp?toolsets=core%2Cmemory','/api/mcp?toolsets=core%2cmemory%2Cknowledge']) {
    const {seen,local}=await fixture(t,path)
    const conn=await connect(local)
    await conn.send(init);await conn.receive();await conn.send(ready);await until(()=>seen.length===2)
    await conn.send(listed);await conn.receive()
    assert.equal(seen.length,3)
    assert.ok(seen.every(x=>x.path===path))
    conn.close()
  }
})

test('starts when a folder in its path is a link',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'mira-sse-'))
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  symlinkSync(dirname(app),join(folder,'linked'),'junction')
  // Without an address the bridge says what is missing. Silence would mean that it never started.
  const env={...process.env}; delete env.MIRABASE_MCP_URL
  const {err,code}=await start(env,[join(folder,'linked','mirabase-legacy-sse.mjs'),'--start']).closed
  assert.equal(code,1)
  assert.match(err,/MIRABASE_MCP_URL/)
})
