const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {webcrypto}=require('node:crypto');
const {test}=require('node:test');
const vm=require('node:vm');

test('pasting a PNG uploads it and displays a preview even with no extension or MIME type',async t=>{
  const project=path.resolve(__dirname,'..');
  const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'codex-chat-upload-'));
  const home=path.join(fixture,'home');
  fs.mkdirSync(home);
  for(const name of ['server.js','quota.js','codex-connection.js','models.js','live-turn.js']){
    fs.copyFileSync(path.join(project,name),path.join(fixture,name));
  }
  fs.symlinkSync(path.join(project,'node_modules'),path.join(fixture,'node_modules'),'dir');
  t.mock.method(os,'homedir',()=>home);
  const {app}=require(path.join(fixture,'server.js'));
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(fixture,{recursive:true,force:true});
  });
  await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const headers={cookie:'demo_auth='+fs.readFileSync(path.join(home,'.codex-chat-demo-token'),'utf8'),origin:base};
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9duuoAAAAASUVORK5CYII=','base64');

  let component,loseResponse=false,uploads=0,lostAttachment,expireUpload,settleLost;
  const responseLost=new Promise(resolve=>{settleLost=resolve});
  class UploadRequest{
    upload={};
    headers={...headers};
    open(method,url){this.url=url;this.method=method}
    setRequestHeader(name,value){this.headers[name]=value}
    abort(){this.onabort()}
    send(body){
      uploads++;
      this.upload.onload();
      void fetch(base+this.url,{method:this.method,headers:this.headers,body}).then(async response=>{
        this.status=response.status;
        this.response=await response.json();
        if(loseResponse){lostAttachment=this.response;settleLost()}
        else this.onload();
      }).catch(()=>this.onerror());
    }
  }
  vm.runInNewContext(fs.readFileSync(path.join(project,'public/app.js'),'utf8'),{
    window:{markdownit:()=>({render:value=>value})},
    Vue:{createApp:value=>(component=value,{mount(){}})},
    File,FormData,URL,crypto:webcrypto,XMLHttpRequest:UploadRequest,clearTimeout,
    setTimeout:(callback,ms)=>loseResponse?(expireUpload=callback,undefined):setTimeout(callback,ms),
    fetch:url=>fetch(base+url,{headers})
  });
  const notices=[];
  const ctx={...component.data(),...component.methods,activeSession:{canSend:true},notify:value=>notices.push(value)};
  const file=new File([png],'屏幕截图'.repeat(22)+'🐷',{type:''});
  let prevented=false;
  await ctx.handlePaste({clipboardData:{items:[],files:[file]},preventDefault(){prevented=true}});
  assert.equal(prevented,true);
  assert.equal(ctx.uploading,false);
  assert.equal(ctx.draftFiles.length,1);
  const saved=ctx.draftFiles[0];
  assert.match(saved.name,/^屏幕截图/);
  assert.match(saved.name,/\.png$/);
  assert.ok(Buffer.byteLength(saved.id)<=255);
  assert.match(saved.previewUrl,/^blob:/);
  assert.deepEqual(Buffer.from(await (await fetch(saved.previewUrl)).arrayBuffer()),png);
  const resource=await fetch(base+'/api/resources/'+saved.resourceId,{headers});
  assert.equal(resource.status,200);
  assert.equal(resource.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await resource.arrayBuffer()),png);
  URL.revokeObjectURL(saved.previewUrl);

  const sid='12345678-1234-4123-8123-123456789abc';
  const recordedImage=path.join(home,'mydir','tmp',saved.id);
  const sessions=path.join(home,'.codex','sessions');
  fs.mkdirSync(sessions,{recursive:true});
  const text='请查看这张图片。';
  const record=(type,payload)=>JSON.stringify({type,payload,timestamp:'2026-12-05T01:00:00Z'});
  fs.writeFileSync(path.join(sessions,'rollout-'+sid+'.jsonl'),[
    record('session_meta',{id:sid,cwd:home}),
    record('response_item',{type:'message',id:'user-image',role:'user',content:[
      {type:'input_text',text},
      {type:'input_text',text:`<image name=[Image #1] path="${recordedImage}">`},
      {type:'input_image',image_url:'data:image/png;base64,'+png.toString('base64')},
      {type:'input_text',text:'</image>'}
    ],internal_chat_message_metadata_passthrough:{turn_id:'test-turn'}}),
    record('event_msg',{type:'item_completed',turn_id:'test-turn',item:{
      type:'UserMessage',content:[{type:'text',text},{type:'local_image',path:recordedImage}]
    }})
  ].join('\n')+'\n');
  const events=await fetch(base+'/api/events?sid='+sid,{headers,signal:AbortSignal.timeout(3000)});
  assert.equal(events.status,200);
  const reader=events.body.getReader(),decoder=new TextDecoder();
  let packet='';
  while(!packet.includes('\n\n')){
    const chunk=await reader.read();
    assert.equal(chunk.done,false);
    packet+=decoder.decode(chunk.value,{stream:true});
  }
  await reader.cancel();
  const message=JSON.parse(packet.split('\n\n',1)[0].slice(6))[0];
  assert.equal(message.text,text);
  assert.deepEqual(message.attachments,[{resourceId:saved.resourceId,name:saved.name}]);
  assert.doesNotMatch(JSON.stringify(message),/<image|\/mydir\/tmp|data:image/);

  const directForm=new FormData();
  directForm.append('file',new Blob([png],{type:'image/png'}),'clipboard');
  const direct=await fetch(base+'/api/files',{method:'POST',headers,body:directForm});
  assert.equal(direct.status,200);
  assert.equal((await direct.json()).name,'clipboard.png');

  const oversized=new File([new Uint8Array(10*1024*1024+1)],'大图.png',{type:'image/png'});
  await ctx.handlePaste({clipboardData:{items:[{kind:'file',getAsFile:()=>oversized}]},preventDefault(){}});
  assert.match(notices.at(-1),/10 MB/);
  assert.equal(uploads,1);

  loseResponse=true;
  const pasted=new File([png],'截图.png',{type:'image/png'});
  pasted.arrayBuffer=()=>new Promise(()=>{});
  const stalled=ctx.handlePaste({clipboardData:{items:[{kind:'file',getAsFile:()=>pasted}]},preventDefault(){}});
  await responseLost;
  assert.equal(ctx.uploading,true);
  const pending=ctx.draftFiles[1];
  assert.match(pending.previewUrl,/^blob:/);
  assert.equal(pending.progress,'等待服务器确认…');
  expireUpload();
  await stalled;
  assert.equal(ctx.uploading,false);
  assert.match(pending.error,/服务器长时间未确认/);
  assert.equal(pending.pendingFile,pasted);

  loseResponse=false;
  await ctx.uploadAttachments([pending]);
  assert.equal(pending.id,lostAttachment.id);
  assert.equal(pending.error,'');
  assert.equal(pending.pendingFile,null);
  assert.equal(ctx.uploading,false);
  assert.equal(fs.readdirSync(path.join(home,'mydir','tmp')).length,3);
  URL.revokeObjectURL(pending.previewUrl);
});
