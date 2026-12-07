"use strict";

/* =====================================================================
 *  球场 · 模型策略竞技场  —— 综合型参赛选手
 *  入口：decide(state, memory) -> { x, y, split, eject }
 *
 *  设计取向：先活下去，再滚雪球，最后咬人。
 *   1. 威胁分级：只有"半径够大能吃我"的对手才算硬威胁，按团体距离判定
 *      恐慌（离我最近的分身 vs 主球），避免多分身时漏判。
 *   2. 统一目标点：所有分身朝同一质量加权质心方向推进，天然聚拢；
 *      目标点再按"路径不越界、不撞病毒"做几何修正。
 *   3. 速度跟踪：用 memory 记录每个对手 id 的去向，算出每帧位移，
 *      追击与逃跑都带一点预判，避免追尾灯。
 *   4. 分裂击杀：只有"分裂出来的每一块仍稳吃对方"、"周围没有更大的
 *      威胁"、"本体已经聚拢"时才分裂，且带冷却，绝不乱分裂。
 *   5. 病毒：自己够大就绕开（怕被炸），自己比病毒小就借它当掩体挡追兵。
 *   6. 末期限时：领先时转保守，放弃猎杀、只吃食物，把名次守住。
 *
 *  全部同步、纯函数式、无随机数、无外部依赖；任何异常回退为"原地待命"。
 * ===================================================================== */

/* ---------------------------- 常量 ---------------------------- */

var EAT_RATIO = 1.15;          // 半径优势阈值（吃掉对方所需）
var SPLIT_MIN_RADIUS = 59.16;  // 允许分裂的最小半径（质量约 35）
var MAX_CELLS_TO_SPLIT = 2;    // 分身数超过此值不再分裂
var SPLIT_COOLDOWN = 40;       // 分裂冷却（帧）
var EJECT_COOLDOWN = 40;       // 吐球冷却（帧）

/* ---------------------------- 基础工具 ---------------------------- */

function num(v, dflt) {
  return (typeof v === "number" && isFinite(v)) ? v : dflt;
}

