/* ============================================================================
 * 球场 · 模型策略竞技场 — 参赛策略 "迷斯拉 / 稳健猎手"
 *
 * 设计思路（综合型：先活下来，再长大，最后才猎杀）：
 *  1. 生存优先：能吃掉我任一分身的大球 / 病毒永远是第一优先级，
 *     威胁一出现就全速逃离，绝不为了食物或猎物把自己送上去。
 *  2. 效率吃食：不追最近的一颗食物，而是追食物最密的团块中心，
 *     用团块质心做目标，减少来回折返。
 *  3. 只打必胜的猎：只追"我的大球半径 > 猎物半径 x 1.22、且猎物
 *     同主人的其他分身和附近的大球都吃不掉我" 的猎物；分裂只用
 *     在"分裂后的碎片仍能稳吃猎物、射程够得着、周围没有能吃掉
 *     碎片的敌人和病毒" 时才出手。
 *  4. 绝不吐球：没有队友可喂，吐球只会白白掉质量；病毒弹射等
 *     花活收益低、风险高，一律不用。
 *  5. 终局求稳：剩余时间 < 25 秒时不分裂、不冒险，只保质量；
 *     任何情况下都不把分身数推到 16 上限附近。
 *  6. 容错兜底：全程 try/catch，任何异常都返回一个合法的
 *     居中目标，绝不因一次决策抛错而整局出局。
 *
 * 物理依据（来自规则书）：
 *  质量 = 半径^2 / 100；初始质量 10 -> 半径约 31.6。
 *  吃球需大球半径 >= 小球半径 x 约 1.15；分裂需半径 >= 约 59.16
 *  （质量 >= 35），分裂后半径变为约 0.707 倍，最多 16 个分身。
 * ========================================================================== */

function decide(state, memory) {
  try {
    return decideInner(state, memory);
  } catch (e) {
    // 兜底：向地图中心靠拢，什么也不做。绝不抛错、绝不返回非法值。
    try {
      var b = state && state.bounds ? state.bounds : { minX: -1000, maxX: 1000, minY: -1000, maxY: 1000 };
      var cx = (b.minX + b.maxX) / 2;
      var cy = (b.minY + b.maxY) / 2;
      var c0 = state && state.cells && state.cells[0] ? state.cells[0] : { x: cx, y: cy };
      return { x: isFinite(cx) ? cx : c0.x, y: isFinite(cy) ? cy : c0.y, split: false, eject: false };
    } catch (e2) {
      return { x: 0, y: 0, split: false, eject: false };
    }
  }
}

