// 사그라다 파밀리아 오디오 가이드: 오프라인에서도 열리게 해 주는 서비스워커
const SHELL='sagrada-shell-v1', MEDIA='sagrada-media-v1';
const CORE=['./','index.html','manifest.webmanifest','icon-192.png'];
const FONT_HOSTS=['fonts.googleapis.com','fonts.gstatic.com','cdn.jsdelivr.net'];

self.addEventListener('install',e=>{
  e.waitUntil(caches.open(SHELL).then(c=>c.addAll(CORE.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',e=>{
  e.waitUntil(caches.keys()
    .then(ks=>Promise.all(ks.filter(k=>k.startsWith('sagrada-shell-')&&k!==SHELL).map(k=>caches.delete(k))))
    .then(()=>self.clients.claim()));
});

// 아이폰은 음성을 '구간 요청 (Range)' 으로 받아서, 저장해 둔 파일을 잘라서 돌려줘야 해요.
async function ranged(req,res){
  const m=/bytes=(\d*)-(\d*)/.exec(req.headers.get('range')||'');
  if(!m)return res;
  const buf=await res.arrayBuffer(), size=buf.byteLength;
  let s=m[1]===''?size-Number(m[2]):Number(m[1]);
  let e=(m[1]===''||m[2]==='')?size-1:Number(m[2]);
  s=Math.max(0,s); e=Math.min(e,size-1);
  if(s>e)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});
  return new Response(buf.slice(s,e+1),{status:206,headers:{
    'Content-Type':res.headers.get('Content-Type')||'application/octet-stream',
    'Content-Range':`bytes ${s}-${e}/${size}`,'Content-Length':String(e-s+1),'Accept-Ranges':'bytes'}});
}

self.addEventListener('fetch',e=>{
  const req=e.request;
  if(req.method!=='GET'||req.cache==='reload')return;   // '다시 저장' 은 항상 새로 받기
  const url=new URL(req.url), same=url.origin===self.location.origin;

  if(req.mode==='navigate'){                             // 페이지는 최신 것 먼저, 끊기면 저장본
    e.respondWith(fetch(req).then(r=>{
      if(r.ok){const cp=r.clone();e.waitUntil(caches.open(SHELL).then(c=>c.put('index.html',cp)))}
      return r;
    }).catch(()=>caches.match('index.html',{cacheName:SHELL})));
    return;
  }
  if(same&&/\/(img|audio)\//.test(url.pathname)){        // 사진·음성은 저장본 먼저
    e.respondWith(caches.match(url.href,{cacheName:MEDIA}).then(hit=>hit?ranged(req,hit):fetch(req)));
    return;
  }
  if(FONT_HOSTS.includes(url.hostname)){                 // 글꼴
    e.respondWith(caches.match(req,{cacheName:SHELL}).then(hit=>hit||fetch(req).then(r=>{
      if(r.ok||r.type==='opaque'){const cp=r.clone();e.waitUntil(caches.open(SHELL).then(c=>c.put(req,cp)))}
      return r;
    })));
    return;
  }
  if(same)e.respondWith(caches.match(req,{cacheName:SHELL}).then(hit=>hit||fetch(req)));
});
