const {openCodex}=require('./codex-connection');
const fs=require('fs'),path=require('path');
const exhaustedMessage='Codex 额度已用完，请等待额度重置后刷新。你的输入已保留。';
function isQuotaError(value){
  const text=typeof value==='string'?value:JSON.stringify(value||{});
  return /usage_?limit_?reached|quota_exceeded|insufficient_quota|credit_balance_depleted|you(?:'|’)?ve hit your usage limit|usage limit (?:has been )?(?:reached|exceeded)|quota (?:has been )?(?:exceeded|exhausted)|额度(?:已)?用完/i.test(text);
}
function normalize(result){
  const limit=result.rateLimitsByLimitId?.codex||result.rateLimits;
  const windows=[];
  for(const key of ['primary','secondary']){
    const w=limit?.[key];
    if(!w||!Number.isFinite(w.usedPercent)||!Number.isFinite(w.windowDurationMins))continue;
    const minutes=w.windowDurationMins;
    windows.push({key,label:minutes===300?'5 小时':minutes===10080?'一周':minutes%1440===0?`${minutes/1440} 天`:minutes%60===0?`${minutes/60} 小时`:`${minutes} 分钟`,remaining:Math.max(0,Math.min(100,100-w.usedPercent)),resetsAt:Number.isFinite(w.resetsAt)?w.resetsAt:null});
  }
  const known=windows.length>0||typeof result.ordinaryUsageAllowed==='boolean';
  const blocked=result.ordinaryUsageAllowed===false||(result.ordinaryUsageAllowed!==true&&(!!limit?.rateLimitReachedType||limit?.spendControlReached===true||windows.some(w=>w.remaining===0)));
  return{available:known,stale:false,windows,blocked,updatedAt:new Date().toISOString(),message:blocked?exhaustedMessage:known?'':'暂时无法获取额度信息'};
}
function createQuota({cli,cwd,env,stateFile}){
  let state={available:false,stale:true,windows:[],blocked:false,message:'正在读取额度'},checked=0,pending;
  try{state.blocked=JSON.parse(fs.readFileSync(stateFile,'utf8')).blocked===true}catch{}
  function persist(){fs.mkdirSync(path.dirname(stateFile),{recursive:true});fs.writeFileSync(stateFile,JSON.stringify({blocked:state.blocked}),{mode:0o600})}
  function markExhausted(){state={...state,blocked:true,stale:true,message:exhaustedMessage};checked=Date.now();persist();return state}
  async function read(){
    const connection=openCodex({cli,cwd,env});
    try{
      await connection.ready;
      return await connection.request('account/rateLimits/read');
    }finally{connection.close()}
  }
  async function get(){
    if(Date.now()-checked<30000)return state;
    if(pending)return pending;
    pending=(async()=>{try{const next=normalize(await read());if(!next.available)next.blocked=state.blocked;state=next;persist()}catch{state={...state,stale:true,message:state.blocked?exhaustedMessage:'额度暂时无法刷新，请稍后重试'}}finally{checked=Date.now();pending=null}return state})();
    return pending;
  }
  return{get,markExhausted};
}
module.exports={createQuota,normalize,isQuotaError,exhaustedMessage};