function decideInner(state, memory) {
  // ---------- 0. 基础数据 ----------
  var bounds = state.bounds;
  var minX = bounds.minX, maxX = bounds.maxX, minY = bounds.minY, maxY = bounds.maxY;
  var centerX = (minX + maxX) / 2, centerY = (minY + maxY) / 2;
  var mapW = Math.max(1, maxX - minX), mapH = Math.max(1, maxY - minY);
  var tick = state.tick || 0;
  var remaining = (state.remaining === null || state.remaining === undefined) ? null : state.remaining;
  var endgame = (remaining !== null && remaining < 25);        // 终局：保命
  var lateGame = (remaining !== null && remaining < 60);

  var cells = state.cells || [];
  if (!cells.length) return { x: centerX, y: centerY, split: false, eject: false };

  // 记忆初始化（每局独立）
  if (!memory.m) {
    memory.m = {
      enemies: {},          // id -> {x, y, tick}
      lastTick: -100,
      lastSplitTick: -100000,
      wander: 0.7,
      lastCx: 0, lastCy: 0, stuck: 0,
      lastFoodX: null, lastFoodY: null
    };
  }
  var mem = memory.m;

  // 我方统计：质量加权质心、总质量、最大半径、最大分身
  var totalMass = 0, cx = 0, cy = 0, maxR = 0, largest = cells[0];
  for (var i = 0; i < cells.length; i++) {
    var c = cells[i];
    totalMass += c.mass || 0;
    cx += c.x * (c.mass || 1);
    cy += c.y * (c.mass || 1);
    if (c.radius > maxR) { maxR = c.radius; largest = c; }
  }
  if (totalMass <= 0) totalMass = 1;
  cx /= totalMass; cy /= totalMass;
  // 质心若因质量权重失真（分身很散时），用几何中心修正一半
  var gx = 0, gy = 0;
  for (var j = 0; j < cells.length; j++) { gx += cells[j].x; gy += cells[j].y; }
  gx /= cells.length; gy /= cells.length;
  cx = cx * 0.7 + gx * 0.3; cy = cy * 0.7 + gy * 0.3;

  var visible = state.visible || [];
  var foods = [], viruses = [], enemies = [], ejected = [];
  for (var k = 0; k < visible.length; k++) {
    var v = visible[k];
    if (!v || !isFinite(v.x) || !isFinite(v.y)) continue;
    if (v.type === "food") foods.push(v);
    else if (v.type === "virus") viruses.push(v);
    else if (v.type === "ejected") ejected.push(v);
    else if (v.type === "player" && v.owner !== state.self) enemies.push(v);
  }

  // ---------- 1. 敌方速度估计（用于预判猎物 / 威胁位置） ----------
  // 只保留本帧仍可见的敌人，删除已消失的 id，防止记忆膨胀。
  var seen = {};
  var prevTick = mem.lastTick;
  var dt = tick - prevTick;
  for (var e1 = 0; e1 < enemies.length; e1++) {
    var en = enemies[e1];
    seen[en.id] = true;
    var prev = mem.enemies[en.id];
    en.vx = 0; en.vy = 0;
    if (prev && dt > 0 && dt <= 30) {
      en.vx = (en.x - prev.x) / dt;
      en.vy = (en.y - prev.y) / dt;
      // 限速：每帧位移超过 12px 视为噪声/转向，截断
      var sp = Math.sqrt(en.vx * en.vx + en.vy * en.vy);
      if (sp > 12) { en.vx *= 12 / sp; en.vy *= 12 / sp; }
    }
    mem.enemies[en.id] = { x: en.x, y: en.y, tick: tick };
  }
  for (var id in mem.enemies) {
    if (!seen[id]) delete mem.enemies[id];
  }
  mem.lastTick = tick;

  function predict(e, leadTicks) {
    var px = e.x + (e.vx || 0) * leadTicks;
    var py = e.y + (e.vy || 0) * leadTicks;
    return { x: clamp(px, minX + 5, maxX - 5), y: clamp(py, minY + 5, maxY - 5) };
  }
  function dist(ax, ay, bx, by) {
    var dx = ax - bx, dy = ay - by;
    return Math.sqrt(dx * dx + dy * dy);
  }

  // ---------- 2. 威胁评估：能吃掉我任一分身的敌人 + 能炸开我的病毒 ----------
  var fleeX = 0, fleeY = 0, danger = 0, imminent = false;
  var nearestThreatD = 1e9;

  for (var ci = 0; ci < cells.length; ci++) {
    var mine = cells[ci];
    for (var ei = 0; ei < enemies.length; ei++) {
      var foe = enemies[ei];
      // 敌人能吃我这个分身：半径 >= 我的 x 1.15，留 1.12 的安全余量提前跑
      if (foe.radius <= mine.radius * 1.12) continue;
      var d = dist(foe.x, foe.y, mine.x, mine.y);
      var range = foe.radius + mine.radius + 450;
      if (d > range) continue;
      if (d < nearestThreatD) nearestThreatD = d;
      // 越近、敌人相对越大、我这个分身越重，权重越大
      var w = (1.25 - d / range) * (foe.radius / Math.max(1, mine.radius)) * (0.5 + mine.mass / totalMass);
      if (w < 0) w = 0;
      danger += w;
      var ux = (mine.x - foe.x) / Math.max(1, d);
      var uy = (mine.y - foe.y) / Math.max(1, d);
      fleeX += ux * w; fleeY += uy * w;
      if (d < foe.radius + mine.radius + 120) imminent = true;
    }
    // 病毒：只有大到能吞下病毒的分身会被炸开
    for (var vi = 0; vi < viruses.length; vi++) {
      var vir = viruses[vi];
      if (mine.radius <= vir.radius * 0.85) continue;
      var dv = dist(vir.x, vir.y, mine.x, mine.y);
      var vrange = vir.radius + mine.radius + 180;
      if (dv > vrange) continue;
      var wv = (1 - dv / vrange) * 0.9 * (mine.mass / totalMass);
      danger += wv * 0.6; // 病毒只掉质量不直接出局，权重低于被吃
      var uvx = (mine.x - vir.x) / Math.max(1, dv);
      var uvy = (mine.y - vir.y) / Math.max(1, dv);
      fleeX += uvx * wv; fleeY += uvy * wv;
      if (dv < vir.radius + mine.radius + 40) imminent = true;
    }
  }

  // ---------- 3. 逃跑：危险够大时，什么都不管，只逃 ----------
  // 候选逃跑方向：主逃跑方向 +-35°、+-70°，挑一个离威胁/病毒最远、
  // 又不撞墙的。避免直线逃进墙角被堵死。
  function fleeTarget() {
    var fl = Math.sqrt(fleeX * fleeX + fleeY * fleeY);
    var baseAng;
    if (fl > 1e-6) baseAng = Math.atan2(fleeY, fleeX);
    else baseAng = Math.atan2(cy - centerY, cx - centerX); // 无明确方向就往中心反方向
    var offsets = [0, 0.61, -0.61, 1.22, -1.22, 1.92, -1.92];
    var bestScore = -1e18, bestX = cx, bestY = cy;
    for (var oi = 0; oi < offsets.length; oi++) {
      var ang = baseAng + offsets[oi];
      var tx = cx + Math.cos(ang) * 750;
      var ty = cy + Math.sin(ang) * 750;
      tx = clamp(tx, minX + maxR + 10, maxX - maxR - 10);
      ty = clamp(ty, minY + maxR + 10, maxY - maxR - 10);
      var score = 0;
      // 离开场中心太远扣分（角落是死地），但保命时这项权重很小
      score -= dist(tx, ty, centerX, centerY) * 0.05;
      for (var fi = 0; fi < enemies.length; fi++) {
        var fe = enemies[fi];
        if (fe.radius <= maxR * 1.12) continue;
        var fd = dist(tx, ty, fe.x, fe.y);
        score += Math.min(600, fd) * 0.8;             // 离大敌越远越好
        if (fd < fe.radius + maxR) score -= 1000;     // 逃跑落点仍在敌人口中
      }
      for (var vj = 0; vj < viruses.length; vj++) {
        var vv = viruses[vj];
        var vd = dist(tx, ty, vv.x, vv.y);
        if (vd < vv.radius + maxR + 60) score -= 400;
      }
      // 目标点被墙夹住（钳制量大）扣分：鼓励沿墙滑而不是顶墙
      var clampPenalty = (Math.abs(tx - (cx + Math.cos(ang) * 750)) + Math.abs(ty - (cy + Math.sin(ang) * 750))) * 0.5;
      score -= clampPenalty;
      if (score > bestScore) { bestScore = score; bestX = tx; bestY = ty; }
    }
    return { x: bestX, y: bestY };
  }

  var fleeing = imminent || danger > 0.8;
  var cautious = !fleeing && danger > 0.25;
  if (fleeing) {
    var ft = fleeTarget();
    return finish(ft.x, ft.y, false);
  }

  // ---------- 4. 猎物选择：只打必胜、且没有"大哥"在旁边的猎 ----------
  var bestPrey = null, bestPreyScore = 0, bestHunter = null, bestPreyPred = null;
  if (!endgame) {
    for (var pi = 0; pi < enemies.length; pi++) {
      var prey = enemies[pi];
      // 找能稳吃它的我方分身：半径 > 猎物 x 1.22，且离它最近
      var hunter = null, hd = 1e18;
      for (var hi = 0; hi < cells.length; hi++) {
        var hc = cells[hi];
        if (hc.radius <= prey.radius * 1.22) continue;
        var dd = dist(hc.x, hc.y, prey.x, prey.y);
        if (dd < hd) { hd = dd; hunter = hc; }
      }
      if (!hunter) continue;
      if (hd > hunter.radius * 4 + 500) continue;      // 太远追不上，别浪费时间
      if (prey.mass < 3 && hd > hunter.radius * 2) continue; // 太小又太远不值得
      // 猎物同主人的其他分身：有任何一个能吃掉我的猎手，放弃
      var ownerDanger = false;
      for (var oi2 = 0; oi2 < enemies.length; oi2++) {
        var sib = enemies[oi2];
        if (sib.owner !== prey.owner || sib.id === prey.id) continue;
        if (sib.radius > hunter.radius * 1.15 && dist(sib.x, sib.y, hunter.x, hunter.y) < 650) { ownerDanger = true; break; }
      }
      if (ownerDanger) continue;
      // 猎物附近有其他大敌埋伏，放弃
      var ambush = false;
      for (var ai = 0; ai < enemies.length; ai++) {
        var am = enemies[ai];
        if (am.owner === prey.owner) continue;
        if (am.radius > hunter.radius * 1.15 && dist(am.x, am.y, prey.x, prey.y) < 420) { ambush = true; break; }
      }
      if (ambush) continue;
      // 猎物附近有病毒：追过去可能被炸，放弃（除非猎物已在嘴边）
      var virusNear = false;
      for (var vni = 0; vni < viruses.length; vni++) {
        var vn = viruses[vni];
        if (dist(vn.x, vn.y, prey.x, prey.y) < vn.radius + hunter.radius + 40) { virusNear = true; break; }
      }
      if (virusNear && hd > hunter.radius) continue;

      var pred = predict(prey, 10); // 预判 10 帧（0.4 秒）后的位置
      var pd = dist(hunter.x, hunter.y, pred.x, pred.y);
      var score = (prey.mass + 4) / (pd + 150);
      // 猎物贴墙跑不掉，加分；猎物质量大，加分
      var wallD = Math.min(prey.x - minX, maxX - prey.x, prey.y - minY, maxY - prey.y);
      if (wallD < 120) score *= 1.5;
      if (prey.mass > 40) score *= 1.3;
      if (score > bestPreyScore) {
        bestPreyScore = score; bestPrey = prey; bestHunter = hunter; bestPreyPred = pred;
      }
    }
  }

  // ---------- 5. 分裂判定 ----------
  var doSplit = false;
  var splitCooldownOk = (tick - mem.lastSplitTick) >= 90; // 至少隔 3.6 秒
  var canSplitGeneral = !endgame && !lateGame && splitCooldownOk &&
    cells.length < 10 && maxR >= 68;

  if (bestPrey && bestHunter && canSplitGeneral) {
    var splitR = bestHunter.radius * 0.7071;
    var preyD = dist(bestHunter.x, bestHunter.y, bestPreyPred.x, bestPreyPred.y);
    var splitReach = bestHunter.radius * 2.6 + 120;
    var splitWorth = bestPrey.mass >= 8;
    var splitKills = splitR > bestPrey.radius * 1.22;
    var inRange = preyD > bestHunter.radius + bestPrey.radius * 0.5 && preyD < splitReach;
    if (splitWorth && splitKills && inRange) {
      // 分裂后的碎片也不能立刻被别人吃掉
      var splitSafe = true;
      for (var si = 0; si < enemies.length; si++) {
        var se = enemies[si];
        if (se.id === bestPrey.id) continue;
        if (se.radius > splitR * 1.15 && dist(se.x, se.y, bestPreyPred.x, bestPreyPred.y) < 480) { splitSafe = false; break; }
      }
      // 分裂路径上不能有病毒
      if (splitSafe) {
        for (var sv = 0; sv < viruses.length; sv++) {
          var srv = viruses[sv];
          if (pointSegDist(srv.x, srv.y, bestHunter.x, bestHunter.y, bestPreyPred.x, bestPreyPred.y) < srv.radius + splitR + 10) { splitSafe = false; break; }
        }
      }
      if (splitSafe) doSplit = true;
    }
  }

  if (bestPrey && bestPreyPred) {
    // 追猎物：目标是预判位置。分裂时目标点就是分裂发射方向。
    if (doSplit) mem.lastSplitTick = tick;
    // 谨慎状态（附近有威胁但未到逃跑线）：猎物方向若与逃跑方向相反，缩短追击
    if (cautious) {
      var hx = bestPreyPred.x, hy = bestPreyPred.y;
      var toPreyX = hx - cx, toPreyY = hy - cy;
      var dot = toPreyX * fleeX + toPreyY * fleeY;
      if (dot < 0) {
        // 威胁在猎物那一侧：只追一半路，见好就收
        hx = cx + toPreyX * 0.5; hy = cy + toPreyY * 0.5;
        return finish(hx, hy, false);
      }
    }
    return finish(bestPreyPred.x, bestPreyPred.y, doSplit);
  }

  // ---------- 6. 吃食：追食物最密的团块中心 ----------
  var foodTarget = chooseFoodTarget();
  if (foodTarget) {
    // 大质量时，食物团够密、够远、周围干净，可以分裂抢食加速长大
    if (!bestPrey && canSplitGeneral && totalMass > 250 && cells.length <= 4 && maxR > 90) {
      var fd2 = dist(cx, cy, foodTarget.x, foodTarget.y);
      if (fd2 > 260 && fd2 < 700) {
        var splitR2 = maxR * 0.7071;
        var foodSplitSafe = true;
        for (var fs = 0; fs < enemies.length; fs++) {
          var fse = enemies[fs];
          if (fse.radius > splitR2 * 1.15 && dist(fse.x, fse.y, foodTarget.x, foodTarget.y) < 550) { foodSplitSafe = false; break; }
        }
        if (foodSplitSafe) {
          for (var fv = 0; fv < viruses.length; fv++) {
            var fvv = viruses[fv];
            if (dist(fvv.x, fvv.y, foodTarget.x, foodTarget.y) < fvv.radius + maxR + 40) { foodSplitSafe = false; break; }
          }
        }
        if (foodSplitSafe) {
          mem.lastSplitTick = tick;
          return finish(foodTarget.x, foodTarget.y, true);
        }
      }
    }
    if (cautious) {
      // 有威胁但不致命：食物方向顺着逃跑方向才去，逆着就先拉开距离
      var fdx = foodTarget.x - cx, fdy = foodTarget.y - cy;
      if (fdx * fleeX + fdy * fleeY < 0) {
        var ft2 = fleeTarget();
        // 逃跑目标与食物目标折中：逃 70%，吃 30%
        return finish(ft2.x * 0.7 + foodTarget.x * 0.3, ft2.y * 0.7 + foodTarget.y * 0.3, false);
      }
    }
    return finish(foodTarget.x, foodTarget.y, false);
  }

  // ---------- 7. 视野内无食物、无猎物：巡游找食 ----------
  // 先向地图中心靠（食物与玩家都多），中心附近则缓慢环形巡游。
  var dc = dist(cx, cy, centerX, centerY);
  var tx, ty;
  if (dc > Math.min(mapW, mapH) * 0.28) {
    tx = centerX; ty = centerY;
  } else {
    mem.wander += 0.10;
    tx = cx + Math.cos(mem.wander) * 650;
    ty = cy + Math.sin(mem.wander) * 650;
    tx = clamp(tx, minX + maxR + 10, maxX - maxR - 10);
    ty = clamp(ty, minY + maxR + 10, maxY - maxR - 10);
  }
  // 卡住检测：目标很远但质心几乎没动，换个方向
  var moved = dist(cx, cy, mem.lastCx, mem.lastCy);
  if (mem.lastCx !== 0 || mem.lastCy !== 0) {
    if (moved < 6) { mem.stuck++; if (mem.stuck > 3) { mem.wander += 1.3; mem.stuck = 0; } }
    else mem.stuck = 0;
  }
  mem.lastCx = cx; mem.lastCy = cy;
  return finish(tx, ty, false);

  // ---------- 辅助函数 ----------
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function pointSegDist(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var len2 = dx * dx + dy * dy;
    var t = len2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / len2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    var qx = x1 + t * dx, qy = y1 + t * dy;
    var ex = px - qx, ey = py - qy;
    return Math.sqrt(ex * ex + ey * ey);
  }

  function chooseFoodTarget() {
    // 候选：食物 + 吐出的小球（质量更高，优先）
    var items = [];
    for (var fi = 0; fi < foods.length; fi++) items.push(foods[fi]);
    for (var ej = 0; ej < ejected.length; ej++) items.push(ejected[ej]);
    if (!items.length) return null;
    // 食物太多时只看离我最近的 80 颗，避免 O(n^2) 超时
    if (items.length > 80) {
      items.sort(function (a, b) {
        return (dist(a.x, a.y, cx, cy) - dist(b.x, b.y, cx, cy));
      });
      items = items.slice(0, 80);
    }
    var best = null, bestScore = -1, bestAnchor = null;
    for (var ai = 0; ai < items.length; ai++) {
      var a = items[ai];
      // 以 a 为锚，统计 170px 内团块的总质量、数量与质心
      var cm = 0, cn = 0, sx = 0, sy = 0;
      for (var bi = 0; bi < items.length; bi++) {
        var b = items[bi];
        if (dist(a.x, a.y, b.x, b.y) <= 170) {
          cm += (b.mass || 0.5); cn++;
          sx += b.x; sy += b.y;
        }
      }
      var ccx = sx / cn, ccy = sy / cn;
      var d = dist(cx, cy, ccx, ccy);
      var score = (cm + 2) / (d + 80) * (1 + 0.08 * Math.min(cn, 12));
      // 团块中心离病毒太近：大球会被炸，扣分；小球无所谓
      for (var vi2 = 0; vi2 < viruses.length; vi2++) {
        var vir2 = viruses[vi2];
        if (maxR > vir2.radius * 0.85 && dist(ccx, ccy, vir2.x, vir2.y) < vir2.radius + maxR * 0.7 + 20) score *= 0.25;
      }
      if (score > bestScore) { bestScore = score; best = { x: ccx, y: ccy }; bestAnchor = a; }
    }
    if (best) {
      // 团块质心若落在我身体里（食物把我围住了），原地不动就吃不到
      // 外圈的食物：改以该团块里离我最远的一颗为目标，穿团而过。
      if (dist(best.x, best.y, cx, cy) < maxR && bestAnchor) {
        var far = null, farD = -1;
        for (var fi2 = 0; fi2 < items.length; fi2++) {
          var it = items[fi2];
          if (dist(it.x, it.y, bestAnchor.x, bestAnchor.y) <= 170) {
            var dd2 = dist(it.x, it.y, cx, cy);
            if (dd2 > farD) { farD = dd2; far = it; }
          }
        }
        if (far && farD > maxR * 0.5) best = { x: far.x, y: far.y };
      }
      mem.lastFoodX = best.x; mem.lastFoodY = best.y;
    }
    return best;
  }

  function finish(x, y, split) {
    // 最终钳制与合法性检查；病毒紧急避让：若目标点正撞向病毒，
    // 且我有分身会被炸，沿切线方向偏开目标。
    if (!isFinite(x)) x = cx;
    if (!isFinite(y)) y = cy;
    for (var vi3 = 0; vi3 < viruses.length; vi3++) {
      var vir3 = viruses[vi3];
      if (maxR <= vir3.radius * 0.85) continue;
      var dToV = dist(x, y, vir3.x, vir3.y);
      var dangerR = vir3.radius + maxR * 0.6;
      if (dToV < dangerR && dist(cx, cy, vir3.x, vir3.y) < vir3.radius + maxR + 120) {
        var awayX = (cx - vir3.x) / Math.max(1, dist(cx, cy, vir3.x, vir3.y));
        var awayY = (cy - vir3.y) / Math.max(1, dist(cx, cy, vir3.x, vir3.y));
        x = cx + awayX * 500 - (y - cy) * 0.3;
        y = cy + awayY * 500 + (x - cx) * 0.3;
      }
    }
    x = clamp(x, minX + 5, maxX - 5);
    y = clamp(y, minY + 5, maxY - 5);
    return { x: x, y: y, split: !!split, eject: false };
  }
}

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