function clampNum(v, lo, hi) {
  if (!isFinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

function distTo(ax, ay, bx, by) {
  var dx = ax - bx;
  var dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}

/* 多分身时，某点到"最近分身"的距离（用于团体威胁感知） */
function nearestCellDist(cells, x, y) {
  var best = Infinity;
  for (var i = 0; i < cells.length; i++) {
    var c = cells[i];
    var d = distTo(num(c.x, 0), num(c.y, 0), x, y);
    if (d < best) best = d;
  }
  return best === Infinity ? 0 : best;
}

/* 多分身时，某点到各分身的平均距离（觅食时衡量整体通勤成本） */
function meanCellDist(cells, x, y) {
  var n = cells.length;
  if (n === 0) return 0;
  var s = 0;
  for (var i = 0; i < n; i++) {
    s += distTo(num(cells[i].x, 0), num(cells[i].y, 0), x, y);
  }
  return s / n;
}

/* 威胁清单里有没有东西贴着 (x,y) —— 用来否决危险区域里的诱饵 */
function threatNear(threats, x, y, baseRange) {
  for (var i = 0; i < threats.length; i++) {
    var t = threats[i];
    var r = baseRange > t.r * 3 ? baseRange : t.r * 3;
    var dx = x - t.x;
    var dy = y - t.y;
    if (dx * dx + dy * dy < r * r) return true;
  }
  return false;
}

function countThreatsWithin(threats, x, y, r) {
  var n = 0;
  var r2 = r * r;
  for (var i = 0; i < threats.length; i++) {
    var t = threats[i];
    var dx = t.x - x;
    var dy = t.y - y;
    if (dx * dx + dy * dy <= r2) n++;
  }
  return n;
}

/* ---------------------------- 记忆 ---------------------------- */

function getMem(memory) {
  var m = (memory && typeof memory === "object") ? memory : {};
  var s = m.__arena1;
  if (!s || typeof s !== "object") {
    s = {
      track: {},        // 对手 id -> { x, y, t, vx, vy }（逐帧速度）
      decisions: 0,     // 本局决策计数（用于节流清理）
      focusId: -1,      // 当前锁定的目标 id（防抖）
      lastSplit: -9999,
      lastEject: -9999,
      maxEnemyMass: 0,  // 本局见过的最大对手总质量
      wander: 0.7,      // 空视野巡游相位
      fleeing: false,   // 上一帧是否处于逃跑态（迟滞用）
      escapeAng: null   // 上一帧的逃跑朝向（贴墙滑行时保持连续）
    };
    m.__arena1 = s;
  }
  if (!s.track || typeof s.track !== "object") s.track = {};
  return s;
}

/* 用相邻两次观测的位移差估计对手每帧速度 */
function updateTrack(mem, state) {
  var vis = state.visible || [];
  var tick = num(state.tick, 0);
  var t = mem.track;
  for (var i = 0; i < vis.length; i++) {
    var o = vis[i];
    if (!o || o.type !== "player") continue;
    var ox = num(o.x, 0);
    var oy = num(o.y, 0);
    var rec = t[o.id];
    if (!rec) {
      t[o.id] = { x: ox, y: oy, t: tick, vx: 0, vy: 0 };
    } else {
      var dt = tick - rec.t;
      if (dt > 0) {
        rec.vx = (ox - rec.x) / dt;
        rec.vy = (oy - rec.y) / dt;
      }
      rec.x = ox;
      rec.y = oy;
      rec.t = tick;
    }
  }
  /* 每 ~25 次决策清理一次陈旧记录，避免 memory 无限膨胀 */
  if (mem.decisions % 25 === 0) {
    for (var k in t) {
      if (tick - t[k].t > 400) delete t[k];
    }
  }
}

/* 沿某个方向还能走多远（撞到内边界为止） */
function roomAlong(x, y, ux, uy, minX, maxX, minY, maxY, pad) {
  var t = 1e9;
  if (ux > 1e-9) {
    var tx = (maxX - pad - x) / ux;
    if (tx < t) t = tx;
  } else if (ux < -1e-9) {
    var tx2 = (minX + pad - x) / ux;
    if (tx2 < t) t = tx2;
  }
  if (uy > 1e-9) {
    var ty = (maxY - pad - y) / uy;
    if (ty < t) t = ty;
  } else if (uy < -1e-9) {
    var ty2 = (minY + pad - y) / uy;
    if (ty2 < t) t = ty2;
  }
  if (t < 0) t = 0;
  return t;
}

/* 角度差归一化到 (-pi, pi] */
function angDiff(a, b) {
  var d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

/* ------------------------ 逃跑方向 ------------------------ */
/* 分三步，专门解决"朝墙角直线跑 -> 被按在角上吃掉"这个最致命的死法：
 *   1) 加权排斥向量得到"背离追兵"的基准方向（近的、大的权重高）；
 *   2) 若沿基准方向前方空间不足（快到墙/角），把方向旋转 ±90° 换成
 *      切向滑行，选"端点离追兵更远"的那一侧 —— 变成绕圈放风筝；
 *   3) 在最终基准方向附近小范围搜索，并给"上一帧的逃跑方向"加连续性
 *      奖励，让选手贴墙滑行时方向稳定，不会左右抖动原地等死。 */
function bestEscapeDir(x, y, threats, mapDiag, minX, maxX, minY, maxY, pad, prevAng) {
  var n = threats.length;
  var rx = 0;
  var ry = 0;
  var i;

  for (i = 0; i < n; i++) {
    var t = threats[i];
    var dx = x - t.x;
    var dy = y - t.y;
    var d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1) {
      dx = 0;
      dy = -1;
      d = 1;
    }
    var w = (t.r * t.r + 200) / (d * d + 100);   // 近且大 -> 权重高
    rx += (dx / d) * w;
    ry += (dy / d) * w;
  }
  if ((rx * rx + ry * ry) < 1e-9) {
    rx = 0;
    ry = -1;
  }
  var rl = Math.sqrt(rx * rx + ry * ry);
  rx /= rl;
  ry /= rl;

  var step = mapDiag * 0.16;
  if (step < 150) step = 150;
  var cap = step * 2.2;
  var base = Math.atan2(ry, rx);

  /* --- 第二步：前方空间不够就改成切向滑行 --- */
  var room = roomAlong(x, y, rx, ry, minX, maxX, minY, maxY, pad);
  if (room < step * 1.35 && room < mapDiag * 0.45) {
    var sideA = { x: -ry, y: rx };
    var sideB = { x: ry, y: -rx };
    var roomA = roomAlong(x, y, sideA.x, sideA.y, minX, maxX, minY, maxY, pad);
    var roomB = roomAlong(x, y, sideB.x, sideB.y, minX, maxX, minY, maxY, pad);
    var scA = 0;
    var scB = 0;
    for (i = 0; i < n; i++) {
      var ta = threats[i];
      var ax2 = x + sideA.x * step - ta.x;
      var ay2 = y + sideA.y * step - ta.y;
      var bx2 = x + sideB.x * step - ta.x;
      var by2 = y + sideB.y * step - ta.y;
      var da = Math.sqrt(ax2 * ax2 + ay2 * ay2);
      var db = Math.sqrt(bx2 * bx2 + by2 * by2);
      scA += da < cap ? da : cap;
      scB += db < cap ? db : cap;
    }
    scA += (roomA < step ? roomA : step) * 0.9;
    scB += (roomB < step ? roomB : step) * 0.9;
    var pick = scA >= scB ? sideA : sideB;
    if (Math.max(roomA, roomB) > room) {
      rx = pick.x;
      ry = pick.y;
      base = Math.atan2(ry, rx);
    }
  }

  var offs = [0, 0.26, -0.26, 0.52, -0.52, 0.87, -0.87, 1.22, -1.22, 1.75, -1.75, 2.5, -2.5];
  var cands = new Array(offs.length);
  for (var k = 0; k < offs.length; k++) cands[k] = base + offs[k];

  var hasPrev = (typeof prevAng === "number" && isFinite(prevAng));
  if (hasPrev) cands.push(prevAng);

  var bestAng = base;
  var bestScore = -Infinity;

  for (var ci = 0; ci < cands.length; ci++) {
    var ang = cands[ci];
    var ux = Math.cos(ang);
    var uy = Math.sin(ang);
    var ex = x + ux * step;
    var ey = y + uy * step;
    var score = 0;

    for (i = 0; i < n; i++) {
      var tt = threats[i];
      var dd = Math.sqrt((ex - tt.x) * (ex - tt.x) + (ey - tt.y) * (ey - tt.y));
      score += dd < cap ? dd : cap;
    }

    /* 出界重罚：贴墙滑可以，撞墙不行 */
    var outX = Math.max(0, (minX + pad) - ex, ex - (maxX - pad));
    var outY = Math.max(0, (minY + pad) - ey, ey - (maxY - pad));
    score -= (outX + outY) * 8;

    /* 靠墙轻罚：越是往墙根贴，越倾向先离开墙 */
    var roomX = Math.min(ex - minX, maxX - ex);
    var roomY = Math.min(ey - minY, maxY - ey);
    var rmin = (roomX < roomY ? roomX : roomY) - pad * 4;
    if (rmin < 0) score += rmin * 1.5;

    /* 连续性：沿用上一帧的逃跑方向有奖励，贴墙滑行时才不会左右抖 */
    if (hasPrev) {
      var dif = Math.abs(angDiff(ang, prevAng));
      score += step * 0.55 * (1 - (dif < 1.4 ? dif : 1.4) / 1.4);
    }

    if (score > bestScore) {
      bestScore = score;
      bestAng = ang;
    }
  }
  return { x: Math.cos(bestAng), y: Math.sin(bestAng), ang: bestAng };
}

/* ------------------------ 病毒掩体 ------------------------ */
/* 自己还吃不动病毒时，躲到病毒背后来挡追兵：目标点取"病毒外侧"。 */
function pickVirusShield(viruses, gx, gy, dir, maxR) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    if (maxR >= vr * 1.10) continue;      // 自己会误吞它，不能用
    var vx = num(v.x, gx) - gx;
    var vy = num(v.y, gy) - gy;
    var d = Math.sqrt(vx * vx + vy * vy);
    if (d < 1 || d > 460) continue;
    var dot = (vx * dir.x + vy * dir.y) / d;
    if (dot < 0.55) continue;             // 必须大致在逃跑方向前方
    var sc = dot - d / 900;
    if (sc > bestScore) {
      bestScore = sc;
      best = v;
    }
  }
  if (!best) return null;
  var off = num(best.radius, 0) + maxR + 12;
  return {
    x: num(best.x, gx) + dir.x * off,
    y: num(best.y, gy) + dir.y * off
  };
}

