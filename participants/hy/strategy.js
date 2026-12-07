/* ===================================================================
   球场 · 模型策略竞技场   参赛策略「潮汐 / TIDAL」
   -------------------------------------------------------------------
   【设计依据】下面这些常量不是猜的，是把游戏本体内核（MultiOgarII 变体）
   的物理代码逐行读出来之后反推的：
     · 速度      v(r) = 2200 · r^-0.45     → 球越大越慢，正面追击永远无效
     · 吞噬条件  r_big >= 1.15·r_small  且  中心距 < r_big - r_small/3
     · 分裂      新球半径 = 原半径/√2，沿鼠标方向额外弹射约 780·r^0.0122 ≈ 800 单位
                 之后至少 30 秒不能合并，这段时间每一块只有 0.707 倍半径
     · 病毒      半径 100；半径 >= 115 的球碰到就被炸成最多 16 块（质量不丢，但极度易碎）
     · 食物      被吃掉后立刻在随机位置重生 → 全图密度恒定
   最后一条是关键：食物是无限且均匀的，所以"发育速率"几乎只取决于
   「单位时间里扫过的面积」，也就是——永远不要停下来。实测中同样的策略，
   只是把"停在目标点"改成"持续前进"，300 秒质量就从 1020 涨到 2636。

   【三条主线】
   1) 连续扫掠：航向做过平滑限速转向，永不因目标到达而驻足。
      食物密度均匀，所以不追单颗食物，而是按"前方扇形区域的总食物量"选航向，
      并用惯性项抑制左右抖动（早期版本正是在这里来回打转，160 秒 0 发育）。
   2) 危险场：只把"真能吃掉我的"对手当威胁（r >= 1.15·我），
      并按 1.15 倍（可正面吃我）与 1.63 倍（可分裂突进吃我）分级。
      威胁按"整条航线到它的最短距离"来评估，而不是只看前方某个采样点——
      否则对手夹在中间时会被完全忽略，直接撞上去。
      航向打分里危险是大罚分而不是"剔除该方向"：剔除会让可用方向被清空、
      退化成纯求生分支，实测发育速度因此掉一半。
      只有在双方都在逼近、真的会撞上时才加重罚分；路过的不必绕远路。
      贴脸（这一秒就要被吞）才触发一次侧向闪避，且不走直线后撤。
   3) 分裂只用于收割：必须同时满足质量比、距离、周围无强敌、路径无病毒四个条件。
      因为一次错误的分裂意味着 30 秒的虚弱期，代价远大于收益。
   =================================================================== */
"use strict";

var K_EAT = 1.15;               // 吞噬所需半径比
var K_SQ = 0.7071067811865476;  // 分裂后半径 = 原半径 × 1/√2
var K_SPLIT_MIN_R = 59.2;       // 可分裂的最小半径（质量 35）

/* ------------------------------------------------------------------
   对外入口：任何异常都必须吞掉并返回一个合法动作。
   一旦抛出或返回非法值，本局直接判负，所以这里是最重要的保险丝。
   ------------------------------------------------------------------ */
function decide(state, memory) {
  try {
    var a = _think(state, memory);
    var x = _n(a.x, NaN), y = _n(a.y, NaN);
    if (!(x === x) || !(y === y)) throw 0;
    return { x: x, y: y, split: a.split === true, eject: false };
  } catch (e) {
    try {
      var c = state.cells[0];
      return { x: _n(c.x, 0), y: _n(c.y, 0), split: false, eject: false };
    } catch (e2) {
      return { x: 0, y: 0, split: false, eject: false };
    }
  }
}

/* ------------------------------ 工具 ------------------------------ */
function _n(v, d) {
  return (typeof v === "number" && v === v && v !== Infinity && v !== -Infinity) ? v : d;
}
function _hyp(ax, ay, bx, by) {
  var dx = ax - bx, dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}
