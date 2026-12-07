const field=$('field'),ctx=field.getContext('2d');
let viewScale=1,drag=null;
function playerCamera(w,h){
    const view=world.playerView(humanPlayer);
    return {
        x:(view.minx+view.maxx)/2,
        y:(view.miny+view.maxy)/2,
        scale:Math.min(w/(view.maxx-view.minx),h/(view.maxy-view.miny)),
        view
    };
}
function humanAction(){
    const player=humanPlayer;
    let {x,y}=player.mouse;
    if(aimOffset){
        const camera=playerCamera(field.clientWidth,field.clientHeight);
        x=camera.x+aimOffset.x/camera.scale;
        y=camera.y+aimOffset.y/camera.scale;
    }
    const action={x,y,split:humanSplit,eject:humanEject};
    humanSplit=humanEject=false;
    return action;
}
function draw(){
    const box=field.getBoundingClientRect(),w=box.width,h=box.height,dpr=Math.min(devicePixelRatio||1,2);
    if(field.width!==Math.round(w*dpr)||field.height!==Math.round(h*dpr)){field.width=Math.round(w*dpr);field.height=Math.round(h*dpr);}
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.fillStyle='#152a23';ctx.fillRect(0,0,w,h);
    const W=world.border.width,H=world.border.height;
    viewScale=Math.min((w-42)/W,(h-34)/H)*cam.zoom;
    const selfView=inControl()?playerCamera(w,h):null;
    const fp=!selfView&&follow!==null?world.players[follow]:null;
    if(fp?.cells.length){const m=mass(fp);cam.x=fp.cells.reduce((s,c)=>s+c.position.x*c._mass,0)/m;cam.y=fp.cells.reduce((s,c)=>s+c.position.y*c._mass,0)/m;}
    const {x:cameraX,y:cameraY}=selfView??cam;
    const scale=selfView?.scale??viewScale;
    ctx.translate(w/2-cameraX*scale,h/2-cameraY*scale);ctx.scale(scale,scale);
    const unit=1/scale;
    ctx.save();
    if(selfView){
        const view=selfView.view;
        ctx.beginPath();
        ctx.rect(view.minx,view.miny,view.maxx-view.minx,view.maxy-view.miny);
        ctx.clip();
    }
    ctx.fillStyle='#223f33';ctx.fillRect(-W/2,-H/2,W,H);
    ctx.strokeStyle='#729775';ctx.lineWidth=unit;ctx.strokeRect(-W/2,-H/2,W,H);
    ctx.save();ctx.beginPath();ctx.rect(-W/2,-H/2,W,H);ctx.clip();
    const step=10**Math.ceil(Math.log10(unit*28))/2;
    ctx.strokeStyle='#365244';ctx.lineWidth=unit*.6;ctx.beginPath();
    for(let x=Math.ceil(-W/2/step)*step;x<=W/2;x+=step){ctx.moveTo(x,-H/2);ctx.lineTo(x,H/2);}
    for(let y=Math.ceil(-H/2/step)*step;y<=H/2;y+=step){ctx.moveTo(-W/2,y);ctx.lineTo(W/2,y);}ctx.stroke();
    function circle(x,y,r){ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);}
    for(const c of world.nodes){
        if(c.type===0)continue;
        const {x,y}=c.position;
        if(Math.abs(x-cameraX)>w*unit/2+c.radius||Math.abs(y-cameraY)>h*unit/2+c.radius)continue;
        if(c.type===2){ctx.beginPath();for(let k=0;k<32;k++){const a=k*Math.PI/16,r=c.radius*(k%2?.83:1);k?ctx.lineTo(x+Math.cos(a)*r,y+Math.sin(a)*r):ctx.moveTo(x+r,y);}ctx.closePath();ctx.fillStyle='#578d64';ctx.fill();ctx.strokeStyle='#89af77';ctx.lineWidth=unit;ctx.stroke();}
        else {circle(x,y,Math.max(c.radius,unit));ctx.fillStyle=c.color||'#d9d97b';ctx.fill();}
    }
    for(const p of world.players){
        for(const c of p.cells){
            const {x,y}=c.position,r=c.radius;
            circle(x,y,r);ctx.fillStyle=p.color;ctx.fill();
            const im=pic(p.entry.photo);
            if(im?.complete&&im.naturalWidth){ctx.save();ctx.clip();ctx.drawImage(im,x-r,y-r,2*r,2*r);ctx.restore();}
            ctx.strokeStyle=p.color;ctx.lineWidth=2*unit;ctx.stroke();
        }
    }
    ctx.restore();
    // Draw labels above every cell. Lower ranks paint first when labels overlap.
    for(const {index,rank,alive} of world.results().reverse()){
        if(!alive)continue;
        const p=world.players[index];
        const leader=p.cells.reduce((a,b)=>!a||a.radius<b.radius?b:a,null);
        if(!leader)continue;
        const {position:{x,y},radius:r}=leader;
        const view=selfView?.view;
        if(view&&!view.overlaps(leader.quadItem.bound))continue;
        if(Math.abs(x-cameraX)>w*unit/2+r||Math.abs(y-cameraY)>h*unit/2+r)continue;
        const rr=Math.max(r+3*unit,7*unit);
        circle(x,y,rr);ctx.strokeStyle=p.color;ctx.lineWidth=unit;ctx.stroke();
        const im=pic(p.entry.photo);
        const avatarWidth=im?.complete && im.naturalWidth && r<12*unit ? 17*unit : 0;
        const rankText='#'+rank;
        ctx.font='700 '+(13*unit)+'px "Segoe UI","Microsoft YaHei",sans-serif';
        const rankWidth=Math.max(28*unit,ctx.measureText(rankText).width+12*unit);
        const label=p.entry.name;
        const length=ctx.measureText(label).width+12*unit+avatarWidth+rankWidth;
        const xx=clamp(x,Math.max(cameraX-w*unit/2,view?.minx??-Infinity)+length/2,
            Math.min(cameraX+w*unit/2,view?.maxx??Infinity)-length/2);
        const top=view?.miny??cameraY-h*unit/2;
        const yy=y-rr-24*unit<top ? y+rr+24*unit : y-rr-4*unit;
        const left=xx-length/2;
        ctx.fillStyle='#15271ff0';ctx.fillRect(left,yy-20*unit,length,20*unit);
        ctx.fillStyle=['#ffce50','#dce4eb','#e8ac82'][rank-1]||'#edf5e8';
        ctx.fillRect(left,yy-20*unit,rankWidth,20*unit);
        ctx.fillStyle='#17241e';ctx.textAlign='center';
        ctx.fillText(rankText,left+rankWidth/2,yy-5*unit);
        if(avatarWidth){
            const bx=left+rankWidth+9*unit,by=yy-10*unit;
            ctx.save();circle(bx,by,6.5*unit);ctx.clip();
            ctx.drawImage(im,bx-6.5*unit,by-6.5*unit,13*unit,13*unit);ctx.restore();
        }
        ctx.fillStyle=p.color;
        ctx.fillText(label,xx+(rankWidth+avatarWidth)/2,yy-5*unit);
    }
    ctx.restore();
    requestAnimationFrame(draw);
}
function aimAtPointer(e){
    const box=field.getBoundingClientRect();
    aimOffset={x:e.clientX-box.left-box.width/2,y:e.clientY-box.top-box.height/2};
}
field.onpointerdown=e=>{
    if(inControl()){if(!paused)aimAtPointer(e);return;}
    drag={x:e.clientX,y:e.clientY};field.setPointerCapture(e.pointerId);
};
field.onpointermove=e=>{
    if(inControl()){if(!paused)aimAtPointer(e);return;}
    if(!drag)return;
    follow=null;cam.x=clamp(cam.x-(e.clientX-drag.x)/viewScale,world.border.minx,world.border.maxx);cam.y=clamp(cam.y-(e.clientY-drag.y)/viewScale,world.border.miny,world.border.maxy);drag={x:e.clientX,y:e.clientY};$('cameraMode').textContent='自由镜头';
};
field.onpointerleave=()=>{aimOffset=null;};
window.addEventListener('blur',resetInput);
document.addEventListener('keydown',e=>{
    if(!inControl()||paused||document.querySelector('dialog[open]')||e.ctrlKey||e.altKey||e.metaKey)return;
    if(e.code!=='Space'&&e.code!=='KeyW')return;
    e.preventDefault();
    if(e.repeat)return;
    if(e.code==='Space')humanSplit=true;
    else humanEject=true;
});
field.onlostpointercapture=()=>{drag=null;refresh();};
field.onwheel=e=>{e.preventDefault();const b=field.getBoundingClientRect(),dx=e.clientX-b.left-b.width/2,dy=e.clientY-b.top-b.height/2;
    if(inControl())return;
    const before=cam.zoom;cam.zoom=clamp(before*Math.exp(-e.deltaY*.0018),.55,20);
    if(follow===null){cam.x=clamp(cam.x+dx/viewScale*(1-before/cam.zoom),world.border.minx,world.border.maxx);cam.y=clamp(cam.y+dy/viewScale*(1-before/cam.zoom),world.border.miny,world.border.maxy);}
    refresh();
};
preview();history();log('赛场就绪 · 可加入选手或直接开始系列赛');draw();
