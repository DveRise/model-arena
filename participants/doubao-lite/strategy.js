/* ==========================================================================
 *  球球混战 · 综合型选手  "Grow -> Hunt -> Survive"
 * --------------------------------------------------------------------------
 *  接口 : function decide(state, memory) -> { x, y, split, eject }
 *  依赖 : 无（纯同步、单文件、无 import/export/require、无第三方库、无异步）
 *
 *  战术要点
 *  1) 逐分身威胁模型：分裂之后每个小球都可能被吃，威胁按"每一个分身"判定，
 *     而不是只看最大的那颗球。
 *  2) 轨迹记忆 + 速度预判：每个对手的位置/速度存进 memory，追杀和逃跑都打提前量。
 *  3) 16 向逃逸扫描：选一个"离所有威胁最远、又不撞墙"的方向，避免被逼进死角。
 *  4) 分裂击杀：只在"裂开之后每一半仍然比猎物大 1.16 倍"，且"周围没有更大对手"
 *     时才出手，避免为了小猎物把大球变成两颗中球。
 *  5) 病毒：自己够大（吃得下病毒）时病毒等于炸弹，主动绕开；还小的时候无视。
 *  6) 残局收力：最后 15 秒不再主动分裂，优先守住已有质量（结算按总质量排名）。
 * ========================================================================== */

function _hyp(x, y) { return Math.sqrt(x * x + y * y); }
function _clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

function decide(state, memory) {
    try {
        if (!memory) memory = {};
        return _run(state, memory);
    } catch (err) {
        var c0 = (state && state.cells && state.cells[0]) || { x: 0, y: 0 };
        return { x: c0.x, y: c0.y, split: false, eject: false };
    }
}

