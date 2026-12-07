// 青禾 · 稳健型
function decide(state, memory) {
    const me = state.cells.reduce((a,b) => a.mass > b.mass ? a : b);
    const distance = p => Math.hypot(p.x-me.x, p.y-me.y);
    const nearest = list => list.reduce((a,b) => !a || distance(b)<distance(a) ? b : a, null);
    const rivals = state.visible.filter(p => p.type === 'player');
    const hazard = nearest(state.visible.filter(p =>
        (p.type === 'player' && p.radius > me.radius * 1.15) ||
        (p.type === 'virus' && me.radius > p.radius * 1.12)));
    if (hazard && distance(hazard) < hazard.radius + me.radius + 210) {
        const dx = me.x - hazard.x, dy = me.y - hazard.y;
        // Steer tangentially along a wall when directly fleeing would hit it.
        const b = state.bounds;
        let x = me.x + dx*5, y = me.y + dy*5;
        if (x < b.minX+60 || x > b.maxX-60) y += (dy>=0?1:-1)*450;
        if (y < b.minY+60 || y > b.maxY-60) x += (dx>=0?1:-1)*450;
        return {x,y};
    }
    const prey = nearest(rivals.filter(p => me.radius > p.radius * 0.95 * 2));
    if (prey && distance(prey) < 430) {
        memory.last = {x:prey.x,y:prey.y,time:state.time};
        return {x:prey.x,y:prey.y,split:me.radius>=60 && me.radius>prey.radius*2.5 &&
            distance(prey)<230 && state.cells.length<4};
    }
    if (memory.last && state.time-memory.last.time < 0 && distance(memory.last)>50)
        return {x:memory.last.x,y:memory.last.y};
    // Prefer safe feeding areas with room to turn. Reconsider as rivals move.
    const foods = state.visible.filter(p => p.type==='food' || p.type==='ejected');
    let food = null, best = -Infinity;
    for (const pellet of foods) {
        const danger = rivals.some(r => r.radius > me.radius &&
            Math.hypot(pellet.x-r.x, pellet.y-r.y) < r.radius+260);
        const edge = Math.min(pellet.x-state.bounds.minX, state.bounds.maxX-pellet.x,
            pellet.y-state.bounds.minY, state.bounds.maxY-pellet.y);
        const score = pellet.mass*12 - distance(pellet) - (danger?550:0) - Math.max(0,140-edge);
        if (score>best) { best=score; food=pellet; }
    }
    if (food) return {x:food.x,y:food.y};
    const a = state.time*.32 + state.self*2;
    return {x:me.x+500*Math.cos(a),y:me.y+500*Math.sin(a)};
}
