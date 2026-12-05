const md=window.markdownit({html:false,linkify:true,breaks:true});
function nearBottom(){return window.innerHeight+window.scrollY>=document.body.scrollHeight-200}
const emptyLive=()=>({active:null,queued:0});
const maxUploadBytes=10*1024*1024;
const uploadSizeMessage='单个附件不能超过 10 MB。';
const uploadStallMs=15000;
const attachmentResourceId=/^[a-f0-9]{32}$/;

const AttachmentImage={
  props:{attachment:{type:Object,required:true},original:{type:String,default:''}},
  emits:['preview'],
  data:()=>({fetchedUrl:'',loadError:false,observer:null,controller:null}),
  computed:{
    imageSrc(){return this.original||this.fetchedUrl}
  },
  mounted(){
    if(this.original)return;
    this.observer=new IntersectionObserver(entries=>{
      if(!entries.some(entry=>entry.isIntersecting))return;
      this.observer.disconnect();
      void this.load();
    },{rootMargin:'200px'});
    this.observer.observe(this.$el);
  },
  beforeUnmount(){
    this.observer?.disconnect();
    this.controller?.abort();
    if(this.fetchedUrl)URL.revokeObjectURL(this.fetchedUrl);
  },
  methods:{
    async load(){
      if(this.imageSrc||this.controller||!attachmentResourceId.test(this.attachment.resourceId))return;
      this.loadError=false;
      const controller=new AbortController();
      this.controller=controller;
      try{
        const response=await fetch('/api/resources/'+this.attachment.resourceId,{signal:controller.signal});
        if(!response.ok)throw Error('图片暂不可用');
        const blob=await response.blob();
        if(!['image/png','image/jpeg'].includes(blob.type))throw Error('图片格式无效');
        if(!controller.signal.aborted&&!this.original)this.fetchedUrl=URL.createObjectURL(blob);
      }catch{
        if(!controller.signal.aborted)this.loadError=true;
      }finally{this.controller=null}
    }
  },
  template:`<div class="message-attachment">
    <button v-if="imageSrc" type="button" class="image-link" @click="$emit('preview',imageSrc,attachment.name)" :aria-label="'预览 '+attachment.name">
      <img :src="imageSrc" :alt="attachment.name" loading="lazy">
    </button>
    <button v-else-if="loadError" type="button" class="outline" @click="load">图片未加载，重试</button>
    <span v-else class="attachment-loading">{{attachment.name}}</span>
  </div>`
};

