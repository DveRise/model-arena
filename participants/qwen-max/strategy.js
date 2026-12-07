/* =============================================================================
 * 球场 · 模型策略竞技场 —— 参赛选手
 * 署名：千问Go！（阿里巴巴）
 *
 * 打法：效率发育为纲 · 可追击才躲 · 占优就收割 · 分裂斩首
 *
 * 设计依据（均由规则推导，不依赖运气）：
 *  A. 结算按存活者总质量排序，「每秒净增长」是第一优先级；一次吞人抵得上成百
 *     上千颗食物，所以猎杀窗口必须抓，但任何战斗都要先算账再动手。
 *  B. 吞噬需要半径 ≥ 1.15 倍且贴身；大球更慢。因此「比我大但追不上我」的对手
 *     并不致命 —— 本策略把危险定义为「追得上我」或「能分裂突进到我」，
 *     而不是单纯比我大。这避免了整张图都判为危险、只会绕路不吃东西的通病。
 *  C. 分裂可向目标射出约一半质量（原球半径 ≥ 59.16），慢的大球也能突进咬人，
 *     所以半径达到分裂线的对手单独加权躲避。
 *  D. 对手分裂后单块半径约 ×0.707，若我方更大就是送菜。用记忆检测「同 owner
 *     分身数突增」「本帧新出现且能吃的小块」，抓这 1~2 秒的反吃窗口。
 *  E. 吐球损失自身质量，分裂后无法立刻合并 —— 默认全程不吐球；分裂仅用于
 *     确认能收割的斩首，且领先收尾期禁用。
 *  F. 追击容易隧道视野，所以每次决策都重算威胁，被盯上立刻弃猎转逃。
 *
 * 健壮性：ES5 语法、纯同步、零外部依赖；decide 整体 try/catch，异常时仍返回
 * 合法坐标，绝不因脚本报错白送一条命。空视野、多分身、不限时均已覆盖。
 * ========================================================================== */

var CFG = {
  EAT: 1.15,          // 规则：吞噬所需半径比
  PREY: 1.19,         // 我方猎杀所需半径比（留贴身后安全余量）
  THREAT: 1.17,       // 对手达到此半径比才成为候选威胁
  DOMINATE: 1.34,     // 我方达到此比 => 优势碾压，主动收割
  VIRUS: 1.10,        // 我方达病毒半径此倍数才可能被吞炸
  SPLIT_R: 59.16,     // 规则：分裂所需最小原球半径
  SPLIT_CELLS: 5,     // 分身数超过此值不再分裂
  RAYS: 16,           // 绕行搜索方向采样数
  SMOOTH: 0.55,       // 方向平滑（越大越跟手）
  LOOK: 1.15          // 对手位置预判秒数
};

/* ------------------------------ 基础工具 ------------------------------ */

function num(v, d) { return (typeof v === "number" && isFinite(v)) ? v : d; }
function dist(ax, ay, bx, by) {
  var dx = num(ax, 0) - num(bx, 0), dy = num(ay, 0) - num(by, 0);
  return Math.sqrt(dx * dx + dy * dy);
}
function clamp(v, lo, hi) { v = num(v, lo); return v < lo ? lo : (v > hi ? hi : v); }
function r2m(r) { r = num(r, 0); return r > 0 ? (r * r) / 100 : 0; }
var TAU = 6.283185307179586;

/* 速度经验模型：只用于「能否追上 / 还需几秒」的相对估算 */
function speedOf(r) { return 190 * Math.pow(31.6 / (r > 4 ? r : 4), 0.42); }

function angDiff(a, b) {
  var d = a - b;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return d;
}

/* ------------------------------ 感知与记忆 ------------------------------ */