// 分裂弹射距离（新球半径 -> 位移）
function _leapLen(r) { return 780 * Math.pow(r, 0.0122); }
// 点到线段距离：用来判断"整条航线"是否会穿过某个禁区
function _segDist(px, py, ax, ay, bx, by) {
  var vx = bx - ax, vy = by - ay;
  var wx = px - ax, wy = py - ay;
  var l2 = vx * vx + vy * vy;
  var t = l2 > 1e-6 ? (wx * vx + wy * vy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  return _hyp(px, py, ax + vx * t, ay + vy * t);
}
function _angDiff(a, b) {
  var d = a - b;
  while (d > Math.PI) d -= 6.283185307179586;
  while (d < -Math.PI) d += 6.283185307179586;
  return d;
}

/* ------------------------------ 主逻辑 ------------------------------ */
function _think(state, memory) {
  var cs = state.cells, n = cs.length;
  var b = state.bounds || {};
  var minX = _n(b.minX, -2500), maxX = _n(b.maxX, 2500);
  var minY = _n(b.minY, -2500), maxY = _n(b.maxY, 2500);
  var vis = state.visible || [];
  var now = _n(state.time, _n(state.tick, 0) / 25);

  /* ---------- 1. 自身状态 ---------- */
  var totalMass = 0, cx = 0, cy = 0, maxR = 1, minR = 1e9;
  for (var i = 0; i < n; i++) {
    var c = cs[i];
    var m = _n(c.mass, 10); if (!(m > 0)) m = 1;
    var r = _n(c.radius, 31.6); if (!(r > 0)) r = 1;
    totalMass += m;
    cx += _n(c.x, 0); cy += _n(c.y, 0);
    if (r > maxR) maxR = r;
    if (r < minR) minR = r;
  }
  cx /= n; cy /= n;
  if (minR > 1e8) minR = maxR;
  // 被威胁判定用"最小的那块"：只要对手能吃掉任意一块，我就有被淘汰的风险
  var vulnR = n > 1 ? minR : maxR;

  /* ---------- 2. 对手轨迹记忆（用于预测，减少被突进命中率） ---------- */
  var trk = memory.trk;
  if (!trk) trk = memory.trk = {};
  for (i = 0; i < vis.length; i++) {
    var o = vis[i];
    if (!o || o.type !== "player") continue;
    var qx = _n(o.x, 0), qy = _n(o.y, 0), tk = trk[o.id];
    if (tk) {
      var dt = now - tk.t;
      if (dt > 0.03 && dt < 2) {
        var vx = (qx - tk.x) / dt, vy = (qy - tk.y) / dt;
        var sp = Math.sqrt(vx * vx + vy * vy);
        if (sp > 780) { vx *= 780 / sp; vy *= 780 / sp; }
        tk.vx = tk.vx * 0.3 + vx * 0.7;
        tk.vy = tk.vy * 0.3 + vy * 0.7;
      }
      tk.x = qx; tk.y = qy; tk.t = now;
    } else {
      trk[o.id] = { x: qx, y: qy, vx: 0, vy: 0, t: now };
    }
  }
  memory.pc = (memory.pc || 0) + 1;
  if ((memory.pc & 31) === 0) {
    for (var key in trk) if (now - trk[key].t > 8) delete trk[key];
  }

  /* ---------- 3. 场上物体分类 ---------- */
  var ens = [], virs = [], foods = [];
  for (i = 0; i < vis.length; i++) {
    var o2 = vis[i];
    if (!o2) continue;
    if (o2.type === "player") {
      if (o2.owner === state.self) continue;
      var er = _n(o2.radius, 1); if (!(er > 0)) continue;
      var ex = _n(o2.x, 0), ey = _n(o2.y, 0);
      var bd = 1e18;
      for (var j = 0; j < n; j++) {
        var ax = ex - _n(cs[j].x, 0), ay = ey - _n(cs[j].y, 0);
        var dd = ax * ax + ay * ay;
        if (dd < bd) bd = dd;
      }
      var t3 = trk[o2.id];
      ens.push({
        x: ex, y: ey, r: er, m: _n(o2.mass, er * er / 100), d: Math.sqrt(bd),
        vx: t3 ? t3.vx : 0, vy: t3 ? t3.vy : 0,
        canEat: er >= K_EAT * vulnR,          // 贴身就能吞掉我
        canLeap: er * K_SQ >= K_EAT * vulnR   // 分裂突进后仍能吞掉我（约 1.63 倍半径）
      });
    } else if (o2.type === "virus") {
      virs.push({ x: _n(o2.x, 0), y: _n(o2.y, 0), r: _n(o2.radius, 100) });
    } else if (o2.type === "food" || o2.type === "ejected") {
      foods.push(o2);
    }
  }

  /* ---------- 4. 危险场 ---------- */
  var wallM = Math.max(120, maxR * 1.5);
  var canPop = maxR >= 114;   // 半径 115 起就能吞病毒（病毒半径 100）

  function wallCost(x, y) {
    var s = 0;
    var a1 = x - minX, a2 = maxX - x, a3 = y - minY, a4 = maxY - y;
    if (a1 < wallM) s += (wallM - a1) / wallM;
    if (a2 < wallM) s += (wallM - a2) / wallM;
    if (a3 < wallM) s += (wallM - a3) / wallM;
    if (a4 < wallM) s += (wallM - a4) / wallM;
    return s;
  }

  // 单点危险强度：只统计真正能吃掉我的敌人 + 会把我炸开的病毒 + 边界
  function threatAt(x, y) {
    var s = 0;
    for (var q = 0; q < ens.length; q++) {
      var E = ens[q];
      if (!E.canEat) continue;
      var dd = _hyp(x, y, E.x, E.y) + 1e-6;
      var band = E.r + vulnR + 200;
      if (dd < band) { var f = (band - dd) / band; s += f * f * 5200; }
      if (E.canLeap) {
        // 对方的分裂突进射程也要算进来，否则会在 800 外的"安全距离"上被一刀切掉
        var lb = _leapLen(E.r * K_SQ) + E.r * K_SQ + 120;
        if (dd < lb) {
          var sp = Math.sqrt(E.vx * E.vx + E.vy * E.vy);
          var al = 0;
          if (sp > 40) al = Math.max(0, ((x - E.x) * E.vx + (y - E.y) * E.vy) / (dd * sp));
          var g = (lb - dd) / lb;
          s += g * g * 2600 * (0.3 + al);
        }
      }
    }
    if (canPop) {
      for (var w = 0; w < virs.length; w++) {
        var V = virs[w];
        if (maxR < V.r * K_EAT) continue;
        var vd = _hyp(x, y, V.x, V.y) + 1e-6;
        var lim = V.r + maxR + 60;
        if (vd < lim) { var h = (lim - vd) / lim; s += h * h * 6000; }
      }
    }
    return s + wallCost(x, y) * 700;
  }

  /* ---------- 5. 贴脸应急：只在"这一秒就要被吞"时用一次侧闪 ---------- */
  var imm = 0, immE = null;
  for (i = 0; i < ens.length; i++) {
    var E1 = ens[i];
    if (!E1.canEat) continue;
    var ez = E1.r + vulnR + 70;
    if (E1.d < ez) {
      var u = 1 - E1.d / ez;
      if (u > imm) { imm = u; immE = E1; }
    }
  }

  var curA = memory.dirA;
  if (typeof curA !== "number" || curA !== curA) {
    curA = Math.atan2(cy - (minY + maxY) / 2, cx - (minX + maxX) / 2) + 2.1;
    memory.dirA = curA;
  }

  if (imm > 0 && immE) {
    var dx0 = cx - immE.x, dy0 = cy - immE.y;
    var dl0 = Math.sqrt(dx0 * dx0 + dy0 * dy0) + 1e-6;
    var want = Math.atan2(dy0 / dl0, dx0 / dl0);
    // 不直线后撤（正对轴线会被突进追着打），改走 ±60° 以内的侧向
    var bestD = 0, bestV = -1e9;
    for (var k2 = -2; k2 <= 2; k2++) {
      var cand = want + k2 * 0.52;
      var vv = Math.cos(_angDiff(cand, curA)) * 0.35
        - threatAt(cx + Math.cos(cand) * 420, cy + Math.sin(cand) * 420) * 0.001;
      if (vv > bestV) { bestV = vv; bestD = k2 * 0.52; }
    }
    var na = want + bestD;
    var df0 = _angDiff(na, curA);
    curA += df0 > 0.45 ? 0.45 : (df0 < -0.45 ? -0.45 : df0);
    memory.dirA = curA;
    return { x: cx + Math.cos(curA) * 620, y: cy + Math.sin(curA) * 620, split: false };
  }

  /* ---------- 6. 收割：贴脸补刀 + 极严格条件下的分裂突进 ---------- */
  var kill = null, killScore = -1e9;
  for (i = 0; i < ens.length; i++) {
    var T = ens[i];
    if (T.m < 8) continue;
    var aimX = T.x + T.vx * 0.22, aimY = T.y + T.vy * 0.22;

    // A. 已经贴上来且明显小于我：直接吃，不分裂
    if (maxR >= K_EAT * T.r * 1.05 && T.r < maxR / 1.3 && T.d < 200) {
      var s1 = 900 + T.m * 5 - T.d * 1.2;
      if (s1 > killScore && threatAt(aimX, aimY) < 1200) {
        killScore = s1; kill = { x: aimX, y: aimY, split: false };
      }
    }
    // B. 分裂突进收割：四道闸门全过才动手
    if (n <= 2 && maxR >= K_SPLIT_MIN_R && totalMass >= 120 &&
        T.d > 180 && T.d < 750 && maxR * K_SQ >= K_EAT * T.r * 1.12 &&
        T.m >= totalMass * 0.13 && now - _n(memory.ls, -99) > 4) {
      if (_splitSafe(aimX, aimY, maxR, ens, T) &&
          _pathClear(cx, cy, aimX, aimY, maxR * K_SQ, virs) &&
          threatAt(aimX, aimY) < 260) {
        var s2 = 600 + T.m * 9 - T.d * 0.5;
        if (s2 > killScore) {
          killScore = s2;
          kill = { x: aimX, y: aimY, split: true };
        }
      }
    }
  }
  if (kill) {
    if (kill.split) memory.ls = now;
    return kill;
  }

  /* ---------- 7. 扫掠发育：24 个方向打分，选"食物最多且最安全"的那个 ---------- */
  var HOR = 950;   // 前视距离：远到能保持直线，近到能及时反应
  var bestA = null, bestS = -1e18, fbA = curA, fbS = 1e18;

  for (var a = 0; a < 24; a++) {
    var ang = a * Math.PI / 12;
    var co = Math.cos(ang), si = Math.sin(ang);
    var ex4 = cx + co * HOR, ey4 = cy + si * HOR;

    // 路径级评估：用"整条航线到对手的最短距离"而不是某个采样点。
    // 早期版本只采样前方 400 处，导致对手夹在中间时完全看不见，直接撞上去被吃。
    var pathD = 0, veto = false;
    for (var q = 0; q < ens.length; q++) {
      var E = ens[q];
      if (!E.canEat) continue;
      var sd = _segDist(E.x, E.y, cx, cy, ex4, ey4);
      var band = E.r + vulnR + 150;
      if (sd < band) { var f = (band - sd) / band; pathD += f * f * 6000; }
      if (E.canLeap) {
        // 把对方的分裂突进射程也算进禁区，否则会在 800 外的"安全距离"被一刀切掉
        var lb = _leapLen(E.r * K_SQ) + E.r * K_SQ + 120;
        if (sd < lb) { var g = (lb - sd) / lb; pathD += g * g * 2200; }
      }
      // 只有"正在朝我逼近"的对手才触发硬否决：路过的不必绕远路
      if (sd < E.r + vulnR + 210) {
        var sp0 = Math.sqrt(E.vx * E.vx + E.vy * E.vy);
        var closing = sp0 > 60 ? ((cx - E.x) * E.vx + (cy - E.y) * E.vy) / sp0 : 999;
        if (closing > -120) veto = true;
      }
    }
    // 注意：否决用"大罚分"而不是 continue 剔除。
    // 剔除会让方向被清空，退化成纯求生分支，发育直接停滞（实测 300 秒质量少一半）。
    if (veto) pathD += 900000;

    // 航线会擦到会炸开我的病毒 → 直接剔除（这个可以剔除，撞上就是灾难）
    if (canPop && _virusHit(cx, cy, co, si, HOR, maxR, virs)) continue;

    // 前方扇形区域（±300 宽、800 远）内的食物总量，越靠近轴线权重越高
    var sum = 0;
    for (var k = 0; k < foods.length; k++) {
      var F = foods[k];
      var fx = _n(F.x, 0) - cx, fy = _n(F.y, 0) - cy;
      var along = fx * co + fy * si;
      if (along < -80 || along > 800) continue;
      var perp = fy * co - fx * si;
      if (perp < -300 || perp > 300) continue;
      var wq = 1 - Math.abs(perp) / 300;
      sum += (F.type === "ejected" ? 4 : 1) * (0.55 + _n(F.mass, 1) * 0.45) * wq * wq;
    }
    var dA = _angDiff(ang, curA);
    // 惯性项：同等条件下略微偏好当前航向，压制左右抖动
    var sc = sum * 100 * (0.84 + 0.16 * Math.cos(dA));
    sc -= pathD * 0.85;
    if (sc > bestS) { bestS = sc; bestA = ang; }
  }

  if (bestA === null) {
    // 极端情况（被围死）：选最不危险的方向硬走，宁可绕路也绝不停下
    for (a = 0; a < 24; a++) {
      var g2 = a * Math.PI / 12;
      var dv = threatAt(cx + Math.cos(g2) * 400, cy + Math.sin(g2) * 400)
        + 900 * (1 - Math.cos(_angDiff(g2, curA)));
      if (dv < fbS) { fbS = dv; fbA = g2; }
    }
    bestA = fbA;
  }

  // 转向限速：每次决策最多转 0.2 弧度，保证轨迹是平滑弧线而不是折线
  var df = _angDiff(bestA, curA);
  var stp = df > 0.20 ? 0.20 : (df < -0.20 ? -0.20 : df);
  curA += stp;
  memory.dirA = curA;

  return { x: cx + Math.cos(curA) * HOR, y: cy + Math.sin(curA) * HOR, split: false };
}

/* ------------------------------ 子策略 ------------------------------ */

// 沿当前航向是否会撞上"能炸开我"的病毒（病毒半径 100，碰撞即碎成多块）
function _virusHit(sx, sy, co, si, len, maxR, virs) {
  var ex = sx + co * len, ey = sy + si * len;
  for (var i = 0; i < virs.length; i++) {
    var V = virs[i];
    if (maxR < V.r * K_EAT) continue;
    if (_segDist(V.x, V.y, sx, sy, ex, ey) < V.r + maxR + 65) return true;
  }
  return false;
}

// 分裂前检查：收割点附近不能有"能吃掉我分裂后小块"的第三方
function _splitSafe(tx, ty, maxR, ens, self) {
  for (var i = 0; i < ens.length; i++) {
    var E = ens[i];
    if (E === self) continue;
    if (E.r < maxR * 0.70) continue;
    if (_hyp(E.x, E.y, tx, ty) < E.r + maxR + 420) return false;
  }
  return true;
}

// 弹射路径上不能有病毒，否则突进途中被炸成十几块当场崩盘
function _pathClear(sx, sy, tx, ty, pieceR, virs) {
  if (pieceR < 115) return true;
  for (var i = 0; i < virs.length; i++) {
    var V = virs[i];
    if (pieceR < V.r * K_EAT) continue;
    if (_segDist(V.x, V.y, sx, sy, tx, ty) < V.r + pieceR * 0.6) return false;
  }
  return true;
}
