const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm');
const {normalize,isQuotaError,createQuota}=require('../quota');
test('actual windows and remaining percentages; no invented weekly window',()=>{
 let q=normalize({rateLimits:{primary:{usedPercent:11,windowDurationMins:300,resetsAt:123},secondary:{usedPercent:17,windowDurationMins:10080}}});
 assert.deepEqual(q.windows.map(w=>[w.label,w.remaining]),[['5 小时',89],['一周',83]]);
 assert.equal(normalize({rateLimits:{primary:{usedPercent:5,windowDurationMins:60}}}).windows.length,1);
 assert.equal(normalize({}).available,false);
 assert.equal(normalize({ordinaryUsageAllowed:false}).blocked,true);
 assert.equal(normalize({ordinaryUsageAllowed:true,rateLimits:{primary:{usedPercent:100,windowDurationMins:300}}}).blocked,false);
});
test('quota errors distinguished from temporary rate limits',()=>{
 assert.ok(isQuotaError({code:'usage_limit_reached'}));assert.ok(isQuotaError("You've hit your usage limit"));
 assert.equal(isQuotaError('429 rate_limit_exceeded requests per minute'),false);
});
test('failed refresh preserves exhaustion; authoritative recovery unlocks; single-flight',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-test-'));try{
 const cli=path.join(dir,'cli'),stateFile=path.join(dir,'state');fs.writeFileSync(stateFile,'{"blocked":true}');
 fs.writeFileSync(cli,'#!/bin/sh\nexit 1\n');fs.chmodSync(cli,0o700);
 const bad=createQuota({cli,cwd:dir,env:()=>process.env,stateFile});assert.equal((await bad.get()).blocked,true);assert.equal((await bad.get()).stale,true);
 fs.writeFileSync(cli,`#!${process.execPath}\nrequire('readline').createInterface({input:process.stdin}).on('line',s=>{const m=JSON.parse(s);if(m.id===1)console.log(JSON.stringify({id:1,result:{}}));if(m.id===2)console.log(JSON.stringify({id:2,result:{ordinaryUsageAllowed:true,rateLimits:{primary:{usedPercent:10,windowDurationMins:300}}}}))});`);
 const good=createQuota({cli,cwd:dir,env:()=>process.env,stateFile});const [a,b]=await Promise.all([good.get(),good.get()]);assert.equal(a.blocked,false);assert.equal(a,b);assert.equal(a.windows[0].remaining,90);
 good.markExhausted();assert.equal((await good.get()).blocked,true);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test('blocked input alerts without request and preserves draft',async()=>{
 let component,alerts=0,requests=0;vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8'),{window:{markdownit:()=>({render:x=>x})},Vue:{createApp:x=>(component=x,{mount(){}})},alert:()=>alerts++,fetch:()=>{requests++;throw Error('unexpected request')}});
 const ctx={...component.data(),...component.methods};ctx.quota.blocked=true;ctx.draft='保留内容';await ctx.submitDraft();assert.equal(alerts,1);assert.equal(requests,0);assert.equal(ctx.draft,'保留内容');
});
test('server rejects quota-exhausted sends with friendly 429 before spawning Codex',async()=>{
 const mod=require('../quota'),original=mod.createQuota;
 mod.createQuota=()=>({get:async()=>({blocked:true,windows:[]}),markExhausted(){}});
 let server;try{
 const {app}=require('../server');server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const base='http://127.0.0.1:'+server.address().port;
 const login=await fetch(base+'/login?token=laoluniubi',{redirect:'manual'});const cookie=login.headers.get('set-cookie').split(';')[0];
 const response=await fetch(base+'/api/send',{method:'POST',headers:{cookie,origin:base,'content-type':'application/json'},body:JSON.stringify({sid:'new',text:'不应发送到模型',files:[]})});
 const result=await response.json();assert.equal(response.status,429);assert.equal(result.code,'QUOTA_EXHAUSTED');assert.match(result.error,/额度已用完/);assert.equal(result.turnId,undefined);
 }finally{mod.createQuota=original;if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}}
});