/* 按物体 id 记住上一帧：推算速度、识别分裂碎块 */
function observe(mem, foes, t, dt, myMaxR) {
  if (!mem.seen) mem.seen = {};
  var seen = mem.seen, groups = {}, inv = dt > 0.01 ? 1 / dt : 5, i, f, rec, k;

  for (i = 0; i < foes.length; i++) {
    f = foes[i];
    var id = "o" + (f.id === undefined || f.id === null ? i : f.id);
    rec = seen[id];
    if (!rec) {
      rec = seen[id] = { x: f.x, y: f.y, r: num(f.radius, 20), m: num(f.mass, 1), vx: 0, vy: 0, t: t, owner: f.owner };
      // 突然出现的、我方能吃的小块 => 大概率刚分裂或被病毒炸开
      if (num(f.radius, 999) * CFG.EAT <= myMaxR && t > 0.6) rec.bonus = true;
    } else {
      var nvx = (f.x - rec.x) * inv, nvy = (f.y - rec.y) * inv;
      var cap = 900, sp = Math.sqrt(nvx * nvx + nvy * nvy);
      if (sp > cap) { nvx = nvx * cap / sp; nvy = nvy * cap / sp; }
      rec.vx = rec.vx * 0.4 + nvx * 0.6;
      rec.vy = rec.vy * 0.4 + nvy * 0.6;
      rec.x = f.x; rec.y = f.y;
      rec.r = num(f.radius, rec.r); rec.m = num(f.mass, rec.m);
      rec.t = t; rec.owner = f.owner;
      if (rec.r * CFG.EAT <= myMaxR) rec.bonus = true;
    }
    var g = groups[f.owner];
    if (!g) g = groups[f.owner] = { owner: f.owner, n: 0, maxR: 0, mass: 0, cells: [] };
    g.n++; g.mass += rec.m;
    if (rec.r > g.maxR) g.maxR = rec.r;
    g.cells.push(rec);
  }

  /* 分裂事件：同一 owner 分身数突增且最大半径回落 */
  if (!mem.prev) mem.prev = {};
  if (!mem.hot) mem.hot = {};
  for (k in groups) {
    if (!groups.hasOwnProperty(k)) continue;
    var p = mem.prev[k];
    if (p && groups[k].n >= p.n + 1 && groups[k].maxR < p.maxR * 0.92) mem.hot[k] = t;
    mem.prev[k] = { n: groups[k].n, maxR: groups[k].maxR };
  }
  for (k in mem.hot) if (mem.hot.hasOwnProperty(k) && t - mem.hot[k] > 1.8) delete mem.hot[k];

  if (mem.count === undefined) mem.count = 0;
  if (++mem.count > 400) {
    mem.count = 0;
    for (k in seen) if (seen.hasOwnProperty(k) && t - seen[k].t > 2) delete seen[k];
  }
  return groups;
}

/* ------------------------------ 威胁分层 ------------------------------ */

/* 核心判据：只有「追得上我」或「能分裂突进到我」的才算真威胁。
 * 比我大但追不上的球，只要我不主动撞它就没有危险，不必为它绕路。 */
function buildThreats(groups, ctx) {
  var out = [], k, g, i, c, ratio, gap, theirs, ttc;
  for (k in groups) {
    if (!groups.hasOwnProperty(k)) continue;
    g = groups[k];
    for (i = 0; i < g.cells.length; i++) {
      c = g.cells[i];
      ratio = c.r / ctx.minR;
      if (ratio < CFG.THREAT) continue;

      gap = dist(c.x, c.y, ctx.riskX, ctx.riskY) - c.r - ctx.minR;
      theirs = Math.max(speedOf(c.r), Math.sqrt(c.vx * c.vx + c.vy * c.vy));
      ttc = gap / Math.max(theirs - ctx.mySpeed, 18);

      var chaseable = ttc < 6 && theirs > ctx.mySpeed * 1.02;
      var splash = c.r >= CFG.SPLIT_R && gap < c.r * 9 + 240;
      if (!chaseable && !splash) continue;

      out.push({
        x: c.x, y: c.y, vx: c.vx, vy: c.vy, r: c.r, m: c.m, owner: c.owner,
        ratio: ratio, gap: gap, ttc: ttc, rec: c,
        w: (splash ? 1.3 : 0.95) * (0.8 + Math.min(1.6, ratio - 1) * 0.9)
      });
    }
  }
  out.sort(function (a, b) { return a.ttc - b.ttc; });
  return out;
}

