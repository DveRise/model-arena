const colors = ['#ff925b','#66d9c0','#a8a1ff','#ffd269','#8ac7ff','#ff9dbb','#c2e889','#ebaaf0','#e0af87','#85dadf','#f2b4a9','#d3df94'];
const types = ['player','food','virus','ejected'];
const clamp = (v,lo,hi) => Math.min(Math.max(v,lo),hi);
const mass = player => player.cells.reduce((sum,c)=>sum+c._mass,0);
function seeded(seed) {
    return () => {
        seed = (seed + 0x6D2B79F5) >>> 0;
        let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
        t ^= t + Math.imul(t ^ t >>> 7, 61 | t);
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}
class Match extends Physics {
    constructor(roster,settings,round,seed) {
        super();
        this.random = seeded(seed);
        this.config = {...defaults};
        this.mode = {decayMod:1,onCellAdd(){},onCellRemove(){}};
        this.nodes=[]; this.nodesPlayer=[]; this.nodesFood=[]; this.nodesVirus=[];
        this.nodesEjected=[]; this.movingNodes=[]; this.ticks=0; this.lastNodeId=1;
        this.settings=settings; this.round=round;
        this.setBorder(settings.w,settings.h);
        this.quadTree = new QuadNode(this.border);
        // Allocate by physical spawn slot to rotate engine update order as well.
        this.players = Array(roster.length);
        for (let slot=0;slot<roster.length;slot++) {
            const i=(slot-round%roster.length+roster.length)%roster.length;
            const angle=2*Math.PI*slot/roster.length-Math.PI/2;
            const pos=new Vec2(Math.cos(angle)*settings.w*.32,Math.sin(angle)*settings.h*.32);
            const p={index:i,slot,entry:roster[i],cells:[],mouse:pos.clone(),socket:{isConnected:true},
                color:colors[i%colors.length],out:null,lastEject:null,status:'发育中'};
            this.players[i]=p;
            this.addNode(new PlayerCell(this,p,pos,this.config.playerStartSize));
        }
        const area=settings.w*settings.h;
        this.spawnCells(clamp(Math.round(area/4000000),1,65),clamp(Math.round(area/46000),45,3200));
    }
    getRandomColor() { return ['#79c9a2','#e8be77','#989fc7','#6eb7c5'][Math.floor(this.random()*4)]; }
    describe(c) {return {id:c.nodeId,type:types[c.type],owner:c.owner?.index??null,x:c.position.x,y:c.position.y,radius:c.radius,mass:c._mass};}
    playerView(p) {
        const cells=p.cells;
        const x=cells.reduce((s,c)=>s+c.position.x,0)/cells.length;
        const y=cells.reduce((s,c)=>s+c.position.y,0)/cells.length;
        const scale=Math.max(this.config.serverMinScale,Math.pow(Math.min(64/cells.reduce((s,c)=>s+c.radius,0),1),.4));
        const dx=(this.config.serverViewBaseX+100)/scale/2, dy=(this.config.serverViewBaseY+100)/scale/2;
        return new Quad(x-dx,y-dy,x+dx,y+dy);
    }
    observation(p) {
        const view=this.playerView(p);
        const b=this.border;
        return {version:1,self:p.index,tick:this.ticks,time:this.ticks/25,allowRespawn:!!this.settings.allowRespawn,
            remaining:this.settings.seconds ? Math.max(0,this.settings.seconds-this.ticks/25) : null,
            bounds:{minX:b.minx,maxX:b.maxx,minY:b.miny,maxY:b.maxy},
            cells:p.cells.map(c=>this.describe(c)),
            visible:this.quadTree.allOverlapped(view).filter(c=>c.owner!==p).map(c=>this.describe(c))};
    }
    apply(p,a) {
        const b=this.border;
        p.mouse.x=clamp(a.x,b.minx,b.maxx); p.mouse.y=clamp(a.y,b.miny,b.maxy);
        const n=p.cells.length;
        if(a.split) this.splitCells(p);
        if(a.eject) this.ejectMass(p);
        if(p.cells.length>n) p.status='分裂';
    }
    retire(p,reason) {
        for(const c of [...p.cells]) this.removeNode(c);
        p.status=reason; p.out=this.ticks;
    }
    advance() {
        this.step();
        for(const p of this.players){
            if(p.cells.length || p.out!==null)continue;
            if(this.settings.allowRespawn){
                this.respawn(p);
            }else{
                p.out=this.ticks;
                p.status='已淘汰';
            }
        }
    }
    respawn(p){
        const radius=this.config.playerStartSize,b=this.border;
        const hazards=[...this.nodesPlayer,...this.nodesVirus];
        let best=null,bestDistance=-Infinity;
        for(let i=0;i<16;i++){
            const pos=this.randomPos();
            pos.x=clamp(pos.x,b.minx+radius,b.maxx-radius);
            pos.y=clamp(pos.y,b.miny+radius,b.maxy-radius);
            let distance=Infinity;
            for(const cell of hazards){
                distance=Math.min(distance,Math.hypot(pos.x-cell.position.x,pos.y-cell.position.y)-cell.radius);
            }
            if(distance>bestDistance){best=pos;bestDistance=distance;}
        }
        this.addNode(new PlayerCell(this,p,best,radius));
        p.mouse.assign(best);p.lastEject=null;p.lastRespawn=this.ticks;p.status='发育中';
    }
    results() {
        const rows=this.players.map(p=>({index:p.index,name:p.entry.name,alive:p.out===null,out:p.out,mass:Math.round(mass(p)*100)/100,slot:p.slot}));
        const cmp=(a,b)=>Number(b.alive)-Number(a.alive)||(a.alive?b.mass-a.mass:b.out-a.out);
        rows.sort(cmp);
        for(let i=0;i<rows.length;i++) {
            rows[i].rank=i && cmp(rows[i-1],rows[i])===0 ? rows[i-1].rank : i+1;
            rows[i].points=rows.length-rows[i].rank;
        }
        return rows;
    }
}
const runnerURL=URL.createObjectURL(new Blob([document.getElementById('workerSource').textContent],{type:'application/javascript'}));
class Controller {
    constructor(){this.worker=new Worker(runnerURL);}
    request(data) {
        return new Promise((resolve,reject)=>{
            const fail=msg=>{clearTimeout(timer);this.close();reject(Error(msg));};
            const timer=setTimeout(()=>fail('运行超时'),data.init!==undefined?12000:1500);
            this.worker.onerror=()=>fail('策略引擎启动失败');
            this.worker.onmessage=({data:r})=>{clearTimeout(timer);if(r.ok)resolve(r.action);else fail(r.error);};
            this.worker.postMessage(data);
        });
    }
    close(){this.worker.terminate();}
}
