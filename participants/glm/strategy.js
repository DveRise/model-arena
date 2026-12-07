/**
 * 球球大作战 · AI 混战参赛策略（综合型）
 *
 * 核心思路：
 * 1. 安全第一 —— 任何能吃掉我分身的敌方细胞都会产生斥力，威胁越大越优先逃离；
 *    残局（剩余时间少）更保守。
 * 2. 稳定发育 —— 无威胁时优先吃"安全食物"（远离威胁、远离墙、成簇优先），
 *    并用速度估计做提前量追击。
 * 3. 分裂击杀 —— 当我最大球足够大、猎物足够小且附近没有能反杀我的敌人时，
 *    朝猎物位置分裂，直接吞掉。
 * 4. 病毒规避 —— 足够大的分身会绕开病毒，避免被炸散；
 *    分身过多且分散时先收拢合并。
 * 5. 边界与游荡 —— 靠墙自动内推，没东西吃时做确定性伪随机游荡。
 *
 * 接口：function decide(state, memory) -> { x, y, split, eject }
 */

"use strict";

function __clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function __d2(ax, ay, bx, by) { var dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; }

function decide(state, memory) {
  try {
    return __decideCore(state, memory);
  } catch (err) {
    try {
      var cells = (state && state.cells) || [];
      if (cells.length) {
        var c = cells[0];
        if (isFinite(c.x) && isFinite(c.y)) return { x: c.x, y: c.y, split: false, eject: false };
      }
    } catch (e2) {}
    return { x: 0, y: 0, split: false, eject: false };
  }
}

