// 球场 · 模型策略竞技场 —— 综合型参赛策略
//
// 打法概述
//   1) 食物效率优先：按 质量/距离 选目标，避开强敌嘴边和会被对手抢先的食物，
//      靠滚雪球把体型做大（体型越大扫过的面积越大，吃得越快）。
//   2) 生存优先：对“能直接吃我”和“分裂突进后仍能吃我”的对手分别计算安全距离，
//      被威胁时用 16 方向评分逃跑，同时避开边界、病毒和多目标包围。
//   3) 安全时吃病毒：病毒能立刻 +100 左右质量并把球炸成多个小球，短时间采集更快；
//      只在周围没有可见对手时做，质量到 700 后不再为此冒险。
//   4) 机会主义猎杀：只有目标孤立、我分裂后仍明显大于它（半径约 1.68 倍）、
//      突进路线没有病毒且附近没有第三方时，才分裂击杀；平时只补刀眼前的小球。
//   5) 临结算：优先保住质量排名，不做无谓冒险；最后二十几秒能安全吃病毒就吃。
//
// 每 0.2 游戏秒决策一次，单次只做简单几何运算；所有跨帧状态放在 memory 里。

const P = {
    foodW: 100, foodC: 80,          // 食物评分：质量 * foodW / (距离 + foodC)
    riskNear: 280, riskFar: 560,    // 强敌附近食物的风险衰减半径
    virusSafe: 115, virusPad: 130,  // 半径超过 115 才可能吃到病毒
    lead: 0.3,                      // 分裂预判提前量（秒）
    splitRatio: 1.68,               // 分裂后小球仍能吃目标所需的最小半径比
    splitMinR: 60,                  // 游戏允许分裂的最小半径
    splitPad: 45,                   // 突进距离余量
    fightSafe: 800,                 // 战场周围不能有能吃掉我半个球的第三者
    chaseRange: 230,                // 不分裂时顺手吃球的距离
    hunt: 1,
    needScale: 1,                   // 威胁半径整体缩放（调参用）
    virusFarm: 1,
    virusFarmR: 1200,               // 为吃病毒最多绕行多远
    virusFarmMass: 700,             // 超过该质量后不再主动吃病毒
    virusFarmSafe: 1400,            // 吃病毒时要求最近对手的最小距离
    virusEndGame: 25,               // 剩余时间小于该值时无视质量上限吃病毒
    edgePen: 0.9,                   // 贴边食物的轻微折扣（避免长期贴墙）
    enemyNear: 1300,                // 附近有对手时更谨慎地绕开病毒路线
    closeThreat: 1,
    contest: 1,
    virusPath: 1,
};

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

function dist(ax, ay, bx, by) {
    const dx = ax - bx, dy = ay - by;
    return Math.sqrt(dx * dx + dy * dy);
}

function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-6) return dist(px, py, ax, ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / l2;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return dist(px, py, ax + t * dx, ay + t * dy);
}

function virusBlocked(ax, ay, bx, by, rad, viruses) {
    if (rad <= P.virusSafe) return false;
    for (let i = 0; i < viruses.length; i++) {
        const v = viruses[i];
        if (segDist(v.x, v.y, ax, ay, bx, by) < v.radius + rad + 30) return true;
    }
    return false;
}