/* ------------------------ 病毒绕行 ------------------------ */
/* 自己够大时病毒是炸弹：如果直线路径会擦到它，把目标点垂直推开。 */
function avoidViruses(viruses, sx, sy, tx, ty, maxR) {
  var px = tx;
  var py = ty;
  var ax = tx - sx;
  var ay = ty - sy;
  var l2 = ax * ax + ay * ay;
  if (l2 < 1) return { x: px, y: py };
  var len = Math.sqrt(l2);

  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    if (maxR < vr * 1.10) continue;       // 吃不到，当它不存在
    var vx = num(v.x, 0);
    var vy = num(v.y, 0);

    var t = ((vx - sx) * ax + (vy - sy) * ay) / l2;
    if (t <= 0 || t >= 1.02) continue;    // 只在路径中段才躲

    var kx = sx + ax * t;
    var ky = sy + ay * t;
    var dx = kx - vx;
    var dy = ky - vy;
    var d = Math.sqrt(dx * dx + dy * dy);
    var need = vr + maxR * 0.9 + 6;
    if (d >= need) continue;

    var nx;
    var ny;
    if (d > 0.01) {
      nx = dx / d;
      ny = dy / d;
    } else {
      nx = -ay / len;
      ny = ax / len;
    }
    var push = (need - d) + 10;
    px += nx * push;
    py += ny * push;
  }
  return { x: px, y: py };
}