function __decideCore(state, memory) {
  var cells = state.cells || [];
  if (!cells.length) return { x: 0, y: 0, split: false, eject: false };
  var vis = state.visible || [];
  var b = state.bounds || { minX: -2000, minY: -2000, maxX: 2000, maxY: 2000 };
  var t = (typeof state.time === "number" && isFinite(state.time)) ? state.time : 0;

  if (!memory.__init) {
    memory.__init = true;
    memory.track = {};          // 敌方细胞 id -> {x,y,t} 用于速度估计
    memory.myPrev = null;        // 上次质心
    memory.mySpeed = 12;         // 自身速度估计
    memory.seed = 12345;         // 伪随机种子
    memory.wander = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
    memory.wanderT = -1e9;
  }

  // ---------------- 自身统计 ----------------
  var cx = 0, cy = 0, tm = 0, maxR = 0, i, j;
  for (i = 0; i < cells.length; i++) {
    var c = cells[i];
    var m = (typeof c.mass === "number" && c.mass > 0) ? c.mass : c.radius * c.radius / 100;
    cx += c.x * m; cy += c.y * m; tm += m;
    if (c.radius > maxR) maxR = c.radius;
  }
  if (!(tm > 0)) tm = 1;
  cx /= tm; cy /= tm;
  if (!isFinite(cx)) cx = 0;
  if (!isFinite(cy)) cy = 0;

  // 自身速度估计（用于追击提前量）
  if (memory.myPrev && t > memory.myPrev.t + 1e-6) {
    var dtm = t - memory.myPrev.t;
    var dsp = Math.sqrt(__d2(cx, cy, memory.myPrev.x, memory.myPrev.y)) / dtm;
    if (isFinite(dsp) && dsp >= 0 && dsp < 600) memory.mySpeed = memory.mySpeed * 0.75 + dsp * 0.25;
  }
  memory.myPrev = { x: cx, y: cy, t: t };

  // 分身分散度
  var spread = 0;
  if (cells.length > 1) {
    for (i = 0; i < cells.length; i++) {
      for (j = i + 1; j < cells.length; j++) {
        var dd2 = __d2(cells[i].x, cells[i].y, cells[j].x, cells[j].y);
        if (dd2 > spread) spread = dd2;
      }
    }
    spread = Math.sqrt(spread);
  }

  // ---------------- 视野分类 ----------------
  var enemies = [], foods = [], viruses = [];
  for (i = 0; i < vis.length; i++) {
    var o = vis[i];
    if (!o) continue;
    if (o.type === "player") enemies.push(o);
    else if (o.type === "food") foods.push(o);
    else if (o.type === "virus") viruses.push(o);
    else foods.push(o); // ejected 等可食用物
  }

  // ---------------- 威胁评估 ----------------
  var repX = 0, repY = 0, urgency = 0;
  var threats = [];
  for (i = 0; i < enemies.length; i++) {
    var e1 = enemies[i];
    var eatMass = 0;
    for (j = 0; j < cells.length; j++) {
      var cm = (typeof cells[j].mass === "number" && cells[j].mass > 0) ? cells[j].mass : cells[j].radius * cells[j].radius / 100;
      if (e1.radius >= cells[j].radius * 1.15) eatMass += cm;
    }
    if (eatMass <= 0) continue;

    var frac = eatMass / tm;
    var d = Math.sqrt(__d2(cx, cy, e1.x, e1.y));
    // 对方能分裂吞掉我最大球：0.707*e.r >= 1.15*maxR  =>  e.r >= 1.626*maxR
    var canSplitKill = e1.radius >= maxR * 1.6;
    var zone = e1.radius * 2.6 + maxR * 2.6;
    if (canSplitKill) zone = e1.radius * 3.2 + maxR * 3.2;
    var prox = 1 - d / zone;
    if (prox <= 0) continue;
    if (d < 1e-3) d = 1e-3;

    var w = frac * prox * prox * 3;
    if (canSplitKill && d < e1.radius * 2.4 + maxR * 2) w *= 2.5; // 即将分裂击杀
    repX += (cx - e1.x) / d * w;
    repY += (cy - e1.y) / d * w;
    urgency += w;
    threats.push({ e: e1, frac: frac, canSplitKill: canSplitKill });
  }

  // 残局更谨慎
  var caution = 1;
  if (typeof state.remaining === "number" && state.remaining < 45) caution = 1.7;

  // ---------------- 病毒规避 ----------------
  var virX = 0, virY = 0;
  for (i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var big = false;
    for (j = 0; j < cells.length; j++) if (cells[j].radius >= v.radius * 1.15) { big = true; break; }
    if (!big) continue;
    var dv = Math.sqrt(__d2(cx, cy, v.x, v.y));
    var vz = maxR + v.radius + 80;
    if (dv < vz * 2.2) {
      var f = (vz * 2.2 - dv) / (vz * 2.2);
      f = f * f * 2.2;
      if (dv < 1e-3) dv = 1e-3;
      virX += (cx - v.x) / dv * f;
      virY += (cy - v.y) / dv * f;
    }
  }

  // ---------------- 边界规避 ----------------
  var wallX = 0, wallY = 0;
  var margin = Math.max(150, maxR * 3.5);
  var ml = cx - b.minX, mr = b.maxX - cx, mt = cy - b.minY, mb = b.maxY - cy;
  if (ml < margin) wallX += (margin - ml) / margin;
  if (mr < margin) wallX -= (margin - mr) / margin;
  if (mt < margin) wallY += (margin - mt) / margin;
  if (mb < margin) wallY -= (margin - mb) / margin;

  var fleeing = urgency > 0.45 / caution;

  // ---------------- 猎物选择 ----------------
  var bigIdx = 0;
  for (j = 1; j < cells.length; j++) if (cells[j].radius > cells[bigIdx].radius) bigIdx = j;
  var bigCell = cells[bigIdx];

  var prey = null, preyScore = 1e18, preyD = 1e18;
  if (!fleeing) {
    for (i = 0; i < enemies.length; i++) {
      var p = enemies[i];
      if (maxR < p.radius * 1.28) continue; // 吃不下
      // 猎物附近有能吃我最大球的敌人 -> 受保护，放弃
      var guarded = false;
      for (j = 0; j < enemies.length; j++) {
        var g = enemies[j];
        if (g.radius < maxR * 1.12) continue;
        var gr = g.radius * 4 + maxR * 2;
        if (__d2(p.x, p.y, g.x, g.y) < gr * gr) { guarded = true; break; }
      }
      if (guarded) continue;
      var pm = (typeof p.mass === "number" && p.mass > 0) ? p.mass : p.radius * p.radius / 100;
      var dp = Math.sqrt(__d2(cx, cy, p.x, p.y));
      var sc = dp - Math.sqrt(pm) * 7; // 越大越近越优先
      if (sc < preyScore) { preyScore = sc; prey = p; preyD = dp; }
    }
  }

  // 猎物预测点（提前量）
  var px2 = 0, py2 = 0;
  if (prey) {
    px2 = prey.x; py2 = prey.y;
    var tr = memory.track[prey.id];
    if (tr && t > tr.t + 1e-6) {
      var ldt = t - tr.t;
      var evx = (prey.x - tr.x) / ldt, evy = (prey.y - tr.y) / ldt;
      if (isFinite(evx) && isFinite(evy) && Math.abs(evx) < 800 && Math.abs(evy) < 800) {
        var lead = Math.min(0.7, preyD / Math.max(memory.mySpeed, 4));
        px2 = prey.x + evx * lead;
        py2 = prey.y + evy * lead;
      }
    }
  }

  // ---------------- 分裂击杀判定 ----------------
  var doSplit = false;
  var timeOk = !(typeof state.remaining === "number" && state.remaining < 15);
  if (prey && !fleeing && cells.length <= 6 && maxR >= 68 && timeOk) {
    var dpb = Math.sqrt(__d2(bigCell.x, bigCell.y, prey.x, prey.y));
    if (maxR >= prey.radius * 2.0 && dpb < maxR * 2.0 + prey.radius) {
      var safe = true;
      // 其他选手中能威胁我半个球（r >= 0.78*maxR）的，保持距离
      for (i = 0; i < enemies.length; i++) {
        var s1 = enemies[i];
        if (s1.owner === prey.owner) continue;
        if (s1.radius >= maxR * 0.78) {
          var sr = maxR * 4;
          if (__d2(bigCell.x, bigCell.y, s1.x, s1.y) < sr * sr) { safe = false; break; }
        }
      }
      // 猎物同队的大球同样危险
      if (safe) {
        for (i = 0; i < enemies.length; i++) {
          var s2 = enemies[i];
          if (s2.owner !== prey.owner) continue;
          if (s2.radius >= maxR * 0.85) {
            var sr2 = maxR * 5;
            if (__d2(bigCell.x, bigCell.y, s2.x, s2.y) < sr2 * sr2) { safe = false; break; }
          }
        }
      }
      if (safe) doSplit = true;
    }
  }

  // ---------------- 运动合成 ----------------
  var ax = 0, ay = 0;

  if (fleeing) {
    // 逃离：威胁斥力为主，叠加病毒、边界、轻微向心
    ax = repX * 3 + virX + wallX * 2.6;
    ay = repY * 3 + virY + wallY * 2.6;
    var ccx = (b.minX + b.maxX) / 2, ccy = (b.minY + b.maxY) / 2;
    var dcm = Math.sqrt(__d2(cx, cy, ccx, ccy)) || 1;
    ax += (ccx - cx) / dcm * 0.35;
    ay += (ccy - cy) / dcm * 0.35;

    // 贴墙时去掉指向墙外的分量，沿墙滑行，避免被逼死在墙上
    var wm3 = Math.max(60, maxR * 2);
    var nearL = (cx - b.minX) < wm3, nearRt = (b.maxX - cx) < wm3, nearT = (cy - b.minY) < wm3, nearB = (b.maxY - cy) < wm3;
    if (nearL && ax < 0) ax = 0;
    if (nearRt && ax > 0) ax = 0;
    if (nearT && ay < 0) ay = 0;
    if (nearB && ay > 0) ay = 0;
    if (ax * ax + ay * ay < 1e-6) {
      // 被墙和威胁完全夹住：沿墙选离最近威胁更远的一侧
      var ntx = cx, nty = cy, bestD = 1e18;
      for (var ti = 0; ti < threats.length; ti++) {
        var te3 = threats[ti].e;
        var dd3 = __d2(cx, cy, te3.x, te3.y);
        if (dd3 < bestD) { bestD = dd3; ntx = te3.x; nty = te3.y; }
      }
      var sx = (ntx === cx) ? ((ccx - cx) >= 0 ? 1 : -1) : (ntx > cx ? -1 : 1);
      var sy = (nty === cy) ? ((ccy - cy) >= 0 ? 1 : -1) : (nty > cy ? -1 : 1);
      if (nearL || nearRt) { ay = sy; if ((nearT && ay < 0) || (nearB && ay > 0)) ay = -ay; }
      else { ax = sx; if ((nearL && ax < 0) || (nearRt && ax > 0)) ax = -ax; }
    }
  } else {
    var tx = 0, ty = 0, has = false;

    // 分身多且分散 -> 先收拢
    if (!prey && cells.length > 6 && spread > Math.max(300, maxR * 4)) {
      tx = cx; ty = cy; has = true;
    }

    // 追猎物
    if (!has && prey && preyD < 1400) {
      tx = px2; ty = py2; has = true;
    }

    // 找食物
    if (!has) {
      var best = 1e18, bf = null;
      var fl = foods.length;
      var lim = Math.min(fl, 350);
      var cluster = fl <= 160;
      for (i = 0; i < lim; i++) {
        var fd = foods[i];
        var df = Math.sqrt(__d2(cx, cy, fd.x, fd.y));
        var s3 = df;
        if (cluster) {
          var nb = 0;
          for (j = 0; j < fl; j++) if (j !== i && __d2(fd.x, fd.y, foods[j].x, foods[j].y) < 160 * 160) nb++;
          s3 -= Math.min(nb, 6) * 22; // 成簇加分
        }
        var wm2 = 140;
        if (fd.x - b.minX < wm2 || b.maxX - fd.x < wm2 || fd.y - b.minY < wm2 || b.maxY - fd.y < wm2) s3 += 260;
        for (var q = 0; q < threats.length; q++) {
          var te = threats[q].e;
          var tr2 = te.radius * 2.6 + maxR;
          if (__d2(fd.x, fd.y, te.x, te.y) < tr2 * tr2) { s3 += 600; break; }
        }
        if (s3 < best) { best = s3; bf = fd; }
      }
      if (bf) { tx = bf.x; ty = bf.y; has = true; }
    }

    // 游荡
    if (!has) {
      var dw = Math.sqrt(__d2(cx, cy, memory.wander.x, memory.wander.y));
      if (dw < 220 || (t - memory.wanderT) > 5) {
        memory.seed = (memory.seed * 1664525 + 1013904223) % 4294967296;
        var ang = memory.seed / 4294967296 * Math.PI * 2;
        var wxc = (b.minX + b.maxX) / 2, wyc = (b.minY + b.maxY) / 2;
        memory.wander = {
          x: wxc + Math.cos(ang) * (b.maxX - b.minX) * 0.33,
          y: wyc + Math.sin(ang) * (b.maxY - b.minY) * 0.33
        };
        memory.wanderT = t;
      }
      tx = memory.wander.x; ty = memory.wander.y;
    }

    var dxa = tx - cx, dya = ty - cy;
    var da = Math.sqrt(dxa * dxa + dya * dya) || 1;
    var ux = dxa / da, uy = dya / da;

    // 切向绕行：病毒/威胁挡在路上时，不再纯径向后退，而是从一侧绕过去
    var tanX = 0, tanY = 0;
    for (i = 0; i < viruses.length; i++) {
      var v2 = viruses[i];
      var vx = v2.x - cx, vy = v2.y - cy;
      var dv2 = Math.sqrt(vx * vx + vy * vy);
      if (dv2 < 1e-3) continue;
      var big2 = false;
      for (j = 0; j < cells.length; j++) if (cells[j].radius >= v2.radius * 1.15) { big2 = true; break; }
      if (!big2) continue;
      var reach = (maxR + v2.radius + 60) * 2.5;
      if (dv2 >= reach) continue;
      var px = -vy / dv2, py = vx / dv2;
      if (px * ux + py * uy < 0) { px = -px; py = -py; }
      var probeX = cx + px * 400, probeY = cy + py * 400;
      if (probeX < b.minX + 200 || probeX > b.maxX - 200 || probeY < b.minY + 200 || probeY > b.maxY - 200) { px = -px; py = -py; }
      var g2 = 1 - dv2 / reach;
      g2 = g2 * g2 * 1.6;
      tanX += px * g2; tanY += py * g2;
    }
    for (i = 0; i < threats.length; i++) {
      var te2 = threats[i].e;
      var tx2 = te2.x - cx, ty2 = te2.y - cy;
      var dt2 = Math.sqrt(tx2 * tx2 + ty2 * ty2);
      if (dt2 < 1e-3) continue;
      var reach2 = (te2.radius * 2.6 + maxR * 2.6);
      if (dt2 >= reach2) continue;
      var qx = -ty2 / dt2, qy = tx2 / dt2;
      if (qx * ux + qy * uy < 0) { qx = -qx; qy = -qy; }
      var probeX2 = cx + qx * 400, probeY2 = cy + qy * 400;
      if (probeX2 < b.minX + 200 || probeX2 > b.maxX - 200 || probeY2 < b.minY + 200 || probeY2 > b.maxY - 200) { qx = -qx; qy = -qy; }
      var g3 = 1 - dt2 / reach2;
      g3 = g3 * g3 * 1.0;
      tanX += qx * g3; tanY += qy * g3;
    }

    var rsc = urgency > 0 ? 1.1 : 0.45;
    ax = ux + tanX + (repX * rsc + virX * 0.6) * 1.4 + wallX * 1.3;
    ay = uy + tanY + (repY * rsc + virY * 0.6) * 1.4 + wallY * 1.3;
  }

  // 归一化并给出绝对目标点
  var len = Math.sqrt(ax * ax + ay * ay);
  if (!isFinite(len) || len < 1e-9) { ax = 1; ay = 0; len = 1; }
  ax /= len; ay /= len;

  var range = Math.max(420, maxR * 8);
  var gx = cx + ax * range, gy = cy + ay * range;
  gx = __clamp(gx, b.minX + 1, b.maxX - 1);
  gy = __clamp(gy, b.minY + 1, b.maxY - 1);

  // 分裂时把目标点压到猎物上，让弹出的球直奔猎物
  if (doSplit && prey) { gx = prey.x; gy = prey.y; }

  // 更新敌方轨迹
  var nt = {};
  for (i = 0; i < enemies.length; i++) nt[enemies[i].id] = { x: enemies[i].x, y: enemies[i].y, t: t };
  memory.track = nt;

  if (!isFinite(gx)) gx = cx;
  if (!isFinite(gy)) gy = cy;
  return { x: gx, y: gy, split: !!doSplit, eject: false };
}
