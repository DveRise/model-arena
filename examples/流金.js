// 流金 · 追踪型
function decide(state, memory) {
    const me = state.cells.reduce((a,b) => a.mass > b.mass ? a : b);
    const distance = p => Math.hypot(p.x-me.x, p.y-me.y);
    const nearest = list => list.reduce((a,b) => !a || distance(b)<distance(a) ? b : a, null);
    const rivals = state.visible.filter(p => p.type === 'player');
    const hazard = nearest(state.visible.filter(p =>
        (p.type === 'player' && p.radius > me.radius * 0.99) ||
        (p.type === 'virus' && me.radius > p.radius * 1.12)));
    if (hazard && distance(hazard) < hazard.radius + me.radius + 110) {
        const dx = me.x - hazard.x, dy = me.y - hazard.y;
        // Steer tangentially along a wall when directly fleeing would hit it.
        const b = state.bounds;
        let x = me.x + dx*5, y = me.y + dy*5;
        if (x < b.minX+60 || x > b.maxX-60) y += (dy>=0?1:-1)*450;
        if (y < b.minY+60 || y > b.maxY-60) x += (dx>=0?1:-1)*450;
        return {x,y};
    }
    const prey = nearest(rivals.filter(p => me.radius > p.radius * 0.72 * 2));
    if (prey && distance(prey) < 630) {
        memory.last = {x:prey.x,y:prey.y,time:state.time};
        return {x:prey.x,y:prey.y,split:me.radius>=60 && me.radius>prey.radius*1.85 &&
            distance(prey)<430 && state.cells.length<4};
    }
    if (memory.last && state.time-memory.last.time < 3 && distance(memory.last)>50)
        return {x:memory.last.x,y:memory.last.y};
    const food = nearest(state.visible.filter(p=>p.type==='food' || p.type==='ejected'));
    if (food) return {x:food.x,y:food.y};
    const a = state.time*.32 + state.self*2;
    return {x:me.x+500*Math.cos(a),y:me.y+500*Math.sin(a)};
}
