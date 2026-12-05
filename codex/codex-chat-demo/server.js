const express=require('express'), multer=require('multer'), fs=require('fs'), path=require('path'), crypto=require('crypto'), os=require('os');
const {spawn}=require('child_process');
const {EventEmitter}=require('node:events');
const {createQuota,isQuotaError,exhaustedMessage}=require('./quota');
const {openCodex}=require('./codex-connection');
const {createModels}=require('./models');
const {runTurn}=require('./live-turn');
function loadToken(){
  const file=path.join(os.homedir(),'.codex-chat-demo-token');
  try{
    const value=fs.readFileSync(file,'utf8').trim();
    if(!/^[a-f0-9]{64}$/.test(value))throw Error('访问令牌文件无效');
    return value;
  }catch(err){
    if(err.code!=='ENOENT')throw err;
    const value=crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file,value,{flag:'wx',mode:0o600});
    return value;
  }
}
const app=express(), root=path.join(os.homedir(),'mydir/tmp'), token=loadToken();
fs.mkdirSync(root,{recursive:true,mode:0o700});
const sessionsDir=path.join(os.homedir(),'.codex/sessions');
const indexFile=path.join(os.homedir(),'.codex/session_index.jsonl');
const imagesDir=path.join(os.homedir(),'.codex/generated_images');
const renamesFile=path.join(__dirname,'.data/session-renames.json');
const resourcesFile=path.join(__dirname,'.data/resources.json');
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const imageName=/^[a-z0-9][a-z0-9._-]*\.(?:png|jpe?g|webp|gif)$/i;
const resourceId=/^[a-f0-9]{32}$/;
const uploadId=/^[a-f0-9]{24}--[^/\\\x00-\x1f\x7f]{1,150}$/;
const cli=process.env.CODEX_CHAT_CLI||path.join(os.homedir(),'.node/bin/codex');
function cliEnvironment(){return{...process.env,PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter)}}
const quota=createQuota({cli,cwd:__dirname,env:cliEnvironment,stateFile:path.join(__dirname,'.data/quota-block.json')});
const models=createModels({cli,env:cliEnvironment});
const turns=new Map(),sessionQueues=new Map(),activity=new EventEmitter();
function sessionRenames(){try{return JSON.parse(fs.readFileSync(renamesFile,'utf8'))}catch{return{}}}
function saveRenames(value){fs.mkdirSync(path.dirname(renamesFile),{recursive:true,mode:0o700});const temp=renamesFile+'.tmp';fs.writeFileSync(temp,JSON.stringify(value),{mode:0o600});fs.renameSync(temp,renamesFile)}
let resources={};try{resources=JSON.parse(fs.readFileSync(resourcesFile,'utf8'))}catch{}
function saveResources(){fs.mkdirSync(path.dirname(resourcesFile),{recursive:true,mode:0o700});const temp=resourcesFile+'.tmp';fs.writeFileSync(temp,JSON.stringify(resources),{mode:0o600});fs.renameSync(temp,resourcesFile)}
function registerResource(file,bases){
  try{
    const real=fs.realpathSync(file),stat=fs.statSync(real);
    if(!stat.isFile()||stat.uid!==process.getuid())return null;
    for(const base of bases){
      try{
        const root=fs.realpathSync(base);
        if(!real.startsWith(root+path.sep))continue;
        const id=crypto.createHmac('sha256',token).update(real).digest('hex').slice(0,32);
        if(!resources[id]||resources[id].file!==real||resources[id].base!==root){resources[id]={file:real,base:root};saveResources()}
        return{id,url:'/api/resources/'+id,name:path.basename(real)};
      }catch{}
    }
  }catch{}
  return null;
}
function resourceDetails(id){
  try{
    if(!resourceId.test(id)||!resources[id])return null;
    const entry=resources[id],resource=registerResource(entry.file,[entry.base]);
    if(!resource||resource.id!==id)return null;
    const stat=fs.statSync(entry.file),ext=path.extname(entry.file).toLowerCase();
    const kind=['.png','.jpg','.jpeg','.webp','.gif'].includes(ext)?'image':ext==='.pdf'?'pdf':['.txt','.md','.csv','.json','.log','.clog','.js','.css','.html','.svg','.xml'].includes(ext)?'text':'download';
    return{...resource,file:entry.file,size:stat.size,kind};
  }catch{return null}
}
function collect(dir,out){for(const e of fs.readdirSync(dir,{withFileTypes:true})){let p=path.join(dir,e.name);if(e.isDirectory())collect(p,out);else if(e.name.endsWith('.jsonl'))out.push(p)}return out}
function sessionTitles(){
  const titles=new Map();
  if(!fs.existsSync(indexFile))return titles;
  for(const line of fs.readFileSync(indexFile,'utf8').split('\n'))try{
    const row=JSON.parse(line);
    if(uuid.test(row.id)&&typeof row.thread_name==='string'&&row.thread_name.trim())titles.set(row.id,{title:row.thread_name.trim(),updatedAt:Date.parse(row.updated_at)||0});
  }catch{}
  return titles;
}
function sessions(){
  if(!fs.existsSync(sessionsDir))return[];
  const titles=sessionTitles(),renames=sessionRenames();
  return collect(sessionsDir,[]).flatMap(file=>{
    const match=path.basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
    if(!match)return[];
    const id=match[1],indexed=titles.get(id),updated=Math.max(fs.statSync(file).mtimeMs,indexed?.updatedAt||0);
    return[{id,title:renames[id]||indexed?.title||'未命名会话',updatedAt:new Date(updated).toISOString(),file}];
  }).sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt));
}
const workdirs=new Map();
function sessionEnvironment(file){
  if(fs.statSync(file).uid!==process.getuid())return{canSend:false,sendError:'该会话不属于网页服务用户 '+os.userInfo().username};
  if(!workdirs.has(file)){
    let cwd;
    try{cwd=JSON.parse(fs.readFileSync(file,'utf8').split('\n',1)[0]).payload.cwd}catch{}
    workdirs.set(file,cwd);
  }
  const cwd=workdirs.get(file);
  if(typeof cwd!=='string'||!path.isAbsolute(cwd))return{canSend:false,sendError:'该会话的原工作目录无效'};
  try{fs.accessSync(cwd,fs.constants.R_OK|fs.constants.X_OK)}
  catch{return{canSend:false,sendError:'网页服务用户 '+os.userInfo().username+' 无法访问原工作目录 '+cwd}}
  return{canSend:true,cwd};
}
function sendEnvironment(sid){
  if(sid==='new')return{cwd:__dirname};
  if(typeof sid!=='string'||!uuid.test(sid))return{status:400,error:'会话编号无效'};
  const saved=sessions().find(item=>item.id===sid);
  if(saved){
    const environment=sessionEnvironment(saved.file);
    return environment.canSend?environment:{status:403,error:environment.sendError};
  }
  const queue=sessionQueues.get(sid);
  if(queue?.isNew)return{cwd:queue.cwd};
  return{status:404,error:'会话不存在'};
}
function imageUrl(savedPath){
  if(typeof savedPath!=='string')return null;
  const parts=path.relative(imagesDir,path.resolve(savedPath)).split(path.sep);
  if(parts.length!==2||!uuid.test(parts[0])||!imageName.test(parts[1])||parts[1].includes('..')||!fs.existsSync(savedPath))return null;
  return registerResource(savedPath,[imagesDir])?.url||null;
}
function rewriteLocalLinks(text,sessionFile){
  if(!text.includes(']('))return text;
  const environment=sessionEnvironment(sessionFile),bases=[imagesDir,root,__dirname];
  if(environment.canSend)bases.push(environment.cwd);
  return text.replace(/(!?\[[^\]]*\]\()([^)]+)(\))/g,(match,start,target,end)=>{
    let local=target.trim().split(/\s+(?=["'])/)[0].replace(/^<|>$/g,'');
    try{
      if(/^https?:/.test(local)){const parsed=new URL(local);if(!['localhost','127.0.0.1','[::1]','x-rs-sg.miku.us'].includes(parsed.hostname))return match;local=parsed.pathname}
      if(/^\/api\/resources\/[a-f0-9]{32}$/.test(local))return start+local+end;
      if(local.startsWith('/api/images/')){
        const parts=local.split('/');
        if(parts.length!==5||!uuid.test(parts[3])||!imageName.test(parts[4]))return match;
        local=path.join(imagesDir,parts[3],parts[4]);
      }else if(local.startsWith('file:')||local.startsWith('sandbox:'))local=new URL(local).pathname;
      else if(!path.isAbsolute(local)){if(!environment.canSend)return match;local=path.resolve(environment.cwd,local)}
      local=decodeURIComponent(local.split('#')[0]);
    }catch{return match}
    let resource=registerResource(local,bases);
    if(!resource&&/:\d+(?::\d+)?$/.test(local))resource=registerResource(local.replace(/:\d+(?::\d+)?$/,''),bases);
    return resource?start+resource.url+end:match;
  });
}
app.disable('x-powered-by');app.use((q,s,n)=>{s.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'"});n()});
app.get('/login',(q,s)=>{if(![token,'laoluniubi','laoliuniubi'].includes(q.query.token))return s.sendStatus(403);s.setHeader('Set-Cookie',`demo_auth=${token}; HttpOnly; SameSite=Strict; Path=/`);s.redirect('/')});
app.use((q,s,n)=>{if(!(q.headers.cookie||'').split(';').some(c=>c.trim()===`demo_auth=${token}`))return s.sendStatus(401);if(!['GET','HEAD'].includes(q.method)&&q.get('origin')!==`${q.protocol}://${q.get('host')}`)return s.sendStatus(403);n()});
app.get('/vue.js',(q,s)=>s.sendFile(require.resolve('vue/dist/vue.global.prod.js')));app.get('/markdown.js',(q,s)=>s.sendFile(path.join(path.dirname(require.resolve('markdown-it/package.json')),'dist/browser/markdown-it.umd.min.js')));app.use(express.static(path.join(__dirname,'public')));
const imageMarker=/^<image(?:\s[^\r\n]*)?>$/;
function uploadedImages(paths){
  const attachments=new Map();
  for(const file of paths){
    if(typeof file!=='string'||path.dirname(file)!==root)continue;
    const name=path.basename(file);
    if(!uploadId.test(name)||!/\.(png|jpe?g)$/i.test(name))continue;
    const resource=registerResource(file,[root]);
    if(resource)attachments.set(resource.id,{resourceId:resource.id,name:name.slice(26)});
  }
  return [...attachments.values()];
}
function userMessageContent(parts){
  const text=[],paths=[];
  let hasImage=false;
  for(let i=0;i<parts.length;i++){
    const part=parts[i];
    if(part.type==='input_image'){
      hasImage=true;
      const envelope=parts[i-1]?.text;
      if(imageMarker.test(envelope))paths.push(envelope.match(/\bpath="(.+)"\s*>$/)?.[1]);
    }else if(['input_text','text'].includes(part.type)){
      if(parts[i+1]?.type==='input_image'&&imageMarker.test(part.text))continue;
      if(parts[i-1]?.type==='input_image'&&part.text==='</image>')continue;
      text.push(part.text||'');
    }
  }
  return{text:text.join('\n'),hasImage,attachments:uploadedImages(paths)};
}
function messages(file){
  const result=[];
  let lastUser;
  for(const line of fs.readFileSync(file,'utf8').split('\n'))try{
    const x=JSON.parse(line),p=x.payload;
    if(x.type==='event_msg'&&p.type==='item_completed'&&p.item?.type==='Extension'&&!p.item.failure){
      const url=imageUrl(p.item.savedPath);
      if(url)result.push({id:'image:'+String(p.item.generationId||p.item.id||result.length),role:'assistant',text:'',imageUrl:url,time:x.timestamp});
    }
    if(x.type==='event_msg'&&p.type==='item_completed'&&p.item?.type==='UserMessage'&&p.turn_id&&p.turn_id===lastUser?.turnId){
      const attachments=uploadedImages((p.item.content||[]).filter(part=>part.type==='local_image').map(part=>part.path));
      if(attachments.length)lastUser.message.attachments=attachments;
    }
    if(x.type!=='response_item'||p.type!=='message'||!['user','assistant'].includes(p.role))continue;
    const user=p.role==='user'?userMessageContent(p.content||[]):null;
    const text=user?.text??(p.content||[]).filter(c=>['input_text','output_text','text'].includes(c.type)).map(c=>c.text||'').join('\n');
    if((!text&&!user?.hasImage)||text.startsWith('<environment_context>'))continue;
    const displayText=rewriteLocalLinks(text,file);
    const message={id:p.id||String(result.length),role:p.role,text,...(displayText!==text?{displayText}:{}),time:x.timestamp,phase:p.phase};
    if(user?.attachments.length)message.attachments=user.attachments;
    result.push(message);
    if(user)lastUser={turnId:p.internal_chat_message_metadata_passthrough?.turn_id,message};
  }catch{}
  return result;
}
function archiveWebSession(sid){
  if(!uuid.test(sid))return;
  const selected=sessions().find(item=>item.id===sid);
  if(!selected)return;
  const date=new Date().toISOString().slice(0,10).replace(/-/g,''),target=path.join(__dirname,'prompt/prompt-log','prompt-'+date+'.clog');
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const known=new Set();
  if(fs.existsSync(target))for(const line of fs.readFileSync(target,'utf8').split('\n'))try{const row=JSON.parse(line);if(row.kind==='web_session_message'&&row.session_id===sid)known.add(row.id+':'+row.timestamp)}catch{}
  const rows=messages(selected.file).filter(message=>message.imageUrl||message.attachments?.length||message.text&&!message.text.startsWith('# AGENTS.md instructions')).map(message=>({kind:'web_session_message',session_id:sid,id:message.id,timestamp:message.time,role:message.role,text:message.text,imageUrl:message.imageUrl||null,...(message.attachments?{attachments:message.attachments}:{})})).filter(row=>!known.has(row.id+':'+row.timestamp));
  if(rows.length)fs.appendFileSync(target,rows.map(row=>JSON.stringify(row)+'\n').join(''),{mode:0o600});
}
app.get('/api/quota',async(q,s)=>s.json(await quota.get()));
app.get('/api/models',async(q,s)=>{
  const environment=sendEnvironment(q.query.sid??'new');
  if(environment.error)return s.status(environment.status).json({error:environment.error});
  try{s.json({models:await models.get(environment.cwd,q.query.refresh==='1')})}
  catch{s.status(503).json({code:'MODEL_LIST_UNAVAILABLE',error:'暂时无法读取 Codex 模型列表，请刷新后重试。'})}
});
app.get('/api/sessions',(q,s)=>{
  const list=sessions().map(({file,...item})=>({...item,...sessionEnvironment(file)}));
  for(const queue of sessionQueues.values()){
    if(queue.isNew&&!list.some(item=>item.id===queue.sid)){
      list.unshift({id:queue.sid,title:'新会话',updatedAt:queue.createdAt,canSend:true,cwd:queue.cwd});
    }
  }
  s.json(list);
});
app.get('/api/resources/:id/info',(q,s)=>{const resource=resourceDetails(q.params.id);if(!resource)return s.sendStatus(404);s.json({id:resource.id,name:resource.name,size:resource.size,kind:resource.kind,url:resource.url})});
app.get('/api/resources/:id',(q,s)=>{
  const resource=resourceDetails(q.params.id);
  if(!resource)return s.sendStatus(404);
  if(resource.kind==='pdf')s.set('Content-Security-Policy',"default-src 'self'; frame-ancestors 'self'");
  if(resource.kind==='text')s.type('text/plain; charset=utf-8');
  if(['text','download'].includes(resource.kind))s.set('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(resource.name)}`);
  s.sendFile(resource.file,{dotfiles:'allow'});
});
app.patch('/api/sessions/:sid',express.json({limit:'4kb'}),(q,s)=>{
  const {sid}=q.params,title=q.body?.title;
  if(!uuid.test(sid)||typeof title!=='string'||!title.trim()||title.trim().length>120||/[\x00-\x1f\x7f]/.test(title))return s.status(400).json({error:'会话标题无效'});
  const selected=sessions().find(item=>item.id===sid);
  if(!selected)return s.status(404).json({error:'会话不存在'});
  if(fs.statSync(selected.file).uid!==process.getuid())return s.status(403).json({error:'不能修改其他用户的会话'});
  try{
    const clean=title.trim(),renames=sessionRenames();
    fs.appendFileSync(indexFile,JSON.stringify({id:sid,thread_name:clean,updated_at:new Date().toISOString()})+'\n');
    renames[sid]=clean;saveRenames(renames);
    s.json({id:sid,title:clean});
  }catch(err){s.status(500).json({error:'重命名失败：'+err.message})}
});
app.delete('/api/sessions/:sid',(q,s)=>{
  const {sid}=q.params;
  if(!uuid.test(sid))return s.status(400).json({error:'会话编号无效'});
  if(sessionQueues.has(sid))return s.status(409).json({error:'会话正在处理消息，暂不能删除'});
  const selected=sessions().find(item=>item.id===sid);
  if(!selected)return s.status(404).json({error:'会话不存在'});
  if(fs.statSync(selected.file).uid!==process.getuid())return s.status(403).json({error:'不能删除其他用户的会话'});
  const child=spawn(cli,['delete','--force',sid],{cwd:__dirname,stdio:['ignore','pipe','pipe'],env:cliEnvironment()});
  let output='',done=false;
  function finish(error){if(done)return;done=true;if(error)return s.status(500).json({error});try{if(fs.existsSync(selected.file))fs.unlinkSync(selected.file);workdirs.delete(selected.file);const renames=sessionRenames();delete renames[sid];saveRenames(renames);s.json({ok:true})}catch(err){s.status(500).json({error:'删除失败：'+err.message})}}
  child.stdout.on('data',chunk=>output=(output+String(chunk)).slice(-4000));
  child.stderr.on('data',chunk=>output=(output+String(chunk)).slice(-4000));
  child.on('error',err=>finish('Codex 删除命令启动失败：'+err.message));
  child.on('close',code=>finish(code===0?null:'Codex 删除失败：'+(output.trim().slice(-500)||'退出码 '+code)));
});
app.get('/api/images/:sid/:name',(q,s)=>{
  const {sid,name}=q.params;
  if(!uuid.test(sid)||!imageName.test(name)||name.includes('..'))return s.sendStatus(404);
  try{
    const real=fs.realpathSync(path.join(imagesDir,sid,name)),base=fs.realpathSync(imagesDir);
    if(!real.startsWith(base+path.sep))return s.sendStatus(404);
    s.sendFile(real,{dotfiles:'allow'});
  }catch{s.sendStatus(404)}
});
app.get('/api/events',(q,s)=>{
  const requested=q.query.sid;
  if(requested!==undefined&&(typeof requested!=='string'||!uuid.test(requested)))return s.sendStatus(400);
  const list=sessions(),selected=requested?list.find(item=>item.id===requested):list[0];
  if(!selected&&!sessionQueues.has(requested))return s.sendStatus(404);
  const sid=selected?.id||requested;
  let file=selected?.file,last='';
  function tick(){
    try{
      file||=sessions().find(item=>item.id===sid)?.file;
      const value=JSON.stringify(file?messages(file):[]);
      if(value!==last){s.write(`data: ${value}\n\n`);last=value}
    }catch{}
  }
  function publish(){
    const queue=sessionQueues.get(sid);
    s.write('event: live\ndata: '+JSON.stringify({
      queued:queue?.jobs.length||0,
      active:queue?.live||null
    })+'\n\n');
  }
  function onActivity({historyChanged,delta}={}){
    if(historyChanged)tick();
    if(delta)s.write('event: reply-delta\ndata: '+JSON.stringify(delta)+'\n\n');
    else publish();
  }
  s.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive','X-Accel-Buffering':'no'});
  tick();publish();
  const timer=setInterval(tick,1000),heartbeat=setInterval(()=>s.write(': heartbeat\n\n'),15000);
  activity.on(sid,onActivity);
  s.on('close',()=>{
    clearInterval(timer);clearInterval(heartbeat);
    activity.off(sid,onActivity);
  });
});
function classifySendFailure(details,turnId){
  if(details.some(isQuotaError))return{code:'QUOTA_EXHAUSTED',error:exhaustedMessage};
  const diagnostic=details.map(value=>typeof value==='string'?value:JSON.stringify(value)).join('\n');
  const knownFailures=[
    [/no rollout found|no saved session|(?:thread|session) not found|failed to (?:read|load) (?:the )?(?:rollout|session)/i,'SESSION_RESUME_FAILED','Codex 找不到或无法读取这段会话，可以在新会话中继续。'],
    [/not inside a trusted directory|--skip-git-repo-check was not specified/i,'WORKDIR_REJECTED','Codex 无法在此工作目录启动，请检查目录设置。'],
    [/context_window_exceeded|context_length_exceeded|context window (?:is )?(?:full|exceeded)/i,'CONTEXT_LIMIT','这段会话的上下文已满，请缩短输入或新建会话。'],
    [/modelProviderMismatch|model provider mismatch/i,'SESSION_PROVIDER_MISMATCH','这段会话的模型提供方与当前配置不同，请切回原提供方后续发。'],
    [/model_not_found|model .* (?:not available|is not supported)/i,'MODEL_UNAVAILABLE','所选模型当前不可用，请刷新模型列表后重试。'],
    [/not logged in|login required|authentication required|401 unauthorized/i,'CODEX_LOGIN_REQUIRED','Codex 登录已失效，请在服务器上重新登录后重试。']
  ];
  for(const [pattern,code,message] of knownFailures){
    if(pattern.test(diagnostic))return{code,error:message+'你的输入已保留。'};
  }
  return{code:'CODEX_REQUEST_FAILED',error:`Codex 暂时无法完成请求，请稍后重试。你的输入已保留。编号 ${turnId.slice(0,8)}`};
}
function makeQueue(sid,cwd,isNew,connection=null){
  const queue={sid,cwd,isNew,connection,jobs:[],live:null,draining:false,createdAt:new Date().toISOString()};
  sessionQueues.set(sid,queue);
  return queue;
}
async function drain(queue){
  if(queue.draining)return;
  queue.draining=true;
  const {sid,cwd}=queue;
  try{
    while(queue.jobs.length){
      const job=queue.jobs.shift(),turn=turns.get(job.id);
      turn.status='running';
      function update(label,text='',historyChanged=false){
        const previous=queue.live;
        queue.live={turnId:job.id,label,text};
        if(previous?.turnId===job.id&&text!==previous.text&&text.startsWith(previous.text)){
          activity.emit(sid,{delta:{turnId:job.id,label,text:text.slice(previous.text.length)}});
        }else activity.emit(sid,{historyChanged});
      }
      update('正在连接 Codex');
      let failure,started=false;
      try{
        const balance=await quota.get();
        if(balance.blocked)failure={code:'QUOTA_EXHAUSTED',error:exhaustedMessage};
        else{
          if(!queue.connection||queue.connection.closed){
            queue.connection=openCodex({cli,cwd,env:cliEnvironment});
            await queue.connection.ready;
            await queue.connection.request('thread/resume',{threadId:sid,cwd,excludeTurns:true});
          }
          const options={threadId:sid,input:job.input};
          if(job.model)options.model=job.model;
          if(job.effort)options.effort=job.effort;
          started=true;
          update('Codex 正在处理');
          const result=await runTurn(queue.connection,options,update);
          if(result.status==='interrupted')failure={code:'TURN_INTERRUPTED',error:'本次处理已中断。可以恢复输入后重试。'};
          else if(result.status!=='completed')failure=classifySendFailure([result.error].filter(Boolean),job.id);
        }
      }catch(err){
        failure=classifySendFailure([err.message,err.details].filter(Boolean),job.id);
        queue.connection?.close();
        queue.connection=null;
      }
      if(failure){
        Object.assign(turn,failure,{status:'failed'});
        console.warn('Codex send failed',{turnId:job.id,sid,code:failure.code});
        if(failure.code==='QUOTA_EXHAUSTED'){
          try{quota.markExhausted()}catch(err){console.warn('Could not persist quota status',{code:err.code})}
        }
      }else turn.status='complete';
      if(started){
        try{archiveWebSession(sid)}catch{turn.archiveError='发送已完成，会话日志暂时无法归档。'}
      }
      queue.live=null;
      activity.emit(sid,{historyChanged:started});
      setTimeout(()=>turns.delete(job.id),3600000).unref();
    }
  }finally{
    queue.connection?.close();
    sessionQueues.delete(sid);
    activity.emit(sid);
  }
}
app.post('/api/send',express.json({limit:'32kb'}),async(q,s)=>{
  const {sid,text,files=[],model,reasoningEffort}=q.body||{};
  if(typeof text!=='string'||text.length>10000||!Array.isArray(files)||files.length>10||
    files.some(id=>typeof id!=='string'||!uploadId.test(id)))return s.status(400).json({error:'消息或附件无效'});
  if(model!==undefined&&(typeof model!=='string'||!model||model.length>256)||
    reasoningEffort!==undefined&&(typeof reasoningEffort!=='string'||!reasoningEffort||!model)){
    return s.status(400).json({error:'请选择有效的模型和推理强度。'});
  }
  const environment=sendEnvironment(sid);
  if(environment.error)return s.status(environment.status).json({error:environment.error});
  if(!text.trim()&&!files.length)return s.status(400).json({error:'请输入消息或添加附件'});
  const imageFiles=[],fileLines=[];
  for(const id of new Set(files)){
    const file=path.join(root,id);
    if(!fs.existsSync(file)||!fs.statSync(file).isFile())return s.status(400).json({error:'附件不存在'});
    if(/\.(?:png|jpe?g)$/i.test(id))imageFiles.push(file);
    else fileLines.push('请读取并处理这个文件：'+file);
  }

  const balance=await quota.get();
  if(balance.blocked)return s.status(429).json({code:'QUOTA_EXHAUSTED',error:exhaustedMessage,quota:balance});
  const {cwd}=environment;
  if(model){
    let available;
    try{available=await models.get(cwd)}catch{
      return s.status(503).json({code:'MODEL_LIST_UNAVAILABLE',error:'无法验证所选模型，请刷新模型列表后重试。你的输入已保留。'});
    }
    const selected=available.find(option=>option.model===model);
    if(!selected)return s.status(400).json({code:'INVALID_MODEL',error:'所选模型已不可用，请刷新模型列表后重新选择。'});
    if(reasoningEffort&&!selected.efforts.includes(reasoningEffort)){
      return s.status(400).json({code:'INVALID_REASONING_EFFORT',error:'所选模型不支持这个推理强度，请重新选择。'});
    }
  }

  const turnId=crypto.randomUUID();
  let queue=sessionQueues.get(sid);
  if(sid==='new'){
    const connection=openCodex({cli,cwd,env:cliEnvironment});
    try{
      await connection.ready;
      const result=await connection.request('thread/start',{cwd});
      if(!uuid.test(result?.thread?.id))throw Error('Codex did not return the new session ID');
      queue=makeQueue(result.thread.id,cwd,true,connection);
    }catch(err){
      connection.close();
      const failure=classifySendFailure([err.message,err.details].filter(Boolean),turnId);
      console.warn('Codex session start failed',{turnId,code:failure.code});
      return s.status(502).json(failure);
    }
  }else queue||=makeQueue(sid,cwd,false);

  if(queue.jobs.length>=10)return s.status(409).json({error:'这段会话的等待队列已满，请等一条处理完成。你的输入已保留。'});
  const queued=queue.draining;
  const prompt=[text.trim(),...fileLines].filter(Boolean).join('\n\n')||'请查看附加的图片。';
  const input=[{type:'text',text:prompt,text_elements:[]},...imageFiles.map(path=>({type:'localImage',path}))];
  turns.set(turnId,{status:'queued',error:null,sid:queue.sid});
  queue.jobs.push({id:turnId,input,model,effort:reasoningEffort});
  activity.emit(queue.sid);
  s.status(202).json({turnId,sid:queue.sid,queued});
  void drain(queue);
});
app.get('/api/send/:turnId',(q,s)=>{
  const turn=turns.get(q.params.turnId);
  if(!turn)return s.sendStatus(404);
  s.json(turn);
});
app.get('/api/files',(q,s)=>s.json(fs.readdirSync(root,{withFileTypes:true}).filter(e=>e.isFile()&&/^[a-f0-9]{24}--/.test(e.name)).map(e=>{let p=path.join(root,e.name),st=fs.statSync(p),resource=registerResource(p,[root]);return{id:e.name,name:e.name.slice(26),path:p,size:st.size,created:st.birthtime,resourceId:resource?.id,resourceUrl:resource?.url}}).sort((a,b)=>new Date(b.created)-new Date(a.created))));
const maxUploadBytes=10*1024*1024;
const uploadSizeMessage='单个附件不能超过 10 MB。';
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:maxUploadBytes+1,files:1}}).single('file');

function validatedUploadName(file){
  let decoded=file.originalname;
  if(/^[\x00-\xff]*$/.test(decoded)){
    try{decoded=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(decoded,'latin1'))}catch{}
  }
  const name=path.basename(decoded.replace(/\\/g,'/')).normalize('NFC').replace(/[\x00-\x1f\x7f]/g,'');
  const originalExt=path.extname(name);
  const bytes=file.buffer;
  const png=bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const jpg=bytes.length>3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  const ext=originalExt||(png?'.png':jpg?'.jpg':'');
  switch(ext.toLowerCase()){
    case '.png':if(!png)return null;break;
    case '.jpeg':
    case '.jpg':if(!jpg)return null;break;
    case '.pdf':if(bytes.subarray(0,5).toString()!=='%PDF-')return null;break;
    case '.txt':
    case '.md':
    case '.csv':
    case '.json':
      if(bytes.includes(0))return null;
      try{new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{return null}
      break;
    default:return null;
  }

  // Leave room for the generated ID and keep the extension for Codex attachments.
  const stem=name.slice(0,name.length-originalExt.length).trim()||'附件';
  let safeStem='',size=Buffer.byteLength(ext);
  for(const character of stem){
    size+=Buffer.byteLength(character);
    if(size>229||safeStem.length+character.length+ext.length>150)break;
    safeStem+=character;
  }
  return safeStem+ext;
}

app.post('/api/files',(q,s)=>upload(q,s,err=>{
  if(err?.code==='LIMIT_FILE_SIZE'||q.file?.size>maxUploadBytes)return s.status(413).json({error:uploadSizeMessage});
  if(err||!q.file)return s.status(400).json({error:'请选择一个有效文件。'});
  const name=validatedUploadName(q.file);
  if(!name)return s.status(400).json({error:'仅接受有效的 TXT、MD、CSV、JSON、PNG、JPG 或 PDF。'});
  const uploadKey=q.get('X-Upload-Id');
  if(uploadKey&&!/^[a-f0-9]{24}$/.test(uploadKey))return s.status(400).json({error:'附件编号无效，请重新选择文件。'});
  const id=(uploadKey||crypto.randomBytes(12).toString('hex'))+'--'+name,file=path.join(root,id);
  const temporary=path.join(root,'.upload-'+crypto.randomUUID());
  try{
    fs.writeFileSync(temporary,q.file.buffer,{flag:'wx',mode:0o600});
    fs.linkSync(temporary,file);
  }catch(error){
    if(error.code!=='EEXIST'||!uploadKey){
      console.warn('Could not save uploaded file',{code:error.code});
      return s.status(500).json({error:'服务器无法保存附件，请稍后重试。'});
    }
    // The server may have saved the attachment before the browser lost the response.
    try{
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.uid!==process.getuid()||stat.size!==q.file.size||!fs.readFileSync(file).equals(q.file.buffer)){
        return s.status(409).json({error:'附件编号冲突，请移除后重新选择文件。'});
      }
    }catch{return s.status(500).json({error:'服务器暂时无法读取附件，请重试。'})}
  }finally{
    try{fs.unlinkSync(temporary)}catch(error){if(error.code!=='ENOENT')console.warn('Could not clean temporary upload',{code:error.code})}
  }
  const resource=registerResource(file,[root]);
  s.json({id,name,path:file,resourceId:resource?.id,resourceUrl:resource?.url});
}));
if(require.main===module)app.listen(5555,'0.0.0.0',()=>console.log(`http://127.0.0.1:5555/login?token=${token}\nhttp://<server-ip>:5555/login?token=${token}`));
module.exports={archiveWebSession,app};