function dangerAt(x, y, ctx, ignore) {
  var d = 0, i, th, gap, near, rel;
  for (i = 0; i < ctx.threats.length; i++) {
    th = ctx.threats[i];
    if (ignore && th.rec === ignore) continue;
    gap = dist(x, y, th.x + th.vx * CFG.LOOK, th.y + th.vy * CFG.LOOK) - th.r - ctx.minR;
    if (gap < 0) gap = 0;
    rel = th.r >= CFG.SPLIT_R ? 700 : speedOf(th.r);
    near = 1 - gap / (Math.max(rel, 140) * 1.35 + 90);
    if (near > 0) d += near * near * th.w;
  }

  /* 贴身碰撞风险（重要补漏）：对手即使追不上我，我自己撞上去照样被吃。
   * 因此对所有「能吃我」的分身保留一小段硬性斥力，但不做远距离绕行 ——
   * 这样既堵住送人头的漏洞，又不会像全局恐惧那样拖垮发育效率。 */
  for (i = 0; i < ctx.allFoes.length; i++) {
    var fo = ctx.allFoes[i];
    if (fo === ignore) continue;
    if (fo.r * CFG.EAT < ctx.minR) continue;      // 吃不掉我 => 不必排斥
    var fg = dist(x, y, fo.x, fo.y) - fo.r - ctx.minR;
    if (fg < 0) fg = 0;
    var hard = (fo.r >= CFG.SPLIT_R ? fo.r * 3 + 150 : fo.r * 1.6 + 60) * (ctx.early ? 1.9 : 1);
    var fn = 1 - fg / hard;
    if (fn > 0) d += fn * fn * (ctx.early ? 1.9 : 1.45);
  }

  for (i = 0; i < ctx.viruses.length; i++) {
    var v = ctx.viruses[i];
    if (ctx.minR < v.radius * CFG.VIRUS) continue;   // 吞不下就不算危险
    var vg = dist(x, y, v.x, v.y) - v.radius - ctx.minR;
    if (vg < 0) vg = 0;
    var vn = 1 - vg / (v.radius * 3.4 + 40);
    if (vn > 0) d += vn * vn * 0.7;
  }
  return d;
}

function wallAt(x, y, ctx) {
  var b = ctx.bounds, m = ctx.margin, p = 0;
  if (x < b.minX + m) p += (b.minX + m - x) / m;
  if (x > b.maxX - m) p += (x - (b.maxX - m)) / m;
  if (y < b.minY + m) p += (b.minY + m - y) / m;
  if (y > b.maxY - m) p += (y - (b.maxY - m)) / m;
  return p > 1 ? p : p * p;
}

/* ------------------------------ 发育：吃 ------------------------------ */

/* 发育评分：换算成「每秒质量收益」，与猎杀同台竞价 */
function pickFood(ctx) {
  var list = ctx.edibles, n = list.length;
  if (!n) return null;

  var cell = 200, grid = {}, i, j, f, key, g;
  for (i = 0; i < n; i++) {
    f = list[i];
    key = Math.floor(f.x / cell) + "," + Math.floor(f.y / cell);
    g = grid[key];
    if (!g) g = grid[key] = { m: 0 };
    g.m += num(f.mass, 0.2) * (f.type === "ejected" ? 1.5 : 1);
  }

  var best = null, bestRate = -1;
  for (i = 0; i < n; i++) {
    f = list[i];
    var dmin = 1e9;
    for (j = 0; j < ctx.cells.length; j++) {
      var dd = dist(f.x, f.y, ctx.cells[j].x, ctx.cells[j].y);
      if (dd < dmin) dmin = dd;
    }
    var cost = dmin * 0.85 + dist(f.x, f.y, ctx.cx, ctx.cy) * 0.15;

    var dens = 0, gx2 = Math.floor(f.x / cell), gy2 = Math.floor(f.y / cell), a, b;
    for (a = -1; a <= 1; a++) for (b = -1; b <= 1; b++) {
      g = grid[(gx2 + a) + "," + (gy2 + b)];
      if (g) dens += g.m;
    }
    /* 一次吃行程的收益 = 目标本身 + 顺路可扫到的邻格产出 */
    var haul = num(f.mass, 0.2) + 0.5 + Math.min(dens, 26) * 0.32;

    var time = cost / Math.max(ctx.mySpeed, 40) + 0.28;
    var rate = haul / time;

    var dg = dangerAt(f.x, f.y, ctx);
    if (dg > 0.3) rate *= 0.1;
    else rate *= 1 / (1 + dg * 2.4);
    if (wallAt(f.x, f.y, ctx) > 0.55) rate *= 0.55;

    if (rate > bestRate) { bestRate = rate; best = { x: f.x, y: f.y, rate: bestRate }; }
  }
  return best;
}

