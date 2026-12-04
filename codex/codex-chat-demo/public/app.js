const md=window.markdownit({html:false,linkify:true,breaks:true});
function nearBottom(){return window.innerHeight+window.scrollY>=document.body.scrollHeight-200}
const emptyLive=()=>({active:null,queued:0});
Vue.createApp({
  data:()=>({
    quota:{blocked:false,windows:[],available:false,message:'正在读取额度'},quotaRefreshing:false,
    tab:'chat',messages:[],files:[],connected:false,toast:'',sessions:[],curSid:'',isNew:false,es:null,refreshTimer:null,
    draft:'',draftFiles:[],uploading:false,sending:false,sendError:'',failedDrafts:[],live:emptyLive(),dragging:false,
    models:[],modelsScope:'',modelsLoading:false,modelsError:'',modelsRequest:0,modelChoice:'',effortChoice:'',
    preview:{open:false,url:'',name:'',kind:'',text:''}
  }),
  computed:{
    activeSession(){return this.isNew?{title:'新会话',canSend:true}:this.sessions.find(s=>s.id===this.curSid)},
    isLatest(){return !this.isNew&&this.curSid===this.sessions[0]?.id},
    modelScope(){return this.activeSession?.canSend?(this.isNew?'new':this.curSid):''},
    modelsReady(){return !!this.modelScope&&this.modelsScope===this.modelScope&&!this.modelsLoading},
    chosenModel(){return this.models.find(item=>item.model===this.modelChoice)},
    pendingDrafts(){return this.failedDrafts.filter(item=>item.sid===this.curSid)}
  },
  watch:{
    modelScope(){if(this.modelScope!==this.modelsScope)this.loadModels()},
    modelChoice(){this.reconcileEffort()}
  },
  mounted(){this.loadQuota();this.loadFiles();this.loadSessions().then(()=>{if(!this.isNew&&!this.curSid&&this.sessions.length)this.connect(this.sessions[0].id)});this.refreshTimer=setInterval(()=>{this.loadSessions();this.loadQuota()},30000)},
  beforeUnmount(){if(this.es)this.es.close();clearInterval(this.refreshTimer);for(const file of [...this.draftFiles,...this.failedDrafts.flatMap(item=>item.files)])if(file.previewUrl)URL.revokeObjectURL(file.previewUrl);document.body.style.overflow=''},
  methods:{
    render(t){return md.render(t)},
    async loadQuota(){if(this.quotaRefreshing)return;this.quotaRefreshing=true;try{const r=await fetch('/api/quota');if(!r.ok)throw Error();this.quota=await r.json()}catch{this.quota={...this.quota,stale:true,message:this.quota.blocked?'额度已用完，请等待重置后刷新':'额度暂时无法刷新'}}finally{this.quotaRefreshing=false}},
    quotaAlert(){alert('Codex 额度已用完，请等待额度重置后刷新。你的输入已保留。')},
    markQuotaBlocked(){this.quota={...this.quota,blocked:true,message:'Codex 额度已用完，请等待额度重置后刷新。'}},
    async loadModels(refresh=false){
      const sid=this.modelScope,request=++this.modelsRequest;
      this.modelsError='';
      this.modelsLoading=!!sid;
      if(!sid){this.modelsScope='';return}
      try{
        const response=await fetch('/api/models?sid='+encodeURIComponent(sid)+(refresh?'&refresh=1':''));
        const body=await response.json();
        if(!response.ok||!Array.isArray(body.models))throw Error('读取模型列表失败');
        if(request!==this.modelsRequest||sid!==this.modelScope)return;
        this.models=body.models;
        this.modelsScope=sid;
        if(this.modelChoice&&!this.chosenModel){
          this.modelChoice='';
          this.modelsError='之前选的模型已不可用，请重新选择。';
        }
        this.reconcileEffort();
      }catch{
        if(request!==this.modelsRequest||sid!==this.modelScope)return;
        this.modelsScope='';
        this.modelsError='无法加载模型列表，可刷新列表，或使用会话设置。';
      }finally{if(request===this.modelsRequest)this.modelsLoading=false}
    },
    reconcileEffort(){if(!this.chosenModel?.efforts.includes(this.effortChoice))this.effortChoice=''},
    handleMarkdownClick(e){const target=e.target.closest('a')||e.target.closest('img');if(!target)return;const url=target.getAttribute(target.tagName==='A'?'href':'src');if(url&&/^\/api\/resources\/[a-f0-9]{32}$/.test(new URL(url,location.href).pathname)){e.preventDefault();this.openResource(url)}},
    async openResource(url){
      const parsed=new URL(url,location.href);
      if(parsed.origin!==location.origin||!/^\/api\/resources\/[a-f0-9]{32}$/.test(parsed.pathname))return;
      const resourceUrl=parsed.pathname;
      this.preview={open:true,url:resourceUrl,name:'加载中…',kind:'loading',text:''};
      document.body.style.overflow='hidden';
      this.$nextTick(()=>this.$refs.previewDialog?.focus());
      try{
        const infoResponse=await fetch(resourceUrl+'/info');
        if(!infoResponse.ok)throw Error('资源无法访问');
        const info=await infoResponse.json();
        if(!this.preview.open||this.preview.url!==resourceUrl)return;
        this.preview={open:true,url:resourceUrl,name:info.name,kind:info.kind,text:''};
        if(info.kind==='text'){
          const content=await fetch(resourceUrl);
          if(!content.ok)throw Error('文件无法读取');
          const text=await content.text();
          if(this.preview.open&&this.preview.url===resourceUrl)this.preview.text=text;
        }
      }catch(err){if(this.preview.open&&this.preview.url===resourceUrl){this.preview.kind='error';this.preview.text=err.message||'预览失败'}}
    },
    closePreview(){this.preview={open:false,url:'',name:'',kind:'',text:''};document.body.style.overflow=''},
    formatTime(t){return new Date(t).toLocaleString('zh-CN')},
    formatSessionTime(t){return new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})},
    size(n){return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'},
    async loadFiles(){this.files=await (await fetch('/api/files')).json()},
    async loadSessions(){const response=await fetch('/api/sessions');if(!response.ok)throw Error('无法刷新会话列表');this.sessions=await response.json();if(!this.isNew&&this.curSid&&!this.sessions.some(s=>s.id===this.curSid)){if(this.sessions.length)this.connect(this.sessions[0].id);else this.clearSession()}},
    clearSession(){if(this.es)this.es.close();this.es=null;this.curSid='';this.messages=[];this.live=emptyLive();this.sendError='';this.connected=false;this.isNew=false},
    connect(sid){if(this.es)this.es.close();this.isNew=false;this.curSid=sid;this.messages=[];this.live=emptyLive();this.sendError='';this.connected=false;
      let es=new EventSource('/api/events?sid='+encodeURIComponent(sid));
      es.onopen=()=>{if(this.es===es)this.connected=true};
      es.onerror=()=>{if(this.es===es)this.connected=false};
      const update=(key,event)=>{
        if(this.es!==es)return;
        const stick=nearBottom();
        this[key]=JSON.parse(event.data);
        if(stick)this.$nextTick(()=>window.scrollTo(0,document.body.scrollHeight));
      };
      es.onmessage=e=>update('messages',e);
      es.addEventListener('live',e=>update('live',e));
      es.addEventListener('reply-delta',e=>{
        if(this.es!==es)return;
        const delta=JSON.parse(e.data),active=this.live.active;
        if(!active||active.turnId!==delta.turnId)return;
        const stick=nearBottom();
        active.label=delta.label;
        active.text+=delta.text;
        if(stick)this.$nextTick(()=>window.scrollTo(0,document.body.scrollHeight));
      });
      this.es=es},
    selectSession(sid){this.tab='chat';if(this.curSid!==sid)this.connect(sid)},
    newSession(){if(this.sending)return;if((this.draft.trim()||this.draftFiles.length)&&!confirm('放弃未发送的内容并新建会话？'))return;this.clearSession();for(const file of this.draftFiles)if(file.previewUrl)URL.revokeObjectURL(file.previewUrl);this.draft='';this.draftFiles=[];this.isNew=true;this.tab='chat';this.$nextTick(()=>this.$refs.composerInput?.focus())},
    async renameSession(session){const title=prompt('新的会话标题',session.title);if(title===null||title.trim()===session.title)return;try{const response=await fetch('/api/sessions/'+encodeURIComponent(session.id),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({title})});const result=await response.json();if(!response.ok)throw Error(result.error||'重命名失败');await this.loadSessions();this.notify('已重命名')}catch(err){this.notify(err.message||'重命名失败')}},
    async deleteSession(session){if(!confirm('确定永久删除会话“'+session.title+'”？此操作无法撤销。'))return;try{const response=await fetch('/api/sessions/'+encodeURIComponent(session.id),{method:'DELETE'});const result=await response.json();if(!response.ok)throw Error(result.error||'删除失败');await this.loadSessions();this.notify('已删除会话')}catch(err){this.notify(err.message||'删除失败')}},
    notify(t){this.toast=t;setTimeout(()=>this.toast='',3000)},
    async copy(t){try{await navigator.clipboard.writeText(t);this.notify('已复制到剪贴板')}catch{const a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();const ok=document.execCommand('copy');a.remove();this.notify(ok?'已复制到剪贴板':'复制失败，请使用 HTTPS 或本机访问')}},
    async uploadOne(file){let data=new FormData();data.append('file',file);let r=await fetch('/api/files',{method:'POST',body:data});let x=await r.json();if(!r.ok)throw Error(x.error);return x},
    async upload(e){let file=e.target.files[0];if(!file)return;try{await this.uploadOne(file);await this.loadFiles();this.notify('上传成功，可复制文件提示词')}catch(err){this.notify(err.message||'上传失败')}e.target.value=''},
    async addAttachments(items){
      if(this.quota.blocked){this.quotaAlert();return}if(this.uploading||this.sending||!this.activeSession?.canSend)return;
      this.uploading=true;
      for(let file of Array.from(items)){
        if(!file.name&&file.type.startsWith('image/'))file=new File([file],`粘贴图片-${Date.now()}.${file.type==='image/jpeg'?'jpg':'png'}`,{type:file.type});
        try{
          const saved=await this.uploadOne(file);
          this.draftFiles.push({...saved,isImage:file.type.startsWith('image/'),previewUrl:file.type.startsWith('image/')?URL.createObjectURL(file):null});
        }catch(err){this.notify(`${file.name||'文件'}：${err.message||'上传失败'}`)}
      }
      this.uploading=false;
      await this.loadFiles();
    },
    handlePaste(e){const items=Array.from(e.clipboardData?.items||[]).filter(x=>x.kind==='file').map(x=>x.getAsFile()).filter(Boolean);if(items.length){e.preventDefault();this.addAttachments(items)}},
    handleEnter(e){if(e.isComposing)return;e.preventDefault();this.submitDraft()},
    handleDrop(e){this.dragging=false;if(e.dataTransfer?.files?.length)this.addAttachments(e.dataTransfer.files)},
    handlePick(e){this.addAttachments(e.target.files);e.target.value=''},
    removeAttachment(i){const file=this.draftFiles[i];if(file.previewUrl)URL.revokeObjectURL(file.previewUrl);this.draftFiles.splice(i,1)},
    async sendRequest(url,options){
      const unknown='暂时无法确认发送结果，请先查看会话记录，再决定是否重试。你的输入已保留。';
      const response=await fetch(url,options).catch(()=>{throw Error(unknown)});
      if(response.status===401)throw Error('网页登录已失效，请重新登录。你的输入已保留。');
      const result=await response.json().catch(()=>null);
      if(result?.code==='QUOTA_EXHAUSTED')this.markQuotaBlocked();
      if(!response.ok||!result){
        const error=Error(result?.error||unknown);
        error.code=result?.code;
        throw error;
      }
      return result;
    },
    restoreDraft(item){
      this.draft=[this.draft,item.text].filter(Boolean).join('\n\n');
      this.draftFiles.push(...item.files);
      this.failedDrafts=this.failedDrafts.filter(failed=>failed!==item);
    },
    async watchTurn(turnId,item){
      try{
        for(;;){
          await new Promise(resolve=>setTimeout(resolve,1500));
          const status=await this.sendRequest('/api/send/'+encodeURIComponent(turnId));
          if(status.status==='queued'||status.status==='running')continue;
          if(status.status==='failed')throw Error(status.error||'处理失败，可以恢复输入后重试。');
          if(status.status!=='complete')throw Error('暂时无法确认发送结果，请先查看会话记录。');
          for(const file of item.files)if(file.previewUrl)URL.revokeObjectURL(file.previewUrl);
          if(status.archiveError)this.notify(status.archiveError);
          break;
        }
      }catch(err){
        const failed={...item,turnId,error:err.message||'处理失败'};
        if(this.curSid===item.sid&&!this.draft&&!this.draftFiles.length&&!this.sending&&!this.uploading){
          this.restoreDraft(failed);
          this.sendError=failed.error;
        }else this.failedDrafts.push(failed);
      }finally{
        void this.loadSessions().catch(()=>{});
        void this.loadQuota();
      }
    },
    async submitDraft(){
      if(this.quota.blocked){this.quotaAlert();return}
      if(this.uploading||this.sending||(!this.curSid&&!this.isNew)||!this.activeSession?.canSend)return;
      const text=this.draft.trim(),files=this.draftFiles.map(file=>file.id);
      if(!text&&!files.length)return;
      if(this.modelChoice&&!this.modelsReady){
        this.sendError='请刷新模型列表，或使用会话设置后发送。';
        return;
      }
      const creating=this.isNew;
      const submitted={text:this.draft,files:[...this.draftFiles]};
      const payload={sid:creating?'new':this.curSid,text,files};
      if(this.modelChoice)payload.model=this.modelChoice;
      if(this.effortChoice)payload.reasoningEffort=this.effortChoice;
      this.sendError='';
      this.sending=true;
      try{
        const result=await this.sendRequest('/api/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        if(!result.turnId||!result.sid)throw Error('暂时无法确认发送结果，请先查看会话记录。');
        this.draft='';
        this.draftFiles=[];
        if(creating&&this.isNew){
          if(!this.sessions.some(item=>item.id===result.sid))this.sessions.unshift({
            id:result.sid,title:'新会话',updatedAt:new Date().toISOString(),canSend:true
          });
          if(this.modelsScope==='new')this.modelsScope=result.sid;
          this.connect(result.sid);
        }
        if(result.queued)this.notify('消息已排队');
        void this.watchTurn(result.turnId,{...submitted,sid:result.sid});
      }catch(err){
        if(this.quota.blocked)this.notify(err.message||'额度已用完，请等待重置后刷新');
        else this.sendError=err.message||'发送失败，你的输入已保留。';
        if(['INVALID_MODEL','INVALID_REASONING_EFFORT','MODEL_LIST_UNAVAILABLE'].includes(err.code))void this.loadModels(true);
      }finally{this.sending=false}
    }
  }
}).mount('#app');
