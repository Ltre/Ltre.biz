const {spawn}=require('node:child_process');
const {EventEmitter}=require('node:events');
const {createInterface}=require('node:readline');

function openCodex({cli,cwd,env}){
  const child=spawn(cli,['app-server','--stdio'],{cwd,env:env(),stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:child.stdout});
  const events=new EventEmitter(),pending=new Map();
  let nextId=1,disconnectError;

  function close(error=Error('Codex connection closed')){
    if(disconnectError)return;
    disconnectError=error;
    for(const {reject,timer} of pending.values()){clearTimeout(timer);reject(error)}
    pending.clear();
    events.emit('disconnect',error);
    lines.close();
    child.stdin.end();
    if(child.exitCode===null&&child.signalCode===null){
      child.kill('SIGTERM');
      setTimeout(()=>{
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      },1000).unref();
    }
  }

  function write(message){child.stdin.write(JSON.stringify(message)+'\n')}
  function request(method,params){
    if(disconnectError)return Promise.reject(disconnectError);
    const id=nextId++;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>close(Error('Codex RPC timed out: '+method)),15000);
      pending.set(id,{resolve,reject,timer});
      write({id,method,...(params?{params}:{})});
    });
  }

  child.stdin.on('error',close);
  child.on('error',close);
  child.on('close',()=>close());
  lines.on('line',line=>{
    let message;
    try{message=JSON.parse(line)}catch{return}
    if(!message)return;
    if(message.method){
      if(message.id!==undefined){
        // A web send cannot grant tool or file permissions on the user's behalf.
        write({id:message.id,error:{code:-32601,message:'Interactive requests are unavailable for web sends'}});
      }else events.emit('notification',message);
      return;
    }
    const reply=pending.get(message.id);
    if(!reply)return;
    pending.delete(message.id);
    clearTimeout(reply.timer);
    if(message.error){
      const error=Error(message.error.message||'Codex RPC failed');
      error.details=message.error;
      reply.reject(error);
    }else reply.resolve(message.result);
  });
  const ready=request('initialize',{clientInfo:{name:'codex_chat_demo',version:'1.0'},capabilities:{}})
    .then(()=>write({method:'initialized'}));
  return{ready,request,events,close,get closed(){return !!disconnectError}};
}

module.exports={openCodex};