/* ------------------------------ 收割：猎 ------------------------------ */

function pickPrey(ctx) {
  var k, g, i, c, adv, gap, lead, px, py, best = null, bestRate = -1;
  var myS = ctx.mySpeed, dominate = ctx.maxR >= ctx.biggestFoe * CFG.DOMINATE;

  for (k in ctx.groups) {
    if (!ctx.groups.hasOwnProperty(k)) continue;
    g = ctx.groups[k];
    for (i = 0; i < g.cells.length; i++) {
      c = g.cells[i];
      adv = ctx.maxR / c.r;
      if (adv < CFG.PREY) continue;

      gap = dist(c.x, c.y, ctx.bigX, ctx.bigY) - c.r - ctx.maxR;
      var range = ctx.maxR * (dominate ? 26 : 17) + 520;
      if (gap > range) continue;

      var theirs = Math.max(speedOf(c.r), Math.sqrt(c.vx * c.vx + c.vy * c.vy));
      lead = clamp(gap / (myS > 1 ? myS : 1), 0, 1.1);
      px = c.x + c.vx * lead; py = c.y + c.vy * lead;

      var closing = (c.vx * (ctx.bigX - c.x) + c.vy * (ctx.bigY - c.y)) > 0;
      var gain = myS - theirs;
      var eta = gain > 10 ? gap / gain : 99;               // 纯追及耗时
      var hot = !!ctx.hot[k] || !!c.bonus;
      var b = ctx.bounds, w2 = ctx.margin * 1.5;
      var blocked = px < b.minX + w2 || px > b.maxX - w2 || py < b.minY + w2 || py > b.maxY - w2;

      if (dangerAt(px, py, ctx, c) > 0.45 && !hot) continue;

      /* 统一折算成「每秒质量收益」：
       * 耗时 = 追及时间（追不上则按逼近价值给固定成本）+ 收尾操作余量。
       * 被墙逼住、正朝我来、刚分裂的碎块都会显著缩短耗时。 */
      var time;
      if (hot) time = Math.max(0.35, gap / Math.max(myS, 60)) * 0.5;
      else if (eta < 99) time = eta;
      else time = gap / Math.max(myS * 0.7, 60) * (blocked ? 1.1 : 1.9);
      if (blocked) time *= 0.62;
      if (closing) time *= 0.78;
      if (dominate) time *= 0.8;
      if (ctx.splitReady && gap < ctx.maxR * 9) time *= 0.5;   // 分裂可瞬移半个身位
      time += 0.35;

      var rate = c.m / Math.max(time, 0.4);
      if (ctx.endgame && ctx.rank > 1) rate *= 1.6;            // 落后收尾，抢大额质量
      if (ctx.endgame && ctx.rank === 1) rate *= 0.35;         // 领先收尾，不冒险

      if (rate > bestRate) {
        bestRate = rate;
        best = { x: px, y: py, r: c.r, m: c.m, adv: adv, gap: gap, hot: hot, blocked: blocked,
                 closing: closing, rate: bestRate, rec: c, killable: eta < 3 || hot || blocked };
      }
    }
  }
  return best;
}

/* ------------------------------ 绕行搜索 ------------------------------ */

