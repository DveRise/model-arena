// Codex | 折线
// All distances are arena units. Enemy velocities below are units per physics tick.
function decide(state, memory) {
    const cells = state.cells;
    const b = state.bounds;
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
    const dist = (x, y) => Math.sqrt(x * x + y * y);
    const speed = r => 88 * Math.pow(r, -0.45);
    const byMass = cells.slice().sort((a, b) => b.mass - a.mass);
    const main = byMass[0];
    const total = cells.reduce((s, c) => s + c.mass, 0);
    const enemies = [], viruses = [], snacks = [];
    const sightings = memory.sightings || {};
    const next = {};
    const diet = [];
    const unit = 180;
    const patches = Object.create(null);
    const patchKey = (x, y) => Math.floor(x / unit) + ',' + Math.floor(y / unit);

    for (const p of state.visible) {
        if (p.type === 'player') {
            const old = sightings[p.id];
            const dt = old ? Math.max(1, state.tick - old.tick) : 1;
            const vx = old ? (p.x - old.x) / dt : 0;
            const vy = old ? (p.y - old.y) / dt : 0;
            next[p.id] = {x:p.x, y:p.y, tick:state.tick, radius:p.radius, vx, vy};
            enemies.push({p, vx, vy});
        } else if (p.type === 'virus') {
            viruses.push(p);
        } else if (p.type === 'food' || p.type === 'ejected') {
            diet.push(p);
            const key = patchKey(p.x, p.y);
            patches[key] = (patches[key] || 0) + p.mass;
        }
    }
    // Briefly remember predators that just crossed the edge of vision.
    for (const id in sightings) {
        const old = sightings[id], age = state.tick - old.tick;
        if (!next[id] && age <= 45 && old.radius > main.radius * 0.85) {
            next[id] = old;
            enemies.push({p:{x:old.x + old.vx * Math.min(age, 8),
                y:old.y + old.vy * Math.min(age, 8), radius:old.radius},
                vx:0, vy:0, ghost:true});
        }
    }
    memory.sightings = next;
    const risks = [];
    function dangerRadius(r, own) {
        return r - own / 3 + (r >= 59.16 && r > own * 1.63 ? 705 : 0);
    }
    // Preserve risk information for outlying fragments, including the rear of the group.
    for (const c of cells) {
        const local = [];
        for (const e of enemies) {
            if (e.p.radius < c.radius * 1.138) continue;
            const reach = dangerRadius(e.p.radius, c.radius);
            const gap = dist(c.x - e.p.x, c.y - e.p.y) - reach;
            if (gap < 720) local.push({c, e, reach, gap, speed:speed(c.radius)});
        }
        local.sort((a, b) => a.gap - b.gap);
        risks.push(...local.slice(0, 3));
    }
    const routeHazards = viruses.filter(v => main.radius >= 1.14 * v.radius &&
        cells.length < 16 && enemies.some(e => e.p.radius > main.radius * 0.39 &&
        dist(v.x - e.p.x, v.y - e.p.y) < 1350));

    // Rank edible objects by time to contact, their own value and nearby follow-up food.
    // Use a bounded shortlist so path evaluation stays cheap on dense maps.
    for (const p of diet) {
        if (main.radius < p.radius * 1.15) continue;
        const dx = p.x - main.x, dy = p.y - main.y;
        const d = dist(dx, dy);
        const area = patches[patchKey(p.x, p.y)];
        const value = 155 * (0.65 + Math.sqrt(p.mass)) *
            (1 + 0.1 * Math.min(12, Math.sqrt(area))) /
            (45 + Math.max(0, d - main.radius + p.radius / 3));
        const gain = value * (memory.goal === p.id ? 1.1 : 1);
        if (snacks.length === 8 && gain <= snacks[7].gain) continue;
        const candidate = {x:p.x, y:p.y, gain, id:p.id};
        let j = snacks.length;
        while (j && snacks[j - 1].gain < gain) j--;
        snacks.splice(j, 0, candidate);
        if (snacks.length > 8) snacks.pop();
    }
    const candidates = snacks;
    const patrol = memory.patrol || {};
    if (patrol.x === undefined || state.tick >= patrol.until ||
        dist(main.x - patrol.x, main.y - patrol.y) < 125) {
        // Choose an interior waypoint roughly across the arena; vary the sweep each time.
        const a = (patrol.angle === undefined ?
            Math.atan2(-(main.y - (b.minY+b.maxY)/2), -(main.x - (b.minX+b.maxX)/2)) :
            patrol.angle + 2.39996);
        memory.patrol = {x:(b.minX+b.maxX)/2 + Math.cos(a)*(b.maxX-b.minX)*0.39,
            y:(b.minY+b.maxY)/2 + Math.sin(a)*(b.maxY-b.minY)*0.39,
            angle:a, until:state.tick + 350};
    }
    candidates.push({x:memory.patrol.x, y:memory.patrol.y, gain:0.12});
    if (risks.length || routeHazards.length) {
        for (let i = 0; i < 20; i++) {
            const a = i * Math.PI / 10;
            candidates.push({x:main.x + 800*Math.cos(a), y:main.y + 800*Math.sin(a), gain:0});
        }
    }
    for (const v of viruses) {
        if (main.radius > v.radius * 1.158 && !routeHazards.includes(v)) {
            const d = dist(v.x-main.x, v.y-main.y);
            candidates.push({x:v.x, y:v.y, gain:2200/(100+d), id:v.id});
        }
    }
    let shot = null;
    for (const e of enemies) {
        if (e.ghost) continue;
        const p = e.p, d = dist(p.x-main.x, p.y-main.y);
        if (main.radius < p.radius * 1.158) continue;
        const edge = Math.min(p.x-b.minX, b.maxX-p.x, p.y-b.minY, b.maxY-p.y);
        const close = Math.max(0, d-main.radius+p.radius/3);
        const gain = 110 * Math.sqrt(p.mass) / (32 + close) *
            (close < 170 || edge < 140 ? 2.2 : 0.62);
        candidates.push({x:p.x+e.vx*5, y:p.y+e.vy*5, gain, id:p.id});

        if (cells.length > 4 || main.radius < 59.161 || state.tick < (memory.nextShot || 0) ||
            main.radius < p.radius*1.68 || p.mass < total*0.045 || d < main.radius*0.85 ||
            d > 815 + main.radius*0.7) continue;
        // Estimate the first intercept using the game's decaying boost and ordinary movement.
        const child = main.radius / Math.sqrt(2), stride = speed(child);
        let boost = 780*Math.pow(child, 0.0122), travel = 0, aim = null;
        for (let t = 1; t <= 21; t++) {
            travel += boost/9 + stride;
            boost *= 8/9;
            const x = clamp(p.x + e.vx*t, b.minX, b.maxX);
            const y = clamp(p.y + e.vy*t, b.minY, b.maxY);
            if (dist(x-main.x, y-main.y) <= travel + child - p.radius/3) {
                if (t <= 15 || (edge < 100 && t <= 19)) aim = {x,y,t};
                break;
            }
        }
        if (!aim) continue;
        const dx = aim.x-main.x, dy = aim.y-main.y, len = dist(dx,dy) || 1;
        // The launched half can overshoot. Check the corridor beyond the intercept too.
        const endX = clamp(main.x+dx/len*805,b.minX,b.maxX);
        const endY = clamp(main.y+dy/len*805,b.minY,b.maxY);
        function corridor(p) {
            const ax=endX-main.x, ay=endY-main.y;
            const k=clamp(((p.x-main.x)*ax+(p.y-main.y)*ay)/(ax*ax+ay*ay || 1),0,1);
            return dist(p.x-main.x-k*ax,p.y-main.y-k*ay);
        }
        if (viruses.some(v => child >= v.radius*1.15 && corridor(v) < child+30)) continue;
        if (enemies.some(o => o !== e && o.p.radius > child*1.12 &&
            corridor(o.p) < dangerRadius(o.p.radius,child)+220)) continue;
        if (risks.some(r => r.gap < 300 && r.c.mass >= total*0.1)) continue;
        const score = p.mass / (5 + aim.t);
        if (!shot || score > shot.score) shot = {x:aim.x, y:aim.y, score};
    }
    if (shot) {
        memory.nextShot = state.tick + 35;
        return {x:shot.x, y:shot.y, split:true, eject:false};
    }
    function cost(x, y) {
        let loss = 0;
        for (const r of risks) {
            const c = r.c, p = r.e.p;
            const dx = x-c.x, dy = y-c.y, d = dist(dx,dy) || 1;
            const step = Math.min(d, r.speed*22);
            const fx = c.x + dx/d*step, fy = c.y + dy/d*step;
            const gap = dist(fx-p.x-r.e.vx*5, fy-p.y-r.e.vy*5)-r.reach;
            const pressure = clamp((540-Math.min(gap,r.gap))/430,0,2);
            loss += pressure * (r.gap-gap)/15 * Math.sqrt(c.mass/total);
            if (pressure > 0.5) {
                const mx = Math.min(fx-b.minX,b.maxX-fx);
                const my = Math.min(fy-b.minY,b.maxY-fy);
                loss += pressure*(Math.max(0,160-mx)+Math.max(0,160-my))/75*c.mass/total;
            }
        }
        for (const v of routeHazards) {
            const dx=x-main.x, dy=y-main.y, d=dist(dx,dy) || 1;
            const s=clamp(((v.x-main.x)*dx+(v.y-main.y)*dy)/d,0,Math.min(d,360));
            const gap=dist(main.x+s*dx/d-v.x,main.y+s*dy/d-v.y);
            loss += Math.max(0,main.radius+38-gap)/8;
        }
        return loss;
    }
    let best = null, high = -Infinity;
    for (const a of candidates) {
        const x = clamp(a.x,b.minX,b.maxX), y = clamp(a.y,b.minY,b.maxY);
        const score = Math.min(a.gain, risks.length ? 5 : 40) - cost(x,y);
        if (score > high) { high=score; best={x,y,id:a.id}; }
    }
    memory.goal = best.id;
    return {x:best.x, y:best.y, split:false, eject:false};
}