function clipboardFile(file){
  const extension=file.type==='image/png'?'.png':file.type==='image/jpeg'?'.jpg':'';
  const name=extension?(file.name.replace(/\.[^./\\]+$/,'')||'粘贴图片')+extension:(file.name||'粘贴附件');
  return name===file.name?file:new File([file],name,{type:file.type});
}
function newUploadKey(){
  return Array.from(crypto.getRandomValues(new Uint8Array(12)),byte=>byte.toString(16).padStart(2,'0')).join('');
}
Vue.createApp({
  components:{AttachmentImage},
  data:()=>({
    quota:{blocked:false,windows:[],available:false,message:'正在读取额度'},quotaRefreshing:false,
    tab:'chat',messages:[],files:[],connected:false,toast:'',sessions:[],curSid:'',isNew:false,es:null,refreshTimer:null,
    draft:'',draftFiles:[],sentImageBlobs:{},uploading:false,sending:false,sendError:'',failedDrafts:[],live:emptyLive(),dragging:false,
    models:[],modelsScope:'',modelsLoading:false,modelsError:'',modelsRequest:0,modelChoice:'',effortChoice:'',
    preview:{open:false,url:'',name:'',kind:'',text:''}
  }),
  computed:{
    activeSession(){return this.isNew?{title:'新会话',canSend:true}:this.sessions.find(s=>s.id===this.curSid)},
    isLatest(){return !this.isNew&&this.curSid===this.sessions[0]?.id},
    modelScope(){return this.activeSession?.canSend?(this.isNew?'new':this.curSid):''},
    modelsReady(){return !!this.modelScope&&this.modelsScope===this.modelScope&&!this.modelsLoading},
    chosenModel(){return this.models.find(item=>item.model===this.modelChoice)},
    pendingDrafts(){return this.failedDrafts.filter(item=>item.sid===this.curSid)},
    uploadStatus(){return this.draftFiles.find(file=>file.uploading)?.progress||'正在上传…'},
    hasUnsentAttachments(){return this.draftFiles.some(file=>!file.id)}
  },
  watch:{
    modelScope(){if(this.modelScope!==this.modelsScope)this.loadModels()},
    modelChoice(){this.reconcileEffort()}
  },
  mounted(){this.loadQuota();this.loadFiles();this.loadSessions().then(()=>{if(!this.isNew&&!this.curSid&&this.sessions.length)this.connect(this.sessions[0].id)});this.refreshTimer=setInterval(()=>{this.loadSessions();this.loadQuota()},30000)},
  beforeUnmount(){
    if(this.es)this.es.close();
    clearInterval(this.refreshTimer);
    for(const file of [...this.draftFiles,...this.failedDrafts.flatMap(item=>item.files)])this.releaseDraftPreview(file);
    for(const url of Object.values(this.sentImageBlobs))URL.revokeObjectURL(url);
    document.body.style.overflow='';
  },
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
    openBlobPreview(url,name){
      if(!url.startsWith('blob:'))return;
      this.preview={open:true,url,name,kind:'image',text:''};
      document.body.style.overflow='hidden';
      this.$nextTick(()=>this.$refs.previewDialog?.focus());
    },
    formatSessionTime(t){return new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})},
    size(n){return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'},
    async loadFiles(){this.files=await (await fetch('/api/files')).json()},
    async loadSessions(){const response=await fetch('/api/sessions');if(!response.ok)throw Error('无法刷新会话列表');this.sessions=await response.json();if(!this.isNew&&this.curSid&&!this.sessions.some(s=>s.id===this.curSid)){if(this.sessions.length)this.connect(this.sessions[0].id);else this.clearSession()}},
    clearSession(){if(this.preview.open)this.closePreview();if(this.es)this.es.close();this.es=null;this.curSid='';this.messages=[];this.live=emptyLive();this.sendError='';this.connected=false;this.isNew=false},
    connect(sid){if(this.preview.open)this.closePreview();if(this.es)this.es.close();this.isNew=false;this.curSid=sid;this.messages=[];this.live=emptyLive();this.sendError='';this.connected=false;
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
    newSession(){if(this.sending||this.uploading)return;if((this.draft.trim()||this.draftFiles.length)&&!confirm('放弃未发送的内容并新建会话？'))return;this.clearSession();for(const file of this.draftFiles)this.releaseDraftPreview(file);this.draft='';this.draftFiles=[];this.isNew=true;this.tab='chat';this.$nextTick(()=>this.$refs.composerInput?.focus())},
    async renameSession(session){const title=prompt('新的会话标题',session.title);if(title===null||title.trim()===session.title)return;try{const response=await fetch('/api/sessions/'+encodeURIComponent(session.id),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({title})});const result=await response.json();if(!response.ok)throw Error(result.error||'重命名失败');await this.loadSessions();this.notify('已重命名')}catch(err){this.notify(err.message||'重命名失败')}},
    async deleteSession(session){if(!confirm('确定永久删除会话“'+session.title+'”？此操作无法撤销。'))return;try{const response=await fetch('/api/sessions/'+encodeURIComponent(session.id),{method:'DELETE'});const result=await response.json();if(!response.ok)throw Error(result.error||'删除失败');await this.loadSessions();this.notify('已删除会话')}catch(err){this.notify(err.message||'删除失败')}},
    notify(t){this.toast=t;setTimeout(()=>this.toast='',3000)},
    async copy(t){try{await navigator.clipboard.writeText(t);this.notify('已复制到剪贴板')}catch{const a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();const ok=document.execCommand('copy');a.remove();this.notify(ok?'已复制到剪贴板':'复制失败，请使用 HTTPS 或本机访问')}},
    async uploadOne(file,{uploadKey,onProgress}={}){
      if(file.size>maxUploadBytes)throw Error(uploadSizeMessage);
      const data=new FormData();
      data.append('file',file);
      return new Promise((resolve,reject)=>{
        const request=new XMLHttpRequest();
        let timer,settled=false,sent=false,lastLoaded=0;
        function finish(error,saved){
          if(settled)return;
          settled=true;
          clearTimeout(timer);
          if(error)reject(error);
          else resolve(saved);
        }
        function watchProgress(){
          if(settled)return;
          clearTimeout(timer);
          timer=setTimeout(()=>{
            finish(Error(sent?'服务器长时间未确认附件，请重试。':'上传长时间没有进展，请重试。'));
            request.abort();
          },uploadStallMs);
        }
        request.open('POST','/api/files');
        request.responseType='json';
        if(uploadKey)request.setRequestHeader('X-Upload-Id',uploadKey);
        request.upload.onprogress=event=>{
          if(event.loaded<=lastLoaded)return;
          lastLoaded=event.loaded;
          watchProgress();
          if(event.lengthComputable)onProgress?.('正在上传 '+Math.floor(event.loaded/event.total*100)+'%');
        };
        request.upload.onload=()=>{
          sent=true;
          watchProgress();
          onProgress?.('等待服务器确认…');
        };
        request.onprogress=watchProgress;
        request.onerror=()=>finish(Error('无法连接上传服务，请重试。'));
        request.onabort=()=>finish(Error('上传已中断，请重试。'));
        request.onload=()=>{
          if(request.status===401)return finish(Error('网页登录已失效，请重新登录后上传。'));
          if(request.status===413)return finish(Error(uploadSizeMessage));
          const saved=request.response;
          if(request.status<200||request.status>=300||!saved?.id){
            return finish(Error(saved?.error||'上传失败，请稍后重试。'));
          }
          finish(null,saved);
        };
        watchProgress();
        try{request.send(data)}catch{finish(Error('无法读取附件，请重新粘贴或选取文件。'))}
      });
    },
    async upload(e){let file=e.target.files[0];if(!file)return;try{await this.uploadOne(file);void this.loadFiles().catch(()=>{});this.notify('上传成功，可复制文件提示词')}catch(err){this.notify(err.message||'上传失败')}e.target.value=''},
    async addAttachments(items,fromClipboard=false){
      if(this.quota.blocked){this.quotaAlert();return}if(this.uploading||this.sending||!this.activeSession?.canSend)return;
      const drafts=[];
      for(const source of Array.from(items)){
        if(source.size>maxUploadBytes){this.notify(uploadSizeMessage);continue}
        const file=fromClipboard?clipboardFile(source):source;
        const canPreview=['image/png','image/jpeg'].includes(file.type);
        this.draftFiles.push({
          name:file.name||'附件',pendingFile:file,uploadKey:newUploadKey(),
          uploading:false,progress:'等待上传…',error:'',
          previewUrl:canPreview?URL.createObjectURL(source):null
        });
        drafts.push(this.draftFiles.at(-1));
      }
      if(drafts.length)await this.uploadAttachments(drafts);
    },
    async uploadAttachments(drafts){
      if(this.quota.blocked){this.quotaAlert();return}
      if(this.uploading||this.sending||!this.activeSession?.canSend)return;
      this.uploading=true;
      let added=false;
      try{
        for(const draft of drafts){
          if(!draft.pendingFile||!this.draftFiles.includes(draft))continue;
          draft.uploading=true;
          draft.progress='正在上传…';
          draft.error='';
          try{
            const saved=await this.uploadOne(draft.pendingFile,{
              uploadKey:draft.uploadKey,onProgress:label=>draft.progress=label
            });
            if(!draft.previewUrl&&/\.(png|jpe?g)$/i.test(saved.name)){
              const type=/\.png$/i.test(saved.name)?'image/png':'image/jpeg';
              draft.previewUrl=URL.createObjectURL(draft.pendingFile.slice(0,draft.pendingFile.size,type));
            }
            Object.assign(draft,{id:saved.id,name:saved.name,resourceId:saved.resourceId,pendingFile:null,progress:''});
            added=true;
          }catch(err){
            draft.error=err.message||'上传失败，请重试。';
            draft.progress='';
          }finally{draft.uploading=false}
        }
      }finally{this.uploading=false}
      if(added)void this.loadFiles().catch(()=>{});
    },
    handlePaste(e){
      const clipboard=e.clipboardData;
      const items=Array.from(clipboard?.items||[]).filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean);
      const files=items.length?items:Array.from(clipboard?.files||[]);
      if(!files.length)return;
      e.preventDefault();
      return this.addAttachments(files,true);
    },
    handleEnter(e){if(e.isComposing)return;e.preventDefault();this.submitDraft()},
    handleDrop(e){this.dragging=false;if(e.dataTransfer?.files?.length)this.addAttachments(e.dataTransfer.files)},
    handlePick(e){this.addAttachments(e.target.files);e.target.value=''},
    releaseDraftPreview(file){
      if(file.previewUrl&&this.sentImageBlobs[file.resourceId]!==file.previewUrl)URL.revokeObjectURL(file.previewUrl);
    },
    removeAttachment(i){const file=this.draftFiles[i];if(file.uploading)return;this.releaseDraftPreview(file);this.draftFiles.splice(i,1)},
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
          for(const file of item.files)this.releaseDraftPreview(file);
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
      if(this.hasUnsentAttachments){this.sendError='请先重试或移除未上传的附件。';return}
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
        for(const file of submitted.files){
          if(file.previewUrl&&attachmentResourceId.test(file.resourceId))this.sentImageBlobs[file.resourceId]=file.previewUrl;
        }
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
