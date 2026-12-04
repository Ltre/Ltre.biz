const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {test}=require('node:test');
const {setTimeout:delay}=require('node:timers/promises');
const vm=require('node:vm');

test('web sends stream partial replies and queue later prompts with their selected model',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'codex-chat-send-'));
  const previousCli=process.env.CODEX_CHAT_CLI;
  const gate=path.join(home,'finish-first');
  let server,reader;
  t.after(async()=>{
    fs.writeFileSync(gate,'done');
    if(reader)await reader.cancel().catch(()=>{});
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
    if(previousCli===undefined)delete process.env.CODEX_CHAT_CLI;
    else process.env.CODEX_CHAT_CLI=previousCli;
    fs.rmSync(home,{recursive:true,force:true});
  });

  const workdir=path.join(home,'old workspace');
  const sid='12345678-1234-4123-8123-123456789abc';
  const missingSid='12345678-1234-4123-8123-123456789abd';
  const newSid='12345678-1234-4123-8123-123456789abe';
  const sessions=path.join(home,'.codex','sessions');
  const fakeCli=path.join(home,'codex'),trace=path.join(home,'trace.jsonl');
  const imageId='012345678901234567890123--test.png',uploads=path.join(home,'mydir','tmp');
  fs.mkdirSync(workdir);
  fs.mkdirSync(sessions,{recursive:true});
  fs.mkdirSync(uploads,{recursive:true});
  fs.writeFileSync(path.join(uploads,imageId),'image fixture');
  for(const id of [sid,missingSid]){
    fs.writeFileSync(path.join(sessions,'rollout-'+id+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id,cwd:workdir}})+'\n');
  }

  const fixture={home,trace,gate,workdir,sid,missingSid,newSid};
  fs.writeFileSync(fakeCli,'#!'+process.execPath+'\nconst fixture='+JSON.stringify(fixture)+';\n'+[
    "const fs=require('node:fs'),readline=require('node:readline');",
    "const emit=value=>console.log(JSON.stringify(value));",
    "const response=(id,result)=>emit({id,result});",
    "const notification=(threadId,method,params)=>emit({method,params:{...params,threadId}});",
    "const option=(model,efforts,hidden=false)=>({model,displayName:model,supportedReasoningEfforts:efforts.map(reasoningEffort=>({reasoningEffort})),defaultReasoningEffort:efforts[0],hidden});",
    "let busy=false,turnCount=0;",
    "readline.createInterface({input:process.stdin}).on('line',line=>{",
    " const {id,method,params}=JSON.parse(line);",
    " if(method==='initialize')return response(id,{});",
    " if(method==='model/list')return response(id,params.cursor?{data:[option('second-model',['next-effort'])]}:{data:[option('dynamic-model',['first-effort','next-effort']),option('hidden-model',[],true)],nextCursor:'next'});",
    " if(method==='thread/start')return response(id,{thread:{id:fixture.newSid,cwd:params.cwd}});",
    " if(method==='thread/resume'){",
    "  if(params.threadId===fixture.missingSid)return emit({id,error:{message:'no rollout found for thread id '+params.threadId}});",
    "  if(process.cwd()!==fixture.workdir||params.cwd!==fixture.workdir)return emit({id,error:{message:'wrong cwd'}});",
    "  return response(id,{thread:{id:params.threadId,cwd:params.cwd}});",
    " }",
    " if(method!=='turn/start')return;",
    " if(busy)return emit({id,error:{message:'Overlapping turn'}});",
    " const threadId=params.threadId,turnId='turn-'+(++turnCount),text=params.input[0].text;",
    " fs.appendFileSync(fixture.trace,JSON.stringify({...params,cwd:process.cwd()})+'\\n');",
    " busy=true;",
    " response(id,{turn:{id:turnId,status:'inProgress'}});",
    " notification(threadId,'turn/started',{turn:{id:turnId,status:'inProgress'}});",
    " notification(threadId,'error',{turnId,willRetry:true,error:{message:'Reconnecting...'}});",
    " notification(threadId,'item/agentMessage/delta',{turnId,itemId:'item-'+turnId,delta:'首段仍在'});",
    " notification(threadId,'item/agentMessage/delta',{turnId,itemId:'item-'+turnId,delta:'生成🐷e'});",
    " notification(threadId,'item/agentMessage/delta',{turnId,itemId:'item-'+turnId,delta:'\\u0301这是后续'});",
    " function finish(){",
    "  busy=false;",
    "  const failed=text==='请求耗尽额度';",
    "  notification(threadId,'turn/completed',{turn:{id:turnId,status:failed?'failed':'completed',error:failed?{codexErrorInfo:'usageLimitReached',message:'raw service error'}:null}});",
    " }",
    " if(text==='第一条'){",
    "  const deadline=Date.now()+3500;",
    "  const timer=setInterval(()=>{if(fs.existsSync(fixture.gate)||Date.now()>deadline){clearInterval(timer);finish()}},20);",
    " }else setTimeout(finish,40);",
    "});"
  ].join('\n'),{mode:0o700});

  t.mock.method(os,'homedir',()=>home);
  let quotaBlocked=false;
  t.mock.method(require('../quota'),'createQuota',()=>({
    get:async()=>({blocked:quotaBlocked}),
    markExhausted(){quotaBlocked=true}
  }));
  process.env.CODEX_CHAT_CLI=fakeCli;
  const {app}=require('../server');
  server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const cookie='demo_auth='+fs.readFileSync(path.join(home,'.codex-chat-demo-token'),'utf8');
  const headers={cookie,origin:base,'content-type':'application/json'};
  const get=route=>fetch(base+route,{headers,signal:AbortSignal.timeout(6000)});

  async function submit(text,options={},expected=202){
    const response=await fetch(base+'/api/send',{method:'POST',headers,body:JSON.stringify({sid,text,...options}),signal:AbortSignal.timeout(6000)});
    const result=await response.json();
    assert.equal(response.status,expected,JSON.stringify(result));
    return result;
  }
  async function finish(turnId){
    for(let i=0;i<160;i++){
      const status=await (await get('/api/send/'+turnId)).json();
      if(status.status!=='queued'&&status.status!=='running')return status;
      await delay(25);
    }
    assert.fail('test turn did not finish');
  }

  const catalog=await (await get('/api/models?sid='+sid)).json();
  assert.deepEqual(catalog.models.map(model=>[model.model,model.efforts]),[
    ['dynamic-model',['first-effort','next-effort']],['second-model',['next-effort']]
  ]);
  assert.equal((await submit('无效模型',{model:'hidden-model'},400)).code,'INVALID_MODEL');
  assert.equal((await submit('无效强度',{model:'second-model',reasoningEffort:'first-effort'},400)).code,'INVALID_REASONING_EFFORT');

  const stream=await get('/api/events?sid='+sid);
  assert.equal(stream.status,200);
  reader=stream.body.getReader();
  const decoder=new TextDecoder();
  let frames='';
  async function liveUntil(match){
    for(;;){
      const separator=frames.indexOf('\n\n');
      if(separator>=0){
        const frame=frames.slice(0,separator);
        frames=frames.slice(separator+2);
        if(frame.startsWith('event: live\ndata: ')){
          const live=JSON.parse(frame.slice('event: live\ndata: '.length));
          if(match(live))return live;
        }
        if(frame.startsWith('event: reply-delta\ndata: ')){
          const delta=JSON.parse(frame.slice('event: reply-delta\ndata: '.length));
          if(match({delta}))return {delta};
        }
      }else{
        const chunk=await reader.read();
        assert.equal(chunk.done,false);
        frames+=decoder.decode(chunk.value,{stream:true});
      }
    }
  }

  const first=await submit('第一条',{model:'dynamic-model',reasoningEffort:'first-effort'});
  const batch=await liveUntil(value=>value.delta?.turnId===first.turnId);
  assert.equal(batch.delta.text,'首段仍在生成🐷e\u0301这是');
  const tail=await liveUntil(value=>value.delta?.turnId===first.turnId);
  assert.equal(tail.delta.text,'后续');
  assert.equal((await (await get('/api/send/'+first.turnId)).json()).status,'running');
  const next=await submit('第二条',{model:'second-model',reasoningEffort:'next-effort',files:[imageId]});
  assert.equal(next.queued,true);
  assert.equal((await (await get('/api/send/'+next.turnId)).json()).status,'queued');
  assert.equal((await liveUntil(value=>value.queued===1)).active.turnId,first.turnId);
  assert.equal(fs.readFileSync(trace,'utf8').trim().split('\n').length,1);
  fs.writeFileSync(gate,'done');
  assert.equal((await finish(first.turnId)).status,'complete');
  assert.equal((await finish(next.turnId)).status,'complete');

  const newTurn=await submit('新会话',{sid:'new',model:'second-model',reasoningEffort:'next-effort'});
  assert.equal(newTurn.sid,newSid);
  assert.equal((await finish(newTurn.turnId)).status,'complete');
  const calls=fs.readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(calls.map(call=>[call.input[0].text,call.model,call.effort]),[
    ['第一条','dynamic-model','first-effort'],['第二条','second-model','next-effort'],['新会话','second-model','next-effort']
  ]);
  assert.equal(calls[0].cwd,workdir);
  assert.deepEqual(calls[1].input[1],{type:'localImage',path:path.join(uploads,imageId)});

  const missing=await finish((await submit('旧会话',{sid:missingSid})).turnId);
  assert.equal(missing.code,'SESSION_RESUME_FAILED');
  assert.doesNotMatch(missing.error,/rollout/);
  const exhausted=await finish((await submit('请求耗尽额度')).turnId);
  assert.equal(exhausted.code,'QUOTA_EXHAUSTED');
  assert.match(exhausted.error,/额度已用完/);
  assert.equal(quotaBlocked,true);
});