function steer(ctx, gx, gy, mode, ignore) {
  var ox = ctx.cx, oy = ctx.cy, L = ctx.probe;
  var want = (gx === null) ? null : Math.atan2(gy - oy, gx - ox);
  var best = -1e18, bestAng = want === null ? (ctx.mem.turn || 0) : want;
  var half = Math.floor(CFG.RAYS / 2), k, ang;

  for (k = 0; k < CFG.RAYS; k++) {
    if (want === null) ang = (TAU * k) / CFG.RAYS;
    else ang = want + ((k % 2 === 0 ? 1 : -1) * (Math.PI / 2)) * (Math.floor((k + 1) / 2) / half);

    var x1 = ox + Math.cos(ang) * L * 0.45, y1 = oy + Math.sin(ang) * L * 0.45;
    var x2 = ox + Math.cos(ang) * L, y2 = oy + Math.sin(ang) * L;

    var dn = dangerAt(x1, y1, ctx, ignore) * 0.42 + dangerAt(x2, y2, ctx, ignore) * 0.9;
    var wl = wallAt(x2, y2, ctx) * (mode === "flee" ? 1.7 : 1.05) + wallAt(x1, y1, ctx) * 0.5;
    var al = want !== null ? Math.cos(angDiff(ang, want))
                           : 0.3 + 0.5 * Math.cos(angDiff(ang, ctx.centerAng));

    var sc = al * (mode === "flee" ? 0.7 : 1.5) - dn - wl;
    if (sc > best) { best = sc; bestAng = ang; }
  }

  if (typeof ctx.mem.turn === "number") {
    // 逃命时放宽平滑，允许急转；平时保持平滑以免意图被对手读出
    var w = mode === "flee" ? 0.82 : CFG.SMOOTH;
    bestAng = ctx.mem.turn + angDiff(bestAng, ctx.mem.turn) * w;
  }
  ctx.mem.turn = bestAng;
  return { x: ox + Math.cos(bestAng) * L, y: oy + Math.sin(bestAng) * L };
}

/* ------------------------------ 分裂斩首 ------------------------------ */

function wantSplit(ctx, hunt) {
  if (!hunt || !ctx.splitReady) return false;
  if (ctx.cells.length > CFG.SPLIT_CELLS) return false;

  var halfR = ctx.maxR * 0.707;
  if (halfR < hunt.r * CFG.EAT * 1.05) return false;
  if (hunt.gap > ctx.maxR * 10 + speedOf(ctx.maxR) * 1.1) return false;

  // 收益核算：分裂会摊薄机动与合体时间，但一次吞人远胜数百颗食物，
  // 因此门槛只挡「明显不值得」的小目标，不过度扼杀收割窗口。
  if (hunt.m < ctx.totalMass * 0.03 && hunt.m < 35 && !hunt.hot) return false;

  // 风险核算：分裂后每块半径约 ×0.707，比现在更脆弱，
  // 所以要用「分裂后的最小半径」重新评估落点与起点是否安全。
  var newMin = ctx.cells.length > 1 ? Math.min(halfR, ctx.minR) : halfR;
  var oldMin = ctx.minR;
  ctx.minR = newMin;
  var dLand = dangerAt(hunt.x, hunt.y, ctx, hunt.rec);
  var dHere = dangerAt(ctx.cx, ctx.cy, ctx, hunt.rec);
  ctx.minR = oldMin;
  if (dLand > 0.4) return false;
  if (dHere > 0.3) return false;

  return hunt.hot || hunt.blocked || hunt.closing || hunt.gap < ctx.maxR * 5.5;
}

/* ------------------------------ 主流程 ------------------------------ */

