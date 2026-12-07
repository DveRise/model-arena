const $=id=>document.getElementById(id);
function element(tag,cls,content) {const n=document.createElement(tag); if(cls)n.className=cls; if(content!==undefined)n.textContent=content;return n;}
const fmt=t=>String(Math.floor(t/60)).padStart(2,'0')+':'+String(Math.floor(t%60)).padStart(2,'0');
const rec=n=>({size:Math.round(2500*Math.sqrt(Math.max(n,2))/100)*100,minutes:Math.round(1+n*.5)});
let entries=DEMO.map(e=>({...e})),settings={w:5000,h:5000,seconds:0};
try {const saved=JSON.parse(localStorage.getItem('modelArena1')); if(saved && Array.isArray(saved.entries)&&saved.entries.every(e=>(e.human===true||typeof e.code==='string')&&typeof e.name==='string')&&saved.settings?.w>=800&&saved.settings?.h>=800){entries=saved.entries;settings=saved.settings;}} catch {}
function persist(){try {localStorage.setItem('modelArena1',JSON.stringify({entries,settings}));}catch{$('notice').textContent='浏览器未能保存阵容，本次比赛仍然可用。';}}
let world,phase='preview',series=null,round=0,controllers=[],busy=false,paused=false,manual=false;
let version=0,events=[],follow=null,cam={x:0,y:0,zoom:1},pumpTimer=null,lastDecision=-1;
let humanPlayer=null, aimOffset=null, humanSplit=false, humanEject=false;
function inControl(){return phase==='running' && !!humanPlayer?.cells.length;}
function resetInput(){aimOffset=null;humanSplit=false;humanEject=false;}
const images=new Map();
function pic(src){if(!src)return null;if(!images.has(src)){const im=new Image();im.src=src;images.set(src,im);}return images.get(src);}
function log(msg){events.unshift(msg);events.length=Math.min(events.length,120);$('events').replaceChildren(...events.map(s=>element('div','',s)));}
function preview(){
    world=new Match(entries,settings,0,417839);phase='preview';humanPlayer=null;fit();refresh();
}
function fit(){follow=null;cam={x:0,y:0,zoom:1};}
const spectator=$('spectator'), fullToggle=$('fullToggle'), fullFollow=$('fullFollow');
function setExpanded(expanded) {
    spectator.classList.toggle('expanded',expanded);
    fullToggle.textContent=expanded?'退出全屏':'全屏观战';
    fullToggle.setAttribute('aria-pressed',String(expanded));
}
fullToggle.onclick=async()=>{
    if(document.fullscreenElement===spectator){await document.exitFullscreen();return;}
    if(spectator.classList.contains('expanded')){setExpanded(false);return;}
    try {await spectator.requestFullscreen();}
    catch {setExpanded(true);} // Some embedded browsers only allow a window-filling view.
};
document.addEventListener('fullscreenchange',()=>setExpanded(document.fullscreenElement===spectator));
document.addEventListener('keydown',event=>{
    if(event.key==='Escape' && !document.fullscreenElement)setExpanded(false);
});
function trackPlayer(i){
    if(inControl())return;
    const cells=world.players[i]?.cells;
    if(!cells?.length)return;
    follow=i;
    const base=viewScale/cam.zoom,r=Math.max(...cells.map(c=>c.radius));
    cam.zoom=clamp(29/(r*base),2.5,14);
    refresh();
}
fullFollow.onchange=()=>{
    if(fullFollow.value===''){follow=null;refresh();}
    else trackPlayer(Number(fullFollow.value));
};
function active(){return ['loading','running','between'].includes(phase);}
function standings(){
    return entries.map((e,i)=>({i,name:e.name,points:series?.points[i]||0,wins:series?.wins[i]||0})).sort((a,b)=>b.points-a.points||b.wins-a.wins);
}
function refresh(){
    const locked=active(),count=entries.length,limit=settings.seconds;
    const playing=inControl();
    $('joinHuman').disabled=locked||entries.some(e=>e.human);
    $('joinHuman').textContent=entries.some(e=>e.human)?'你已加入':'我也参赛';
    $('field').classList.toggle('playing',playing);
    $('playHint').hidden=!playing;
    $('spectateHint').hidden=playing;
    $('fit').disabled=fullFollow.disabled=playing;
    if(follow!==null && !world.players[follow]?.cells.length)fit();
    fullFollow.length=Math.min(fullFollow.length,count+1);
    entries.forEach((e,i)=>{
        const option=fullFollow.options[i+1] || fullFollow.appendChild(new Option(e.name,String(i)));
        if(option.text!==e.name)option.text=e.name;
        option.disabled=!world.players[i]?.cells.length;
    });
    fullFollow.value=follow===null?'':String(follow);
    $('count').textContent=count+' 位';
    $('add').disabled=$('settings').disabled=locked;
    $('start').disabled=locked||count<2;
    $('start').textContent=phase==='done'?'再开系列赛':'开始系列赛';
    $('settle').hidden=$('pause').hidden=phase!=='running';$('settle').disabled=manual;
    $('pause').textContent=paused?'继续':'暂停';
    $('download').disabled=!series?.rounds.length;
    $('summary').textContent='地图 '+settings.w+' × '+settings.h+'　·　'+(limit?'限时 '+fmt(limit):'不限时')+'　·　'+count+' 局轮换 · '+(settings.allowRespawn?'允许复活':'单命淘汰');
    $('phase').textContent=phase==='preview'?'赛前预览':phase==='done'?'系列赛结束':('第 '+(round+1)+' / '+count+' 局　'+({loading:'准备中',between:'已结算',running:paused?'已暂停':'进行中'}[phase]||''));
    $('clock').textContent=(limit?'剩余 ':'已赛 ')+fmt(limit?Math.max(0,limit-world.ticks/25):world.ticks/25);
    $('cameraMode').textContent=playing?'玩家视角 · '+humanPlayer.entry.name
        :follow!==null?'跟随 · '+entries[follow].name:cam.zoom===1&&cam.x===0&&cam.y===0?'全图视角':'自由镜头';
    const rows=[];
    for(const item of standings()) {
        const i=item.i,e=entries[i],p=world.players[i];
        const row=element('div','entry'+(follow===i?' focus':''));
        const face=element('span','face',e.photo?'':e.name.slice(0,1));
        face.style.backgroundColor=colors[i%colors.length];
        if(e.photo)face.style.backgroundImage='url("'+e.photo+'")';
        const pick=element('button','pick');pick.title='跟随 '+e.name;
        pick.append(element('b','',e.name),element('small','',(e.human?'真人玩家':e.style||'自定义')+(phase==='preview'?'':' · '+(p?.out!==null?p?.status:'质量 '+Math.round(mass(p))))));
        pick.disabled=playing||!p?.cells.length;
        pick.onclick=()=>trackPlayer(i);
        row.append(face,pick,element('span','metric',series?item.points+' 分':''));
        if(!locked){const rm=element('button','delete','×');rm.title='移除 '+e.name;rm.setAttribute('aria-label',rm.title);rm.onclick=()=>{entries.splice(i,1);resetSeries();persist();preview();log('已移除 '+e.name);};row.append(rm);}
        rows.push(row);
    }
    $('roster').replaceChildren(...rows);
}
function history(){
    const box=$('history');box.replaceChildren();
    if(!series?.rounds.length){box.append(element('span','hint','本局结束后显示名次和积分。'));return;}
    if(phase==='done'){const a=standings(),best=a.filter(p=>p.points===a[0].points && p.wins===a[0].wins);box.append(element('b','','总冠军 · '+best.map(p=>p.name).join('、')));}
    for(const r of [...series.rounds].reverse()){const d=element('details');d.open=r===series.rounds.at(-1);
        d.append(element('summary','','第 '+r.number+' 局 · '+r.reason+' · '+fmt(r.time)));
        for(const p of r.results)d.append(element('div','','#'+p.rank+'　'+p.name+'　+'+p.points+' 分　'+(p.alive?'质量 '+p.mass:'出局 '+fmt(p.out/25))));
        box.append(d);}
}
function resetSeries(){series=null;round=0;history();}
function closeBots(){for(const c of controllers)c?.close();controllers=[];}
async function startRound(){
    const token=++version;
    phase='loading';busy=false;manual=false;paused=false;lastDecision=-1;closeBots();fit();
    world=new Match(entries,settings,round,series.seed);
    humanPlayer=world.players.find(p=>p.entry.human)??null;
    resetInput();
    controllers=entries.map(e=>e.human?null:new Controller());refresh();
    const setup=await Promise.allSettled(controllers.map((c,i)=>c?.request({init:entries[i].code})));
    if(token!==version)return;
    setup.forEach((r,i)=>{if(r.status==='rejected')fault(world.players[i],r.reason);});
    phase='running';log('第 '+(round+1)+' 局开场 · '+entries.length+' 位选手');refresh();pump();
}
function fault(p,error){world.retire(p,'策略异常');controllers[p.index].close();log(p.entry.name+' 策略出局 · '+error.message);}
function finish(reason){
    if(phase!=='running')return;
    closeBots();
    const results=world.results();
    for(const r of results){series.points[r.index]+=r.points;if(r.rank===1)series.wins[r.index]++;}
    series.rounds.push({number:round+1,reason,limitSeconds:settings.seconds,time:world.ticks/25,results});
    phase=round+1>=entries.length?'done':'between';
    log('第 '+(round+1)+' 局 · '+reason+' · 第一名 '+results.filter(r=>r.rank===1).map(r=>r.name).join('、'));
    refresh();history();
    if(phase==='between')setTimeout(()=>{round++;startRound();},2200);
}
let due=0;
async function pump(){
    clearTimeout(pumpTimer);
    if(busy || phase!=='running')return;
    if(manual){finish('手动结算');return;}
    if(paused)return;
    busy=true;const t=world.ticks;
    if(t%5===0 && t!==lastDecision) {
        lastDecision=t;
        const live=world.players.filter(p=>p.cells.length);
        const replies=await Promise.allSettled(live.map(p=>controllers[p.index]?.request({state:world.observation(p)})));
        // Everyone sees the same physics tick before any command takes effect.
        replies.forEach((r,i)=>{
            const p=live[i];
            if(r.status==='rejected')fault(p,r.reason);
            else if(p!==humanPlayer || !paused&&!manual){
                const action=p===humanPlayer?humanAction():r.value;
                const n=p.cells.length;
                world.apply(p,action);
                if(p.cells.length>n)log(fmt(t/25)+'　'+p.entry.name+' 分裂 · '+p.cells.length+' 个球');
            }
        });
    }
    if(!paused&&!manual){
        world.advance();
        for(const p of world.players)if(p.lastRespawn===world.ticks)log(fmt(world.ticks/25)+'　'+p.entry.name+' 已复活');
        world.players.forEach(p=>{if(p.out===world.ticks){log(fmt(world.ticks/25)+'　'+p.entry.name+' 被淘汰');controllers[p.index]?.close();if(p===humanPlayer||follow===p.index){fit();refresh();}}});
    }
    busy=false;
    if(manual)finish('手动结算');
    else if(world.players.filter(p=>p.cells.length).length<=1)finish('淘汰结束');
    else if(settings.seconds && world.ticks>=settings.seconds*25)finish('时间到');
    else {if(world.ticks%5===0)refresh();due=clamp(due+40,performance.now()-40,performance.now()+40);pumpTimer=setTimeout(pump,Math.max(0,due-performance.now()));}
}
$('start').onclick=()=>{if(active()||entries.length<2)return;round=0;events=[];series={seed:crypto.getRandomValues(new Uint32Array(1))[0],settings:{...settings},points:entries.map(()=>0),wins:entries.map(()=>0),rounds:[]};history();due=performance.now();startRound();};
$('pause').onclick=()=>{paused=!paused;resetInput();refresh();if(!paused){due=performance.now();pump();}};
$('settle').onclick=()=>{manual=true;$('settle').disabled=true;if(!busy)pump();};
$('fit').onclick=()=>{fit();refresh();};
$('download').onclick=()=>{const blob=new Blob([JSON.stringify({...series,standings:standings()},null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='球场-系列赛成绩.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500);};
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
function openSetup(timeOnly){
    const form=$('settingsForm');
    $('allowRespawn').checked=!!settings.allowRespawn;
    form.dataset.timeOnly=String(timeOnly);
    form.querySelector('h2').textContent=timeOnly?'时长与复活':'赛制设置';
    $('width').closest('.fields').hidden=timeOnly;
    $('useMap').parentElement.hidden=timeOnly;
    form.querySelector('.actions').previousElementSibling.textContent=timeOnly
        ? '设置每局总时长，从开局起算。保存后对当前及后续局生效；若已达到新时限，本局立即结算。'
        : '每轮系列赛的局数等于选手数。每位选手依次使用全部出生点。';
    const r=rec(entries.length);$('rec').textContent=entries.length+' 位选手 · 推荐地图 '+r.size+' × '+r.size+' · 建议限时 '+r.minutes+' 分钟';$('width').value=settings.w;$('height').value=settings.h;$('limited').checked=!!settings.seconds;$('minutes').value=settings.seconds?Math.floor(settings.seconds/60):r.minutes;$('seconds').value=settings.seconds%60;toggleTime();$('setup').showModal();}
$('settings').onclick=()=>openSetup(false);
$('editTime').onclick=()=>openSetup(true);
function toggleTime(){$('duration').hidden=!$('limited').checked;$('minutes').disabled=$('seconds').disabled=!$('limited').checked;$('seconds').setCustomValidity('');}
$('limited').onchange=toggleTime;$('minutes').oninput=$('seconds').oninput=()=>$('seconds').setCustomValidity('');
$('useMap').onclick=()=>{$('width').value=$('height').value=rec(entries.length).size;};
$('settingsForm').onsubmit=e=>{e.preventDefault();const s=$('limited').checked?Number($('minutes').value)*60+Number($('seconds').value):0;if($('limited').checked && (!Number.isSafeInteger(s)||s<=0)){$('seconds').setCustomValidity('请设置大于零的有效时长');$('seconds').reportValidity();return;}
    if($('settingsForm').dataset.timeOnly==='true'){
        settings.seconds=s;
        settings.allowRespawn=$('allowRespawn').checked;
        if(active())Object.assign(series.settings,settings);
        $('setup').close();persist();refresh();
        if(active())log('对局设置 · '+(s?fmt(s):'不限时')+' · '+(settings.allowRespawn?'允许复活':'单命淘汰'));
        if(phase==='running' && s && world.ticks>=s*25 && !busy)finish('时间到');
        return;
    }
    settings={w:+$('width').value,h:+$('height').value,seconds:s,allowRespawn:$('allowRespawn').checked};$('setup').close();resetSeries();persist();preview();};
async function thumbnail(file){
    if(!file)return '';
    const url=URL.createObjectURL(file),im=new Image();
    try{im.src=url;await im.decode();const side=Math.min(im.width,im.height);const c=document.createElement('canvas');c.width=c.height=128;c.getContext('2d').drawImage(im,(im.width-side)/2,(im.height-side)/2,side,side,0,0,128,128);return c.toDataURL('image/png');}finally{URL.revokeObjectURL(url);}
}
let photoVersion=0;
let joiningHuman=false;
function openJoin(human){
    joiningHuman=human;$('joinForm').reset();
    $('joinForm').querySelector('h2').textContent=human?'我也参赛':'加入选手';
    $('botFields').hidden=human;
    $('file').disabled=human;
    $('playerName').value=human&&!entries.some(e=>e.name==='我')?'我':'';
    $('validate').textContent=human?'加入比赛':'试跑并加入';
    $('joinError').textContent='';$('avatar').style.backgroundImage='';$('avatar').textContent='球';
    photoVersion++;$('join').showModal();
}
$('add').onclick=()=>openJoin(false);
$('joinHuman').onclick=()=>openJoin(true);
$('photo').onchange=async()=>{const v=++photoVersion;try{const src=await thumbnail($('photo').files[0]);if(v===photoVersion){$('avatar').style.backgroundImage=src?'url('+src+')':'';$('avatar').textContent=src?'':'球';}}catch{$('joinError').textContent='图片读取失败，请换一张。';}};
let checking=false;
$('join').addEventListener('cancel',e=>{if(checking)e.preventDefault();});
$('joinForm').onsubmit=async e=>{
    e.preventDefault();if(checking)return;checking=true;
    const buttons=[...$('join').querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
    $('joinError').textContent=joiningHuman?'正在加入…':'正在试跑…';let controller;
    try{
        const name=$('playerName').value.trim(),file=$('file').files[0];
        if(!name || entries.some(e=>e.name===name))throw Error('请填写未使用的选手名字');
        const entry={name,photo:await thumbnail($('photo').files[0])};
        if(joiningHuman){
            if(entries.some(e=>e.human))throw Error('你已加入比赛');
            entry.human=true;
        }else{
            if(!file || file.size>256*1024)throw Error('请选择 256 KB 以内的 .js 文件');
            entry.style=$('style').value.trim();entry.code=await file.text();
            controller=new Controller();await controller.request({init:entry.code});
            const test=new Match([entry,...DEMO.slice(0,1)],settings,0,417839);
            await controller.request({state:test.observation(test.players[0])});
        }
        entries.push(entry);resetSeries();persist();preview();$('join').close();log(name+' 加入成功');
    }catch(err){$('joinError').textContent=err.message;}finally{controller?.close();checking=false;buttons.forEach(b=>b.disabled=false);}
};