test('acceptance releases the composer and a later failure restores the submitted draft',async()=>{
  const reason='Codex 找不到或无法读取这段会话，可以在新会话中继续。你的输入已保留。';
  let component,post;
  let reply;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8'),{
    window:{markdownit:()=>({render:value=>value})},
    Vue:{createApp:value=>(component=value,{mount(){}})},
    fetch:async(url,options)=>{
      if(url==='/api/send'){
        post=JSON.parse(options.body);
        return {ok:true,status:202,json:async()=>({turnId:'test-turn',sid:'existing'})};
      }
      return new Promise(resolve=>{reply=resolve});
    },
    setTimeout:callback=>callback()
  });
  const ctx={...component.data(),...component.methods,activeSession:{canSend:true},curSid:'existing',
    loadSessions:async()=>{},loadQuota:async()=>{},modelsReady:true,modelChoice:'dynamic-model',effortChoice:'first-effort'};
  ctx.draft='尚未发出的文字';
  ctx.draftFiles=[{id:'attachment'}];
  await ctx.submitDraft();
  assert.equal(ctx.sending,false);
  assert.equal(ctx.draft,'');
  assert.equal(post.model,'dynamic-model');
  assert.equal(post.reasoningEffort,'first-effort');
  reply({ok:true,status:200,json:async()=>({status:'failed',code:'SESSION_RESUME_FAILED',error:reason})});
  await delay(0);
  assert.equal(ctx.sendError,reason);
  assert.equal(ctx.draft,'尚未发出的文字');
  assert.equal(ctx.draftFiles[0].id,'attachment');
});