function run(state, memory) {
  var cells = state.cells, visible = state.visible || [];
  var raw = state.bounds || {};
  var bounds = {
    minX: num(raw.minX, -1000), maxX: num(raw.maxX, 1000),
    minY: num(raw.minY, -1000), maxY: num(raw.maxY, 1000)
  };
  if (bounds.maxX <= bounds.minX) bounds.maxX = bounds.minX + 2000;
  if (bounds.maxY <= bounds.minY) bounds.maxY = bounds.minY + 2000;
  var t = num(state.time, 0);
  var dt = (typeof memory.t === "number") ? t - memory.t : 0.2;
  if (!(dt > 0.001) || dt > 1.5) dt = 0.2;

  /* 自身统计：质量加权重心、最强/最弱分身（对脏字段做防护） */
  var i, c, m, r, mass = 0, cx = 0, cy = 0, minR = 1e9, maxR = 0, bigX = 0, bigY = 0, weakX = 0, weakY = 0;
  for (i = 0; i < cells.length; i++) {
    c = cells[i];
    if (!c) continue;
    r = clamp(num(c.radius, 20), 0.5, 5000);
    m = num(c.mass, r2m(r));
    if (!(m > 0) || m > 1e7) m = r2m(r);
    mass += m;
    cx += num(c.x, 0) * m;
    cy += num(c.y, 0) * m;
    if (r < minR) { minR = r; weakX = num(c.x, 0); weakY = num(c.y, 0); }
    if (r >= maxR) { maxR = r; bigX = num(c.x, 0); bigY = num(c.y, 0); }
  }
  if (!(mass > 0)) { mass = r2m(maxR) > 0 ? r2m(maxR) : 1; cx = bigX; cy = bigY; }
  else { cx /= mass; cy /= mass; }
  if (!isFinite(cx)) cx = bigX;
  if (!isFinite(cy)) cy = bigY;
  if (!isFinite(cx)) cx = (num(bounds.minX, -1000) + num(bounds.maxX, 1000)) / 2;
  if (!isFinite(cy)) cy = (num(bounds.minY, -1000) + num(bounds.maxY, 1000)) / 2;
  if (minR > 1e8) minR = maxR > 0 ? maxR : 10;
  if (!(maxR > 0)) maxR = minR;

  /* 我方实测速度：与经验模型取小，宁可低估自己也不冒进 */
  var mySpeed = speedOf(maxR);
  if (typeof memory.px === "number" && dt > 0.01) {
    var mv = dist(cx, cy, memory.px, memory.py) / dt;
    if (mv > 20 && mv < 1200) mySpeed = Math.min(mySpeed, mv * 1.06);
  }
  memory.px = cx; memory.py = cy; memory.t = t;

  /* 视野分类 */
  var edibles = [], foes = [], viruses = [], biggestFoe = 0;
  for (i = 0; i < visible.length; i++) {
    c = visible[i];
    if (!c || typeof c.type !== "string") continue;
    if (c.type === "food" || c.type === "ejected") edibles.push(c);
    else if (c.type === "virus") viruses.push(c);
    else if (c.type === "player" && c.owner !== state.self) {
      foes.push(c);
      if (num(c.radius, 0) > biggestFoe) biggestFoe = num(c.radius, 0);
    }
  }

  var groups = observe(memory, foes, t, dt, maxR);

  /* 全部对手分身（含追不上我的）：供贴身碰撞风险使用 */
  var allFoes = [], gk;
  for (gk in groups) {
    if (!groups.hasOwnProperty(gk)) continue;
    var gc = groups[gk].cells, gi;
    for (gi = 0; gi < gc.length; gi++) allFoes.push(gc[gi]);
  }

  var ctx = {
    mem: memory, bounds: bounds, cells: cells, edibles: edibles, viruses: viruses,
    groups: groups, hot: memory.hot, biggestFoe: biggestFoe, allFoes: allFoes,
    totalMass: mass, cx: cx, cy: cy, minR: minR, maxR: maxR, bigX: bigX, bigY: bigY,
    riskX: cells.length > 1 ? weakX : cx, riskY: cells.length > 1 ? weakY : cy,
    mySpeed: mySpeed,
    margin: Math.max(46, maxR * 3.4),
    probe: Math.max(140, maxR * 6 + mySpeed * 0.5),
    splitReady: maxR >= CFG.SPLIT_R && cells.length <= CFG.SPLIT_CELLS,
    early: t < 14,
    threats: []
  };
  ctx.centerAng = Math.atan2((bounds.minY + bounds.maxY) / 2 - cy, (bounds.minX + bounds.maxX) / 2 - cx);

  ctx.threats = buildThreats(groups, ctx);

  var rank = 1, k;
  for (k in groups) if (groups.hasOwnProperty(k) && groups[k].mass > mass) rank++;
  ctx.rank = rank;
  var rem = state.remaining;
  ctx.endgame = (typeof rem === "number") && rem < 40;

  var corner = wallAt(cx, cy, ctx) > 0.5;
  var here = dangerAt(cx, cy, ctx);

  /* 优先级：逃 > 猎 > 吃 > 探索 */
  var mode = "farm", gx = null, gy = null, hunt = null, food = null;
  var urgent = ctx.threats.length > 0 && (ctx.threats[0].ttc < 2.4 || here > 0.5);
  if (corner && ctx.threats.length) urgent = true;
  if (ctx.endgame && rank === 1 && here > 0.12) urgent = true;

  if (urgent) {
    mode = "flee";
  } else {
    hunt = pickPrey(ctx);
    food = pickFood(ctx);

    /* 同台竞价：只有「每秒质量收益」更高（且确实收得到）才去打，
     * 否则老实吃。避免两种极端：一味逃跑不吃、或盲目追人空耗。 */
    var hr = hunt ? hunt.rate : 0;
    var fr = food ? food.rate : 0;
    // 开局拥挤期不主动开团（此时大家半径接近，换命风险最高），除非白捡
    var allowHunt = !ctx.early || (hunt && (hunt.hot || hunt.killable));
    if (hunt && allowHunt && hr > fr * 0.8 && (hunt.killable || hunt.hot || hunt.rate > 12)) {
      mode = "hunt"; gx = hunt.x; gy = hunt.y; food = null;
    } else if (food) {
      gx = food.x; gy = food.y; hunt = null;
    } else {
      mode = "explore"; hunt = null;
      // 视野无食物：往记忆中的食物富集点或开阔方向推进，不原地打转
      if (!memory.dest || t - memory.destT > 5 || dist(cx, cy, memory.dest.x, memory.dest.y) < ctx.probe * 0.6) {
        var prefer = memory.rich && t - memory.richT < 12 && dangerAt(memory.rich.x, memory.rich.y, ctx) < 0.4
          ? Math.atan2(memory.rich.y - cy, memory.rich.x - cx)
          : (memory.turn || 0) + 0.85;
        memory.turn = prefer;
        var far = Math.min(1600, Math.max(500, ctx.maxR * 26));
        memory.dest = {
          x: clamp(cx + Math.cos(prefer) * far, bounds.minX + 40, bounds.maxX - 40),
          y: clamp(cy + Math.sin(prefer) * far, bounds.minY + 40, bounds.maxY - 40)
        };
        memory.destT = t;
      }
      gx = memory.dest.x; gy = memory.dest.y;
    }
  }

  /* 记住走过的高产区，供之后回扫 */
  if (food && t - (memory.richT || 0) > 4) { memory.rich = { x: food.x, y: food.y }; memory.richT = t; }

  /* 多分身收拢：分散＝被各个击破；但已在收割时优先完成收割 */
  if (cells.length > 1 && mode !== "hunt") {
    var spread = 0;
    for (i = 0; i < cells.length; i++) spread = Math.max(spread, dist(cells[i].x, cells[i].y, cx, cy));
    if (spread > maxR * 2.2 && gx !== null) { gx = gx * 0.5 + cx * 0.5; gy = gy * 0.5 + cy * 0.5; }
  }

  /* 附近是否存在「能吃我」的球：决定要不要绕行避让（含追不上我的，防自投罗网）*/
  var eatNear = viruses.length > 0, ei;
  for (ei = 0; ei < allFoes.length; ei++) {
    if (allFoes[ei].r * CFG.EAT >= minR) { eatNear = true; break; }
  }

  var out;
  if (mode === "flee") out = steer(ctx, null, null, "flee");
  else if (mode === "hunt") out = dangerAt(gx, gy, ctx, hunt.rec) > 0.22 ? steer(ctx, gx, gy, "hunt", hunt.rec) : { x: gx, y: gy };
  else if (mode === "farm") out = eatNear ? steer(ctx, gx, gy, "farm") : { x: gx, y: gy };
  else out = steer(ctx, gx, gy, "explore");

  var split = (mode === "hunt" && !urgent) ? wantSplit(ctx, hunt) : false;
  if (ctx.endgame && rank === 1) split = false;

  return {
    x: clamp(num(out.x, cx), bounds.minX + 2, bounds.maxX - 2),
    y: clamp(num(out.y, cy), bounds.minY + 2, bounds.maxY - 2),
    split: !!split,
    eject: false   // 吐球净损失质量，本策略不使用
  };
}

function safeReturn(state) {
  var c = (state && state.cells && state.cells.length) ? state.cells[0] : null;
  var x = c ? num(c.x, 0) : 0, y = c ? num(c.y, 0) : 0;
  return { x: x, y: y, split: false, eject: false };
}

function decide(state, memory) {
  try {
    if (!state || !state.cells || !state.cells.length || !state.bounds) return safeReturn(state);
    return run(state, memory || {});
  } catch (e) {
    return safeReturn(state);
  }
}
