const {openCodex}=require('./codex-connection');

function createModels(connectionOptions){
  const catalogs=new Map();

  async function load(cwd){
    const cli=openCodex({...connectionOptions,cwd});
    try{
      await cli.ready;
      const models=new Map(),cursors=new Set();
      let cursor=null;
      do{
        const page=await cli.request('model/list',{includeHidden:false,limit:50,...(cursor?{cursor}:{})});
        if(!Array.isArray(page?.data))throw Error('Invalid Codex model list');
        for(const item of page.data){
          if(item?.hidden||typeof item?.model!=='string'||!item.model)continue;
          const supported=Array.isArray(item.supportedReasoningEfforts)?item.supportedReasoningEfforts:[];
          const efforts=[...new Set(supported.map(entry=>entry?.reasoningEffort).filter(value=>typeof value==='string'&&value))];
          models.set(item.model,{
            model:item.model,
            displayName:item.displayName||item.model,
            efforts,
            defaultEffort:efforts.includes(item.defaultReasoningEffort)?item.defaultReasoningEffort:null
          });
        }
        cursor=page.nextCursor;
        if(cursor){
          if(typeof cursor!=='string'||cursors.has(cursor))throw Error('Invalid Codex model cursor');
          cursors.add(cursor);
        }
      }while(cursor);
      return [...models.values()];
    }finally{cli.close()}
  }

  async function get(cwd,refresh=false){
    const found=catalogs.get(cwd);
    if(found?.pending)return found.pending;
    if(!refresh&&found?.expires>Date.now())return found.models;
    const pending=load(cwd).then(models=>{
      catalogs.set(cwd,{models,expires:Date.now()+30000});
      return models;
    },error=>{
      catalogs.delete(cwd);
      throw error;
    });
    catalogs.set(cwd,{pending});
    return pending;
  }

  return{get};
}

module.exports={createModels};