/* 分裂会把半块球甩出去，如果甩的方向上正好有会被吞掉的病毒，
 * 那一下等于自己撞雷，必须提前否决 */
function virusInLaunchPath(viruses, x, y, dx, dy, maxR, halfR) {
  var len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1) return false;
  var ux = dx / len;
  var uy = dy / len;
  var reach = maxR * 4.2;
  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    if (halfR < vr * 1.10) continue;      // 分裂后的小块吞不掉它，无害
    var vx = num(v.x, 0) - x;
    var vy = num(v.y, 0) - y;
    var t = vx * ux + vy * uy;
    if (t < 0 || t > reach) continue;
    var perp = Math.abs(vx * uy - vy * ux);
    if (perp < vr + halfR + 25) return true;
  }
  return false;
}

/* 某个坐标是否已经贴到"我吞得起"的病毒的危险圈里（觅食时用来否决诱饵） */
function riskyVirusNear(viruses, x, y, maxR, extra) {
  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    if (maxR < vr * 1.10) continue;
    var need = vr + maxR + extra;
    var dx = x - num(v.x, 0);
    var dy = y - num(v.y, 0);
    if (dx * dx + dy * dy < need * need) return true;
  }
  return false;
}

/* 近身排斥力场：病毒一旦贴住身体，单靠"路径避让"来不及，必须直接把
 * 目标点往外推。距离越近推力越大，保证大球不会一头扎进病毒被炸开。 */