function decide(state, memory) {
    const B = state.bounds;
    const cells = state.cells;
    const tick = state.tick;
    const nc = cells.length;
    let cx = 0, cy = 0, total = 0, maxR = 0, minR = 1e9;
    for (let i = 0; i < nc; i++) {
        const c = cells[i];
        cx += c.x; cy += c.y; total += c.mass;
        if (c.radius > maxR) maxR = c.radius;
        if (c.radius < minR) minR = c.radius;
    }
    cx /= nc; cy /= nc;

    if (!memory.ready) {
        memory.ready = true;
        memory.tracks = Object.create(null);
        memory.attack = null;
        memory.splits = 0;
    }

    const enemies = [], viruses = [], foods = [];
    const vis = state.visible;
    for (let i = 0; i < vis.length; i++) {
        const o = vis[i];
        if (o.type === 'player') enemies.push(o);
        else if (o.type === 'virus') viruses.push(o);
        else foods.push(o);
    }

    // 敌方轨迹估计（只用于分裂预判）
    const tracks = memory.tracks;
    for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const t = tracks[e.id];
        if (t === undefined) {
            tracks[e.id] = { x: e.x, y: e.y, tick: tick, vx: 0, vy: 0 };
        } else {
            const dt = (tick - t.tick) / 25;
            if (dt > 0.05) {
                const vx = (e.x - t.x) / dt, vy = (e.y - t.y) / dt;
                t.vx = t.vx * 0.55 + vx * 0.45;
                t.vy = t.vy * 0.55 + vy * 0.45;
            }
            t.x = e.x; t.y = e.y; t.tick = tick;
        }
    }
    for (const id in tracks) if (tick - tracks[id].tick > 400) delete tracks[id];

    // 每个 owner 只取“最大”和“离我最近”两个代表；对手分身再多也不会放大复杂度
    const repBig = Object.create(null), repNear = Object.create(null), repNearD = Object.create(null);
    for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const d = dist(e.x, e.y, cx, cy);
        const o = e.owner;
        if (repBig[o] === undefined || e.radius > repBig[o].radius) repBig[o] = e;
        if (repNear[o] === undefined || d < repNearD[o]) { repNear[o] = e; repNearD[o] = d; }
    }
    const reps = [];
    for (const o in repBig) {
        reps.push(repBig[o]);
        if (repNear[o].id !== repBig[o].id) reps.push(repNear[o]);
    }

    const nearViruses = [];
    for (let i = 0; i < viruses.length; i++) {
        const v = viruses[i];
        if (dist(v.x, v.y, cx, cy) < 2600) nearViruses.push(v);
    }

    // 威胁半径：
    //   对手半径 >= 1.626×我 → 它分裂后的小球仍能吃我，需要提前拉开约 535 的突进距离
    //   对手半径 >= 1.15×我  → 贴身就能吃我
    //   对手半径 >= 1.05×我  → 体型相当，贴在一起时它再吃几口就能吃我
    const threats = [];
    for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        let nearest = 1e9;
        for (let j = 0; j < nc; j++) {
            const d = dist(e.x, e.y, cells[j].x, cells[j].y);
            if (d < nearest) nearest = d;
        }
        let need = -1;
        if (e.radius >= 1.626 * maxR) {
            need = 535 + 0.707 * e.radius - maxR / 3 + 55;
        } else if (e.radius >= 1.15 * maxR) {
            need = e.radius + 140;
        } else if (P.closeThreat && e.radius >= 1.05 * maxR) {
            need = e.radius + 160;
        } else if (e.radius >= 1.15 * minR) {
            need = e.radius + 120;
        }
        if (need > 0) need *= P.needScale;
        if (need > 0 && nearest < need) threats.push({ x: e.x, y: e.y, need: need });
    }

    // ---------- 1. 逃命：16 个方向里选一个让所有威胁都尽量远的方向 ----------
    if (threats.length) {
        const step = clamp(maxR * 2.2 + 200, 320, 900);
        const loX = B.minX + maxR + 10, hiX = B.maxX - maxR - 10;
        const loY = B.minY + maxR + 10, hiY = B.maxY - maxR - 10;
        let bx = cx, by = cy, bs = -1e9;
        for (let i = 0; i < 16; i++) {
            const a = i * Math.PI / 8;
            let px = cx + Math.cos(a) * step;
            let py = cy + Math.sin(a) * step;
            let out = 0;
            if (px < loX) { out += loX - px; px = loX; }
            else if (px > hiX) { out += px - hiX; px = hiX; }
            if (py < loY) { out += loY - py; py = loY; }
            else if (py > hiY) { out += py - hiY; py = hiY; }
            let worst = 9, sum = 0;
            for (let k = 0; k < threats.length; k++) {
                const t = threats[k];
                let r = dist(px, py, t.x, t.y) / t.need;
                if (r > 3) r = 3;
                if (r < worst) worst = r;
                sum += r;
            }
            let s = worst * 2 + sum / threats.length;
            s -= out * 0.012;
            if (maxR > P.virusSafe) {
                for (let v = 0; v < nearViruses.length; v++) {
                    const vv = nearViruses[v];
                    if (dist(px, py, vv.x, vv.y) < maxR + vv.radius + 80) { s -= 0.6; break; }
                }
            }
            if (s > bs) { bs = s; bx = px; by = py; }
        }
        return { x: bx, y: by };
    }

    // ---------- 2. 机会性分裂击杀 ----------
    if (P.hunt && nc === 1 && maxR >= P.splitMinR) {
        let tgt = null, tx = 0, ty = 0, ts = -1e9;
        for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i];
            if (maxR < P.splitRatio * e.radius) continue;
            const tr = tracks[e.id];
            let ax = e.x + (tr ? tr.vx * P.lead : 0);
            let ay = e.y + (tr ? tr.vy * P.lead : 0);
            ax = clamp(ax, B.minX + e.radius, B.maxX - e.radius);
            ay = clamp(ay, B.minY + e.radius, B.maxY - e.radius);
            const dp = dist(cx, cy, ax, ay);
            if (dp < maxR) continue;
            // 分裂后新球中心约前进 535，能覆盖到目标才算有把握
            const reach = 535 + 0.707 * maxR - e.radius / 3 - P.splitPad;
            if (dp > reach) continue;
            const halfR = 0.707 * maxR;
            let safe = true;
            for (let j = 0; j < reps.length && safe; j++) {
                const o = reps[j];
                if (o.id === e.id) continue;
                if (o.radius >= 1.15 * halfR &&
                    (dist(o.x, o.y, e.x, e.y) < P.fightSafe || dist(o.x, o.y, cx, cy) < P.fightSafe)) safe = false;
            }
            if (!safe) continue;
            if (virusBlocked(cx, cy, ax, ay, halfR, viruses)) continue;
            const sc = e.mass * 3 - dp * 0.15;
            if (sc > ts) { ts = sc; tgt = e; tx = ax; ty = ay; }
        }
        if (tgt) {
            memory.splits++;
            memory.attack = { x: tx, y: ty, tick: tick };
            return { x: tx, y: ty, split: true };
        }
    }

    // 顺手补刀：面前有明显更小的球就直接压上去（不分裂）
    let chase = null, cd = 1e9;
    for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        if (maxR < 1.15 * e.radius) continue;
        const d = dist(cx, cy, e.x, e.y);
        if (d < P.chaseRange && d < cd) { cd = d; chase = e; }
    }
    if (chase) {
        const tr = tracks[chase.id];
        return { x: clamp(chase.x + (tr ? tr.vx * 0.2 : 0), B.minX, B.maxX),
            y: clamp(chase.y + (tr ? tr.vy * 0.2 : 0), B.minY, B.maxY) };
    }

    // 分裂后继续朝落点压一小会儿，让新球把目标吃干净
    if (memory.attack) {
        if (tick - memory.attack.tick > 30 || dist(cx, cy, memory.attack.x, memory.attack.y) < 70) {
            memory.attack = null;
        } else if (nc > 1) {
            return { x: memory.attack.x, y: memory.attack.y };
        }
    }

    // ---------- 3. 安全时吃病毒：+100 左右质量，并炸成多球短期加速发育 ----------
    if (P.virusFarm && nc === 1 && maxR >= 118) {
        const wantVirus = total < P.virusFarmMass ||
            (state.remaining !== null && state.remaining < P.virusEndGame);
        let bestV = null, bd = 1e9;
        if (wantVirus) {
            for (let i = 0; i < viruses.length; i++) {
                const v = viruses[i];
                const d = dist(cx, cy, v.x, v.y);
                if (d > P.virusFarmR || d >= bd) continue;
                let safe = true;
                for (let j = 0; j < enemies.length && safe; j++) {
                    const e = enemies[j];
                    if (dist(e.x, e.y, v.x, v.y) < P.virusFarmSafe ||
                        dist(e.x, e.y, cx, cy) < P.virusFarmSafe) safe = false;
                }
                if (!safe) continue;
                bestV = v; bd = d;
            }
        }
        if (bestV) return { x: bestV.x, y: bestV.y };
    }

    // ---------- 4. 吃食物 ----------
    const preds = [];
    for (let i = 0; i < reps.length; i++) {
        const e = reps[i];
        if (e.radius >= 1.15 * minR && dist(e.x, e.y, cx, cy) <= 1500) preds.push(e);
    }
    let enemyNear = false;
    for (let i = 0; i < reps.length; i++) {
        if (dist(reps[i].x, reps[i].y, cx, cy) < P.enemyNear) { enemyNear = true; break; }
    }
    const avoidVirusPath = P.virusPath && (nc > 1 || enemyNear) && maxR > P.virusSafe;
    const scanR = Math.max(1600, maxR * 2.5);
    let best = null, bs = -1e9;
    for (let i = 0; i < foods.length; i++) {
        const f = foods[i];
        const d = dist(f.x, f.y, cx, cy);
        if (d > scanR) continue;
        let s = f.mass * P.foodW / (d + P.foodC);
        // 强敌嘴边的食物不吃，避免自己送上门
        for (let k = 0; k < preds.length; k++) {
            const e = preds[k];
            const df = dist(f.x, f.y, e.x, e.y);
            if (df < e.radius + P.riskNear) { s *= 0.15; break; }
            if (df < e.radius + P.riskFar) s *= 0.65;
        }
        // 对手比我先到的食物不去抢，避免和体型相当的球贴在一起
        if (P.contest) {
            for (let k = 0; k < reps.length; k++) {
                const e = reps[k];
                if (e.radius < 0.9 * maxR) continue;
                if (dist(e.x, e.y, cx, cy) > 1500) continue;
                const df = dist(f.x, f.y, e.x, e.y);
                if (df < d + 80 && df < e.radius + 300) { s *= 0.45; break; }
            }
        }
        // 附近有对手时，别让取食路线穿过病毒（会被炸成多块）
        if (avoidVirusPath) {
            for (let v = 0; v < nearViruses.length; v++) {
                const vv = nearViruses[v];
                if (segDist(vv.x, vv.y, cx, cy, f.x, f.y) < vv.radius + maxR + 35) { s *= 0.12; break; }
            }
        }
        const edge = Math.min(f.x - B.minX, B.maxX - f.x, f.y - B.minY, B.maxY - f.y);
        if (edge < maxR + 90) s *= P.edgePen;
        if (s > bs) { bs = s; best = f; }
    }
    if (best) return { x: best.x, y: best.y };

    // 兜底：视野里没有食物时绕圈找
    const a = (state.self + 1) * 1.7 + state.time * 0.23;
    return { x: clamp(cx + Math.cos(a) * 600, B.minX, B.maxX),
        y: clamp(cy + Math.sin(a) * 600, B.minY, B.maxY) };
}
