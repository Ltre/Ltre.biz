const md=window.markdownit({html:false,linkify:true,breaks:true});
function nearBottom(){return window.innerHeight+window.scrollY>=document.body.scrollHeight-200}
Vue.createApp({
  data:()=>({tab:'chat',messages:[],files:[],connected:false,toast:'',sessions:[],curSid:'',es:null}),
  mounted(){this.loadFiles();this.loadSessions();this.connect('')},
  beforeUnmount(){if(this.es)this.es.close()},
  methods:{
    render(t){return md.render(t)},
    formatTime(t){return new Date(t).toLocaleString('zh-CN')},
    size(n){return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'},
    async loadFiles(){this.files=await (await fetch('/api/files')).json()},
    async loadSessions(){this.sessions=await (await fetch('/api/sessions')).json()},
    connect(sid){if(this.es)this.es.close();this.curSid=sid;this.messages=[];this.connected=false;
      let es=new EventSource('/api/events'+(sid?('?sid='+encodeURIComponent(sid)):''));
      es.onopen=()=>this.connected=true;
      es.onerror=()=>this.connected=false;
      es.onmessage=e=>{let stick=nearBottom();this.messages=JSON.parse(e.data);if(stick)this.$nextTick(()=>window.scrollTo(0,document.body.scrollHeight))};
      this.es=es},
    selectSession(sid){this.tab='chat';this.connect(sid)},
    notify(t){this.toast=t;setTimeout(()=>this.toast='',3000)},
    async copy(t){try{await navigator.clipboard.writeText(t);this.notify('已复制到剪贴板')}catch{const a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();const ok=document.execCommand('copy');a.remove();this.notify(ok?'已复制到剪贴板':'复制失败，请使用 HTTPS 或本机访问')}},
    async upload(e){let f=e.target.files[0];if(!f)return;let data=new FormData();data.append('file',f);try{let r=await fetch('/api/files',{method:'POST',body:data});let x=await r.json();if(!r.ok)throw Error(x.error);await this.loadFiles();this.notify('上传成功，可复制文件提示词')}catch(err){this.notify(err.message||'上传失败')}e.target.value=''}
  }
}).mount('#app');