function virusRepelPush(viruses, cells, gx, gy, tx, ty) {
  var px = tx;
  var py = ty;
  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    var vx0 = num(v.x, 0);
    var vy0 = num(v.y, 0);

    /* 用"离这颗病毒最近、且吞得掉它的那个分身"来算推力：
     * 多分身散开时，只看质心会漏掉贴在最外侧的那一颗。 */
    var nearD = Infinity;
    var nearR = 0;
    var nearX = gx;
    var nearY = gy;
    for (var c = 0; c < cells.length; c++) {
      var cell = cells[c];
      var cr = num(cell.radius, 0);
      if (cr < vr * 1.10) continue;
      var cxp = num(cell.x, gx);
      var cyp = num(cell.y, gy);
      var cd = Math.sqrt((cxp - vx0) * (cxp - vx0) + (cyp - vy0) * (cyp - vy0));
      if (cd < nearD) {
        nearD = cd;
        nearR = cr;
        nearX = cxp;
        nearY = cyp;
      }
    }
    if (nearR <= 0) continue;

    var dx = nearX - vx0;
    var dy = nearY - vy0;
    var dd = nearD;
    var safe = vr + nearR + 50;
    if (dd > safe * 1.9) continue;
    if (dd < 1) {
      dx = 1;
      dy = 0;
      dd = 1;
    }
    var k = (safe * 1.9 - dd) / (safe * 1.9);   // 0..1，越近越大
    var mag = k * safe * 2.2;
    px += (dx / dd) * mag;
    py += (dy / dd) * mag;
  }
  return { x: px, y: py };
}

/* ------------------------ 病毒弹（极小概率的高价值搏命） ------------------------ */
/* 被一个远大于自己的追兵逼到脸上、且我->它连线上恰好有病毒时，
 * 朝病毒吐球让它朝追兵发射；不满足条件一律不吐（吐球是净亏质量）。 */
function pickVirusShot(viruses, mainX, mainY, mainR, threat) {
  var tx = threat.x - mainX;
  var ty = threat.y - mainY;
  var tl = Math.sqrt(tx * tx + ty * ty);
  if (tl < 1) return null;
  tx /= tl;
  ty /= tl;

  var best = null;
  var bestScore = 0;
  for (var i = 0; i < viruses.length; i++) {
    var v = viruses[i];
    var vr = num(v.radius, 0);
    if (mainR >= vr * 1.10) continue;     // 自己会吞掉，谈不上喂
    var dx = num(v.x, 0) - mainX;
    var dy = num(v.y, 0) - mainY;
    var d = Math.sqrt(dx * dx + dy * dy);
    if (d < 60 || d > 320) continue;
    var dot = (dx * tx + dy * ty) / d;
    if (dot < 0.86) continue;             // 必须几乎正好卡在连线上
    var sc = dot - d / 1000;
    if (sc > bestScore) {
      bestScore = sc;
      best = v;
    }
  }
  return best;
}

/* ---------------------------- 兜底 ---------------------------- */
function fallbackMove(state) {
  var x = 0;
  var y = 0;
  if (state && state.cells && state.cells.length > 0) {
    x = num(state.cells[0].x, 0);
    y = num(state.cells[0].y, 0);
  } else if (state && state.bounds) {
    x = (num(state.bounds.minX, 0) + num(state.bounds.maxX, 0)) * 0.5;
    y = (num(state.bounds.minY, 0) + num(state.bounds.maxY, 0)) * 0.5;
  }
  return { x: x, y: y, split: false, eject: false };
}

/* ============================== 主体 ============================== */