function _run(state, memory) {

    /* ---------------- 参数 ---------------- */
    var SPLIT_MIN_R    = 59.3;   // 可分裂的最小半径（质量约 35）
    var EAT_RATIO      = 1.16;   // 吃人所需半径比（规则约 1.15，留一点余量）
    var DANGER_RATIO   = 1.12;   // 判定"对方能吃我"的半径比
    var PANIC          = 0.75;   // 危险度超过此值 -> 全力逃
    var BLEND_START    = 0.18;   // 危险度超过此值 -> 开始混入躲避分量

    /* ---------------- 自身状态 ---------------- */
    var cells = state.cells;
    var tick  = state.tick || 0;
    var b     = state.bounds;
    var minX = b.minX, maxX = b.maxX, minY = b.minY, maxY = b.maxY;
    var W = maxX - minX, H = maxY - minY;
    var diag = _hyp(W, H) || 1000;
    var edge = Math.min(W, H) * 0.09;

    var tm = 0, cx = 0, cy = 0, maxR = 0;
    for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        tm += c.mass;
        cx += c.x * c.mass;
        cy += c.y * c.mass;
        if (c.radius > maxR) maxR = c.radius;
    }
    if (!(tm > 0.001)) tm = 0.001;
    cx /= tm; cy /= tm;

    var totalMass = tm;
    var sR = maxR;                      // 安全判定用的"我的体型"
    var eqR = 10 * Math.sqrt(totalMass); // 合并后的理论半径，仅用于估算视野尺度

    /* ---------------- 记忆 ---------------- */
    if (!memory.init) {
        memory.init = true;
        memory.track = {};
        memory.wander = Math.random() * 6.2832;
        memory.speed = 5;
        memory.splitAt = -999;
        memory.px = cx; memory.py = cy; memory.pt = tick;
    }
    var track = memory.track;

    // 用质心位移粗估自己的帧速度，用于给追/逃做提前量换算
    var dtm = tick - memory.pt;
    if (dtm > 0 && dtm <= 15) {
        var sp = _hyp(cx - memory.px, cy - memory.py) / dtm;
        if (sp > 0.6 && sp < 80) memory.speed = memory.speed * 0.65 + sp * 0.35;
    }
    memory.px = cx; memory.py = cy; memory.pt = tick;

    /* ---------------- 视野分类 ---------------- */
    var vis = state.visible || [];
    var enemies = [], foods = [], viruses = [];
    for (var k = 0; k < vis.length; k++) {
        var o = vis[k];
        if (!o || typeof o.x !== "number" || typeof o.y !== "number") continue;
        if (o.type === "player") {
            if (enemies.length < 220) enemies.push(o);
        } else if (o.type === "virus") {
            viruses.push(o);
        } else if (o.type === "food" || o.type === "ejected") {
            foods.push(o);
        }
    }

    /* ---------------- 对手速度追踪 ---------------- */
    for (var ei = 0; ei < enemies.length; ei++) {
        var e = enemies[ei];
        var pr = track[e.id];
        var vx = 0, vy = 0;
        if (pr) {
            var dtv = tick - pr.t;
            if (dtv > 0 && dtv <= 15) {
                vx = (e.x - pr.x) / dtv;
                vy = (e.y - pr.y) / dtv;
                if (pr.vx !== undefined) {      // 平滑，滤掉瞬移噪声
                    vx = vx * 0.6 + pr.vx * 0.4;
                    vy = vy * 0.6 + pr.vy * 0.4;
                }
            } else if (pr.vx !== undefined) {
                vx = pr.vx; vy = pr.vy;
            }
        }
        track[e.id] = { x: e.x, y: e.y, t: tick, vx: vx, vy: vy };
        e.vx = vx; e.vy = vy;
    }
    if (tick % 25 === 0) {                 // 定期清理陈旧轨迹，防止 memory 膨胀
        var keep = tick - 30;
        for (var tk in track) {
            if (track[tk] && track[tk].t < keep) delete track[tk];
        }
    }

    /* ---------------- 威胁评估（逐分身） ---------------- */
    var threats = [];
    var maxDanger = 0;
    for (var ti = 0; ti < enemies.length; ti++) {
        var en = enemies[ti];
        var dg = 0, refx = 0, refy = 0;
        for (var ci = 0; ci < cells.length; ci++) {
            var mc = cells[ci];
            if (en.radius >= mc.radius * DANGER_RATIO) {   // 它吃得掉我这个分身
                var dx = mc.x - en.x, dy = mc.y - en.y;
                var d = _hyp(dx, dy);
                var gap = d - en.radius - mc.radius;        // 表面间距
                var buf = en.radius * 1.5 + 40;             // 安全缓冲带（含对方分裂冲刺距离）
                if (gap < buf) {
                    var v = (buf - gap) / (buf * 0.6);
                    if (v > dg) { dg = v; refx = dx; refy = dy; }
                }
            }
        }
        if (dg > 0) {
            var dl = _hyp(refx, refy) || 1;
            threats.push({
                x: en.x, y: en.y, r: en.radius,
                vx: en.vx, vy: en.vy,
                w: Math.min(1.7, dg),
                ux: refx / dl, uy: refy / dl            // 指向"远离它"的方向
            });
            if (dg > maxDanger) maxDanger = dg;
        }
    }

    /* ---------------- 危险度采样 ---------------- */
    function dangerAt(x, y) {
        var f = 1;
        for (var a = 0; a < threats.length; a++) {
            var t = threats[a];
            var d = _hyp(x - t.x, y - t.y);
            var safe = t.r + sR * 2.0 + 70;
            if (d < safe) f *= 0.3;
            else if (d < safe * 1.7) f *= 0.78;
        }
        // 病毒：能吃下病毒的时候，病毒就是炸弹
        for (var vv = 0; vv < viruses.length; vv++) {
            var vir = viruses[vv];
            if (sR > vir.radius * 0.85) {
                var dv = _hyp(x - vir.x, y - vir.y);
                if (dv < vir.radius + sR + 45) f *= 0.35;
                else if (dv < (vir.radius + sR) * 2.0) f *= 0.7;
            }
        }
        return f;
    }

    /* ---------------- 障碍集合（供逃逸扫描） ---------------- */
    var obs = [];
    for (var oi = 0; oi < threats.length; oi++) {
        var th = threats[oi];
        obs.push({ x: th.x, y: th.y, r: th.r, vx: th.vx, vy: th.vy, w: th.w });
    }
    for (var vi = 0; vi < viruses.length; vi++) {
        var vr = viruses[vi];
        if (sR > vr.radius * 0.85) {
            obs.push({ x: vr.x, y: vr.y, r: vr.radius + 20, vx: 0, vy: 0, w: 0.85 });
        }
    }

    // 16 向扫描：挑一个离所有障碍最远、又不贴墙的方向
    function escapeDir(look) {
        var bx = 0, by = 0, bs = -1e9;
        for (var q = 0; q < 16; q++) {
            var ang = q * 0.3926991;
            var ux = Math.cos(ang), uy = Math.sin(ang);
            var px = cx + ux * look, py = cy + uy * look;
            var pen = 0;
            if (px < minX + edge) pen += (minX + edge - px);
            else if (px > maxX - edge) pen += (px - maxX + edge);
            if (py < minY + edge) pen += (minY + edge - py);
            else if (py > maxY - edge) pen += (py - maxY + edge);
            px = _clamp(px, minX + edge, maxX - edge);
            py = _clamp(py, minY + edge, maxY - edge);

            var sc = 0;
            for (var w = 0; w < obs.length; w++) {
                var ob = obs[w];
                var ox = ob.x + ob.vx * 10, oy = ob.y + ob.vy * 10;
                var dd = _hyp(px - ox, py - oy) - ob.r;
                if (dd > 0) sc += ob.w * (dd / (dd + 260));
                else sc += ob.w * (dd / 260);
            }
            sc -= pen * 2 / look;
            if (sc > bs) { bs = sc; bx = ux; by = uy; }
        }
        return [bx, by];
    }

    /* ---------------- 分裂击杀判定 ---------------- */
    function splitTarget() {
        if (maxR < SPLIT_MIN_R) return null;
        if (cells.length > 1) return null;               // 还散着，先合并成一团再说
        if (tick - memory.splitAt < 150) return null;    // 刚裂过，等合并计时（约 6 秒）
        var best = null, bestVal = -1;
        for (var i2 = 0; i2 < enemies.length; i2++) {
            var e2 = enemies[i2];
            var cc = null, dmin = 1e9;
            for (var j2 = 0; j2 < cells.length; j2++) {
                var mc2 = cells[j2];
                if (mc2.radius < SPLIT_MIN_R) continue;
                // 裂成两半后，每一半仍要明显大于猎物
                if (mc2.radius * 0.7071 < e2.radius * (EAT_RATIO + 0.05)) continue;
                var dd2 = _hyp(mc2.x - e2.x, mc2.y - e2.y);
                if (dd2 < dmin) { dmin = dd2; cc = mc2; }
            }
            if (!cc) continue;
            // 分裂冲刺可达范围（保守估计约 2.4 个半径，够近才敢裂）
            if (dmin > cc.radius * 2.4 + e2.radius) continue;
            // 只有够肥的猎物才值得为它锁死合并计时
            if (e2.mass < totalMass * 0.12) continue;

            var afterR = cc.radius * 0.7071;
            var safe = true;
            for (var k2 = 0; k2 < enemies.length; k2++) {
                var other = enemies[k2];
                if (other === e2) continue;
                if (other.radius < afterR * DANGER_RATIO) continue;
                if (_hyp(cc.x - other.x, cc.y - other.y) < cc.radius * 3.2 + other.radius) {
                    safe = false; break;
                }
            }
            if (!safe) continue;

            var lead = Math.min(12, dmin / Math.max(2, memory.speed));
            var val = e2.mass / (dmin + 30);
            if (val > bestVal) {
                bestVal = val;
                best = { x: e2.x + e2.vx * lead, y: e2.y + e2.vy * lead };
            }
        }
        return best;
    }

    /* ---------------- 残局判断 ---------------- */
    var hasRemain = typeof state.remaining === "number";
    var lateGame = hasRemain && state.remaining < 15;   // 最后 15 秒：收着打
    var endGame  = hasRemain && state.remaining < 5;    // 最后 5 秒：只求活下来
    var escapeAt = endGame ? PANIC * 0.55 : PANIC;

    /* ---------------- 1. 生死关头：全力逃 ---------------- */
    if (maxDanger > escapeAt) {
        var ed = escapeDir(Math.min(diag * 0.35, eqR * 8 + 220));
        var px2 = _clamp(cx + ed[0] * 1000, minX + edge, maxX - edge);
        var py2 = _clamp(cy + ed[1] * 1000, minY + edge, maxY - edge);
        return { x: px2, y: py2, split: false, eject: false };
    }

    /* ---------------- 2. 分裂击杀 ---------------- */
    if (!lateGame && maxDanger < 0.45) {
        var sk = splitTarget();
        if (sk) {
            var sx = _clamp(sk.x, minX + edge, maxX - edge);
            var sy = _clamp(sk.y, minY + edge, maxY - edge);
            if (isFinite(sx) && isFinite(sy)) {
                memory.splitAt = tick;
                return { x: sx, y: sy, split: true, eject: false };
            }
        }
    }

    /* ---------------- 3. 选目标 ---------------- */
    var bestKind = 0;             // 0=漫游 1=食物 2=猎物
    var bestX = cx, bestY = cy, bestS = -1e9, bestEnemy = null;
    var foodCap = foods.length < 160 ? foods.length : 160;

    // 3a 食物（含吐出的质量）
    for (var fi = 0; fi < foodCap; fi++) {
        var f = foods[fi];
        var dmin2 = _hyp(f.x - cx, f.y - cy);
        for (var fj = 0; fj < cells.length; fj++) {
            var fd = _hyp(cells[fj].x - f.x, cells[fj].y - f.y);
            if (fd < dmin2) dmin2 = fd;
        }
        if (dmin2 > diag * 0.75) continue;

        var val2 = f.mass > 0 ? f.mass : (f.radius > 0 ? f.radius * f.radius / 100 : 1);
        if (f.type === "ejected") val2 *= 1.6;      // 吐出的球质量更大
        var s2 = val2 / (dmin2 + 55);
        s2 *= dangerAt(f.x, f.y);
        if (s2 > bestS) { bestS = s2; bestX = f.x; bestY = f.y; bestKind = 1; }
    }

    // 3b 猎物（最后 5 秒不追人，守住已有质量）
    for (var pi = 0; !endGame && pi < enemies.length; pi++) {
        var pe = enemies[pi];
        var pd = 1e9, pcr = 0;
        for (var pj = 0; pj < cells.length; pj++) {
            var pc = cells[pj];
            if (pc.radius >= pe.radius * EAT_RATIO + 2) {
                var pd2 = _hyp(pc.x - pe.x, pc.y - pe.y);
                if (pd2 < pd) { pd = pd2; pcr = pc.radius; }
            }
        }
        if (pd > 1e8) continue;
        if (pd > diag * 0.45) continue;

        var gain = pe.mass + 0.3;
        var ps = gain * 0.85 / (pd + 90);
        ps *= 0.5 + 0.5 * dangerAt(pe.x, pe.y);
        // 追不上的长距离冲刺打折（小个子比我快，追久了是纯亏）
        if (pd > pcr * 3.0 && pcr < SPLIT_MIN_R) ps *= 0.55;
        if (ps > bestS) { bestS = ps; bestX = pe.x; bestY = pe.y; bestKind = 2; bestEnemy = pe; }
    }

    /* ---------------- 4. 生成期望方向 ---------------- */
    var tx = cx, ty = cy, have = false;

    if (bestKind === 2 && bestEnemy) {
        var preyLead = Math.min(14, _hyp(bestX - cx, bestY - cy) / Math.max(2, memory.speed));
        tx = bestX + bestEnemy.vx * preyLead;   // 打提前量：追正在跑的目标
        ty = bestY + bestEnemy.vy * preyLead;
        have = true;
    } else if (bestKind === 1) {
        tx = bestX; ty = bestY;
        have = true;
    }

    var dirx, diry;
    if (have) {
        dirx = tx - cx; diry = ty - cy;
    } else {
        memory.wander += (Math.random() - 0.5) * 0.8;
        dirx = Math.cos(memory.wander) * 300;
        diry = Math.sin(memory.wander) * 300;
    }
    var dl2 = _hyp(dirx, diry);
    if (dl2 < 1) {
        memory.wander += (Math.random() - 0.5) * 1.4;
        dirx = Math.cos(memory.wander);
        diry = Math.sin(memory.wander);
    } else {
        dirx /= dl2; diry /= dl2;
    }

    /* ---------------- 5. 躲避混合 ---------------- */
    if (maxDanger > BLEND_START) {
        var ax = 0, ay = 0;
        for (var bx2 = 0; bx2 < threats.length; bx2++) {
            var th2 = threats[bx2];
            ax += th2.ux * th2.w;
            ay += th2.uy * th2.w;
        }
        for (var vx2 = 0; vx2 < viruses.length; vx2++) {
            var vr2 = viruses[vx2];
            if (sR > vr2.radius * 0.85) {
                var vdx = cx - vr2.x, vdy = cy - vr2.y;
                var vl = _hyp(vdx, vdy) || 1;
                if (vl - vr2.radius - sR < 110) {
                    ax += vdx / vl * 0.8;
                    ay += vdy / vl * 0.8;
                }
            }
        }
        var al = _hyp(ax, ay);
        if (al > 0.01) {
            var wgt = Math.min(0.9, maxDanger * 1.1);
            dirx = dirx * (1 - wgt) + (ax / al) * wgt;
            diry = diry * (1 - wgt) + (ay / al) * wgt;
            var nl = _hyp(dirx, diry) || 1;
            dirx /= nl; diry /= nl;
        }
    }

    /* ---------------- 6. 远离边界（避免被逼死角） ---------------- */
    if (cx < minX + edge * 1.5) dirx += 0.40;
    else if (cx > maxX - edge * 1.5) dirx -= 0.40;
    if (cy < minY + edge * 1.5) diry += 0.40;
    else if (cy > maxY - edge * 1.5) diry -= 0.40;
    var nl2 = _hyp(dirx, diry);
    if (nl2 > 0.01) { dirx /= nl2; diry /= nl2; }

    /* ---------------- 7. 输出 ---------------- */
    var L = _clamp(diag * 0.28, 220, 800);
    var fx, fy;
    if (have && maxDanger <= BLEND_START && _hyp(tx - cx, ty - cy) < L) {
        fx = tx; fy = ty;                    // 安全且目标在近处：直接怼上去，吃得准
    } else {
        fx = cx + dirx * L;
        fy = cy + diry * L;
    }
    fx = _clamp(fx, minX + 2, maxX - 2);
    fy = _clamp(fy, minY + 2, maxY - 2);
    if (!isFinite(fx) || !isFinite(fy)) { fx = cx; fy = cy; }

    return { x: fx, y: fy, split: false, eject: false };
}
