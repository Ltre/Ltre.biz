const progressLabels={
  commandExecution:'正在执行命令',
  fileChange:'正在编辑文件',
  webSearch:'正在检索资料',
  mcpToolCall:'正在调用工具',
  imageGeneration:'正在生成图片',
  agentMessage:'正在输出回复'
};
const characters=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const batchSize=10,batchWait=60;

async function runTurn(connection,params,update){
  let settle,fail,currentItem='',text='',buffer='',flushTimer,lastError=null;
  const completed=new Promise((resolve,reject)=>{settle=resolve;fail=reject});

  function flush(force=false){
    const units=Array.from(characters.segment(buffer),unit=>unit.segment);
    // Keep the final cluster until its boundary is known or the short wait expires.
    const ready=force?units.length:Math.max(0,units.length-1);
    let consumed=0;
    for(let index=0;index<ready;index+=batchSize){
      if(!force&&ready-index<batchSize)break;
      const batch=units.slice(index,Math.min(index+batchSize,ready)).join('');
      consumed+=batch.length;
      text+=batch;
      update('正在输出回复',text);
    }
    buffer=buffer.slice(consumed);
    if(force||!buffer){clearTimeout(flushTimer);flushTimer=null}
    if(buffer&&!flushTimer)flushTimer=setTimeout(()=>flush(true),batchWait);
  }

  function onNotification({method,params:notification}){
    if(notification?.threadId!==params.threadId)return;
    if(method==='turn/started')update('Codex 正在处理',text);
    if(method==='item/started'){
      const item=notification.item;
      if(item?.type==='agentMessage'){flush(true);currentItem=item.id;text=''}
      if(progressLabels[item?.type])update(progressLabels[item.type],text);
    }
    if(method==='item/agentMessage/delta'&&typeof notification.delta==='string'){
      if(currentItem!==notification.itemId){flush(true);currentItem=notification.itemId;text='';update('正在输出回复')}
      buffer+=notification.delta;
      flush();
    }
    if(method==='item/completed'&&notification.item?.id===currentItem){
      flush(true);
      currentItem='';text='';
      update('Codex 正在处理',text,true);
    }
    if(method==='error'){
      if(notification.willRetry)update('正在重连 Codex',text);
      else lastError=notification.error;
    }
    if(method==='turn/completed'){
      flush(true);
      settle({status:notification.turn.status,error:notification.turn.error||lastError});
    }
  }

  connection.events.on('notification',onNotification);
  connection.events.once('disconnect',fail);
  try{
    const [,result]=await Promise.all([connection.request('turn/start',params),completed]);
    return result;
  }finally{
    clearTimeout(flushTimer);
    connection.events.off('notification',onNotification);
    connection.events.off('disconnect',fail);
  }
}

module.exports={runTurn};