function think(state, memory) {
  var cells = state.cells;
  if (!cells || cells.length === 0) return fallbackMove(state);

  var b = state.bounds || {};
  var tick = num(state.tick, 0);
  var selfId = state.self;
  var mem = getMem(memory);
  mem.decisions++;

  var minX = num(b.minX, -2000);
  var maxX = num(b.maxX, 2000);
  var minY = num(b.minY, -2000);
  var maxY = num(b.maxY, 2000);
  var mapW = maxX - minX;
  var mapH = maxY - minY;
  if (!(mapW > 0)) mapW = 1;
  if (!(mapH > 0)) mapH = 1;
  var mapDiag = Math.sqrt(mapW * mapW + mapH * mapH);
  var cxMap = (minX + maxX) * 0.5;
  var cyMap = (minY + maxY) * 0.5;
  var pad = Math.max(10, Math.min(mapW, mapH) * 0.015);

  /* ---------- 1. 自身统计：质量加权质心 / 主球 / 最小分身 ---------- */
  var i, c, o;
  var n = cells.length;
  var myMass = 0;
  var gx = 0;
  var gy = 0;
  var maxR = 0;
  var minR = Infinity;
  var mainMass = -1;
  var mainX = 0;
  var mainY = 0;

  for (i = 0; i < n; i++) {
    c = cells[i];
    var cm = num(c.mass, 0);
    if (cm < 0) cm = 0;
    var cr = num(c.radius, 0);
    var cxp = num(c.x, 0);
    var cyp = num(c.y, 0);
    myMass += cm;
    gx += cxp * cm;
    gy += cyp * cm;
    if (cm > mainMass) {
      mainMass = cm;
      mainX = cxp;
      mainY = cyp;
    }
    if (cr > maxR) maxR = cr;
    if (cr < minR) minR = cr;
  }
  if (myMass <= 0) {
    myMass = n;
    gx = mainX * n;
    gy = mainY * n;
  }
  gx /= myMass;
  gy /= myMass;
  if (!isFinite(minR)) minR = maxR;
  if (mainMass < 0) mainMass = myMass;

  /* ---------- 2. 对手跟踪 + 分类 ---------- */
  updateTrack(mem, state);

  var vis = state.visible || [];
  var hardThreats = [];   // 半径够大、能吃掉我主球
  var softThreats = [];   // 只能吃掉我更小的分身
  var preys = [];         // 我主球稳吃
  var foods = [];
  var viruses = [];
  var ownerMass = {};
  var ownerMassArr = null;

  for (i = 0; i < vis.length; i++) {
    o = vis[i];
    if (!o) continue;

    if (o.type === "player") {
      if (o.owner === selfId) continue;
      var ox = num(o.x, 0);
      var oy = num(o.y, 0);
      var orad = num(o.radius, 0);
      if (orad < 0) orad = 0;
      var oMass = num(o.mass, 0);
      if (oMass < 0) oMass = 0;
      var rec = mem.track[o.id];
      var dMain = distTo(mainX, mainY, ox, oy);
      var dNear = nearestCellDist(cells, ox, oy);
      var item = {
        obj: o,
        x: ox,
        y: oy,
        r: orad,
        mass: oMass,
        vx: rec ? num(rec.vx, 0) : 0,
        vy: rec ? num(rec.vy, 0) : 0,
        d: dMain,                                   // 相对主球
        nd: (dMain + dNear) * 0.5                   // 团体威胁距离
      };

      if (orad >= maxR * EAT_RATIO * 0.985) {
        hardThreats.push(item);
      } else if (maxR >= orad * EAT_RATIO * 1.015) {
        preys.push(item);
      } else if (orad >= minR * EAT_RATIO * 1.015 && minR < maxR * 0.9) {
        softThreats.push(item);      // 碎片化时会被它逐个点名
      }

      var ok = o.owner;
      ownerMass[ok] = (ownerMass[ok] || 0) + oMass;
    } else if (o.type === "virus") {
      viruses.push(o);
    } else if (o.type === "food" || o.type === "ejected") {
      foods.push(o);
    }
  }

  /* 本局见过的最大对手总质量：用于末期限时判断自己是否领先 */
  for (var ok2 in ownerMass) {
    if (ownerMass[ok2] > mem.maxEnemyMass) mem.maxEnemyMass = ownerMass[ok2];
  }
  ownerMassArr = null;

  /* ---------- 3. 限时 / 领先判断 ---------- */
  var rem = state.remaining;
  var hasLimit = (typeof rem === "number" && isFinite(rem));
  var lateGame = hasLimit && rem <= 15;
  var leading = mem.maxEnemyMass > 0 && myMass >= mem.maxEnemyMass * 1.25;
  var cautious = lateGame && leading && myMass > 30;

  /* ---------- 4. 恐慌判定（带迟滞，避免"刚脱险就往回走"被反复纠缠） ---------- */
  var riskR = cautious ? 3.0 : 2.0;
  var panicThreat = null;
  var panicD = Infinity;
  var releaseK = mem.fleeing ? 1.6 : 1.0;   // 已经在逃 -> 要拉开更多才收手
  for (i = 0; i < hardThreats.length; i++) {
    var h = hardThreats[i];
    var range = (h.r + maxR) * riskR * releaseK + 45;
    if (h.nd < range && h.nd < panicD) {
      panicD = h.nd;
      panicThreat = h;
    }
  }
  var inPanic = panicThreat !== null;
  mem.fleeing = inPanic;

  var avoidList = hardThreats;
  if (cells.length > 1 && softThreats.length > 0) {
    avoidList = hardThreats.concat(softThreats);
  }

  /* ---------- 5. 决策分支 ---------- */
  var tx = gx;
  var ty = gy;
  var split = false;
  var eject = false;
  var mode = "idle";
  var bestScore = -1;
  var bestKind = "";
  var bestObj = null;

  /* ---- 5a. 逃跑优先 ---- */
  if (inPanic) {
    mode = "flee";
    var dir = bestEscapeDir(gx, gy, hardThreats, mapDiag, minX, maxX, minY, maxY, pad, mem.escapeAng);
    mem.escapeAng = dir.ang;
    var stepOut = mapDiag * 0.30;

    /* 借病毒挡枪：自己还小的时候很有效，且零成本 */
    var shield = pickVirusShield(viruses, gx, gy, dir, maxR);
    if (shield) {
      tx = shield.x;
      ty = shield.y;
    } else {
      tx = gx + dir.x * stepOut;
      ty = gy + dir.y * stepOut;
    }

    /* 贴脸了：主动分裂把一块甩出去，至少保住一半质量 */
    if (cells.length === 1 &&
        maxR >= SPLIT_MIN_RADIUS &&
        !cautious &&
        panicD < (panicThreat.r + maxR) * 1.35 &&
        tick - mem.lastSplit > SPLIT_COOLDOWN &&
        countThreatsWithin(hardThreats, mainX, mainY, mapDiag * 0.35) <= 1) {
      split = true;
      mem.lastSplit = tick;
    }
  } else {
    mem.escapeAng = null;          // 脱离逃跑态后不再延续旧朝向
    /* ---- 5b. 猎杀评分 ---- */
    var chaseRange = mapDiag * 0.28;
    var hardCap = 260 + maxR * 5;
    if (chaseRange > hardCap) chaseRange = hardCap;
    if (chaseRange < 150) chaseRange = 150;

    for (i = 0; i < preys.length; i++) {
      var pr = preys[i];
      if (pr.d > chaseRange) continue;
      if (threatNear(hardThreats, pr.x, pr.y, 240)) continue;

      var sc = (pr.mass * 2.2 + 14) / (pr.d + 65);

      /* 对方正在远离我 → 追不上，降权；正朝我撞过来 → 加权重 */
      var tdx = mainX - pr.x;
      var tdy = mainY - pr.y;
      var tlen = Math.sqrt(tdx * tdx + tdy * tdy);
      if (tlen < 1) tlen = 1;
      var closing = (pr.vx * tdx + pr.vy * tdy) / tlen;
      var trend = 1 + closing / 10;
      if (trend < 0.55) trend = 0.55;
      if (trend > 1.45) trend = 1.45;
      sc *= trend;

      if (pr.obj.id === mem.focusId) sc *= 1.18;

      if (sc > bestScore) {
        bestScore = sc;
        bestKind = "hunt";
        bestObj = pr;
      }
    }

    /* ---- 5c. 觅食评分 ---- */
    for (i = 0; i < foods.length; i++) {
      var f = foods[i];
      var fx = num(f.x, 0);
      var fy = num(f.y, 0);
      var fd = meanCellDist(cells, fx, fy);
      var fv = num(f.mass, 1);
      if (fv < 1) fv = 1;
      if (f.type === "ejected") fv *= 2.2;      // 别人吐出来的球更值钱
      var fsc = fv / (fd + 70);
      if (threatNear(avoidList, fx, fy, 150)) fsc *= 0.55;
      /* 这颗食物贴着会被我吞掉的病毒 -> 不值得拿命去换（被炸开等于送人头） */
      if (riskyVirusNear(viruses, fx, fy, maxR, maxR * 0.6 + 20)) fsc *= 0.12;
      if (f.id === mem.focusId) fsc *= 1.18;

      if (fsc > bestScore) {
        bestScore = fsc;
        bestKind = "food";
        bestObj = f;
      }
    }

    if (bestKind === "hunt") {
      /* ---- 5d. 追击：带速度预判 ---- */
      mode = "hunt";
      var target = bestObj;
      var lead = target.d * 0.10;
      if (lead > 18) lead = 18;
      tx = target.x + target.vx * lead;
      ty = target.y + target.vy * lead;

      /* 分裂击杀：每一块都要稳吃它，周围没有更大的威胁，本体已聚拢 */
      if (!cautious &&
          cells.length <= MAX_CELLS_TO_SPLIT &&
          mainMass > 0 &&
          minR >= maxR * 0.72 &&
          maxR >= SPLIT_MIN_RADIUS &&
          tick - mem.lastSplit > SPLIT_COOLDOWN) {
        var halfR = minR / Math.SQRT2;
        if (halfR >= target.r * EAT_RATIO * 1.06 &&
            target.d < maxR * 3.2 + target.r &&
            target.d > maxR * 1.05 &&
            !threatNear(hardThreats, mainX, mainY, 240 + maxR * 2.5) &&
            !virusInLaunchPath(viruses, mainX, mainY, target.x - mainX, target.y - mainY, maxR, halfR)) {
          split = true;
          mem.lastSplit = tick;
        }
      }
    } else if (bestKind === "food") {
      mode = "forage";
      tx = num(bestObj.x, gx);
      ty = num(bestObj.y, gy);
    } else {
      /* ---- 5e. 视野空：绕中腹巡游，别杵着不动 ---- */
      mode = "idle";
      mem.wander += 0.12;
      if (distTo(gx, gy, cxMap, cyMap) > mapDiag * 0.30) {
        tx = cxMap;
        ty = cyMap;
      } else {
        tx = cxMap + Math.cos(mem.wander) * mapW * 0.22;
        ty = cyMap + Math.sin(mem.wander) * mapH * 0.22;
      }
    }

    if (bestObj) mem.focusId = bestObj.id;
  }

  /* ---------- 6. 病毒绕行 + 病毒弹 ---------- */
  if (mode !== "flee") {
    var adjusted = avoidViruses(viruses, gx, gy, tx, ty, maxR);
    tx = adjusted.x;
    ty = adjusted.y;
  }
  /* 无论什么模式，只要身边就有"我吞得起"的病毒，先把目标点往外顶开 */
  var pushed = virusRepelPush(viruses, cells, gx, gy, tx, ty);
  tx = pushed.x;
  ty = pushed.y;

  if (mode === "flee" && cells.length === 1 &&
             panicThreat &&
             mainMass > 70 &&
             panicThreat.mass >= myMass * 1.5 &&
             tick - mem.lastEject > EJECT_COOLDOWN) {
    var shot = pickVirusShot(viruses, mainX, mainY, maxR, panicThreat);
    if (shot) {
      tx = num(shot.x, tx);
      ty = num(shot.y, ty);
      eject = true;
      mem.lastEject = tick;
    }
  }

  /* 分身过多（多是炸开或连分导致）时先收拢阵型，别让碎片被逐个点名 */
  if (mode !== "flee" && cells.length >= 3) {
    tx = gx + (tx - gx) * 0.45;
    ty = gy + (ty - gy) * 0.45;
  }

  /* ---------- 7. 收口：边界裁剪 + 数值保险 ---------- */
  tx = clampNum(tx, minX + pad, maxX - pad);
  ty = clampNum(ty, minY + pad, maxY - pad);
  if (!isFinite(tx)) tx = gx;
  if (!isFinite(ty)) ty = gy;

  return { x: tx, y: ty, split: split, eject: eject };
}

/* ---------------------------- 入口 ---------------------------- */
function decide(state, memory) {
  try {
    return think(state, memory);
  } catch (err) {
    return fallbackMove(state);
  }
}