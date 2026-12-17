/* 本地演示环境的页面辅助。标识演示数据，并提供独立的演示重置入口。 */ // The badge is based on the server's isolated runtime, not URL parameters.
fetch('/api/health',{cache:'no-store'}).then(r=>r.json()).then(health=>{
  if(!health.demo)return;
  const bar=document.createElement('aside');bar.className='demo-banner';
  const label=document.createElement('span');label.textContent='演示模式 · 示例数据，独立保存；不计实物验收';
  const reset=document.createElement('button');reset.type='button';reset.textContent='复位示例';
  const status=document.createElement('span');status.setAttribute('role','status');
  reset.onclick=async()=>{reset.disabled=true;status.textContent='正在复位…';try{const r=await fetch('/api/demo/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const data=await r.json();if(!r.ok)throw new Error(data.error||'复位失败');location.reload();}catch(e){status.textContent=e.message;reset.disabled=false;}};
  bar.append(label,reset,status);document.body.prepend(bar);document.body.classList.add('demo-mode');
}).catch(()=>{});
