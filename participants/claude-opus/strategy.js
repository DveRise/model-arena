// 球场 · 综合型选手：势场导航（觅食 + 猎杀 + 避险 + 避墙）+ 保守分裂猎杀
function decide(state, memory) {
  var cells = state.cells || [], vis = state.visible || [], b = state.bounds, me = state.self;
  var S2 = Math.SQRT2, i, j, c, o;
  if (!cells.length) return { x: 0, y: 0, split: false, eject: false };

  // 质心与最大分身
  var tm = 0, cx = 0, cy = 0, big = cells[0];
  for (i = 0; i < cells.length; i++) {
    c = cells[i]; tm += c.mass; cx += c.x * c.mass; cy += c.y * c.mass;
    if (c.radius > big.radius) big = c;
  }
  if (tm > 0) { cx /= tm; cy /= tm; } else { cx = big.x; cy = big.y; tm = 1; }

  // 敌方玩家球 + 速度估计（按决策间隔）
  var prev = memory.prev || {}, now = {}, enemies = [];
  for (i = 0; i < vis.length; i++) {
    o = vis[i];
    if (o.type === "player" && o.owner !== me) {
      var p = prev[o.id];
      enemies.push({ id: o.id, x: o.x, y: o.y, radius: o.radius, mass: o.mass,
        vx: p ? o.x - p[0] : 0, vy: p ? o.y - p[1] : 0 });
      now[o.id] = [o.x, o.y];
    }
  }
  memory.prev = now;

  function dist(a, bb) { var dx = a.x - bb.x, dy = a.y - bb.y; return Math.sqrt(dx * dx + dy * dy) || 0.001; }

  // 1) 威胁：对每个分身计算排斥
  var thX = 0, thY = 0, threat = 0;
  for (i = 0; i < enemies.length; i++) {
    o = enemies[i];
    for (j = 0; j < cells.length; j++) {
      c = cells[j];
      if (o.radius <= c.radius * 1.12) continue;
      var d = dist(c, o);
      var canSplit = o.radius >= 59.16 && o.radius / S2 > c.radius * 1.12;
      var R = canSplit ? o.radius * 2.8 + c.radius + 260 : o.radius + c.radius + 160;
      var appr = ((c.x - o.x) * o.vx + (c.y - o.y) * o.vy) / d;
      if (appr > 0) R += appr * 3;
      if (d < R) {
        var u = (R - d) / R, w = u * u * (0.5 + c.mass / tm);
        thX += (c.x - o.x) / d * w; thY += (c.y - o.y) / d * w; threat += w;
      }
    }
  }

  // 敌人是否在某点附近构成威胁（用于过滤危险食物）
  function unsafe(px, py, cell) {
    for (var k = 0; k < enemies.length; k++) {
      var e = enemies[k];
      if (e.radius > cell.radius * 1.12) {
        var dx = e.x - px, dy = e.y - py;
        if (Math.sqrt(dx * dx + dy * dy) < e.radius + cell.radius * 2 + 60) return true;
      }
    }
    return false;
  }

  // 2) 食物吸引（取最近的可吃分身）
  var fX = 0, fY = 0, vX = 0, vY = 0;
  for (i = 0; i < vis.length; i++) {
    o = vis[i];
    if (o.type === "food" || o.type === "ejected") {
      var bc = null, bd = 1e18;
      for (j = 0; j < cells.length; j++) {
        c = cells[j];
        if (o.type === "ejected" && c.radius <= o.radius * 1.15) continue;
        var dd = dist(c, o); if (dd < bd) { bd = dd; bc = c; }
      }
      if (!bc || unsafe(o.x, o.y, bc)) continue;
      var wf = (o.mass || 1) / ((bd + 20) * (bd + 20));
      fX += (o.x - bc.x) / bd * wf; fY += (o.y - bc.y) / bd * wf;
    } else if (o.type === "virus" && cells.length < 16) {
      // 能吞病毒时避开（防止被炸碎后被吃）
      for (j = 0; j < cells.length; j++) {
        c = cells[j];
        if (c.radius <= o.radius * 1.12) continue;
        var dv = dist(c, o), Rv = c.radius + o.radius + 90;
        if (dv < Rv) { var wv = (Rv - dv) / Rv * 2; vX += (c.x - o.x) / dv * wv; vY += (c.y - o.y) / dv * wv; }
      }
    }
  }

  // 3) 猎物：选最优目标
  var prey = null, hunter = null, pScore = 0, pd = 0;
  for (i = 0; i < enemies.length; i++) {
    o = enemies[i];
    for (j = 0; j < cells.length; j++) {
      c = cells[j];
      if (c.radius < o.radius * 1.18) continue;
      var dp = dist(c, o), sc = o.mass / (dp - c.radius + 80);
      if (unsafe(o.x, o.y, c)) sc *= 0.2;
      if (sc > pScore) { pScore = sc; prey = o; hunter = c; pd = dp; }
    }
  }

  // 4) 分裂猎杀（保守）
  var lastSplit = memory.ls == null ? -99 : memory.ls;
  if (prey && threat < 0.02 && cells.length <= 2 && hunter.radius >= 59.16 &&
      (state.remaining == null || state.remaining > 3) && state.time - lastSplit > 1.2) {
    var half = hunter.radius / S2;
    if (half > prey.radius * 1.2 && pd < hunter.radius * 2.2 + 60 && prey.mass > tm * 0.06) {
      var safe = true;
      for (i = 0; i < enemies.length; i++) {
        var e = enemies[i];
        if (e.id !== prey.id && e.radius > half * 1.1 && dist(e, prey) < e.radius * 3 + 300) { safe = false; break; }
      }
      if (safe) {
        memory.ls = state.time;
        return clampOut(prey.x + prey.vx * 2, prey.y + prey.vy * 2, true);
      }
    }
  }

  // 5) 合成方向
  var dx = 0, dy = 0, calm = 1 / (1 + threat * 4);
  var fl = Math.sqrt(fX * fX + fY * fY);
  if (fl > 0) { dx += fX / fl * calm; dy += fY / fl * calm; }
  if (prey) {
    var px = prey.x + prey.vx * 2 - hunter.x, py = prey.y + prey.vy * 2 - hunter.y;
    var pl = Math.sqrt(px * px + py * py) || 1;
    dx += px / pl * 2.5 * calm; dy += py / pl * 2.5 * calm;
  }
  dx += thX * 6 + vX; dy += thY * 6 + vY;

  // 墙壁排斥（逃跑时更强，避免被逼进角落）
  var margin = big.radius + 150 + (threat > 0.01 ? 300 : 0), wk = 1 + threat * 6;
  var dl = cx - b.minX, dr = b.maxX - cx, du = cy - b.minY, dn = b.maxY - cy;
  if (dl < margin) dx += (margin - dl) / margin * wk;
  if (dr < margin) dx -= (margin - dr) / margin * wk;
  if (du < margin) dy += (margin - du) / margin * wk;
  if (dn < margin) dy -= (margin - dn) / margin * wk;

  var len = Math.sqrt(dx * dx + dy * dy);
  if (!(len > 0.05)) {
    // 无食物/无目标：漫游
    var wt = memory.wt;
    if (!wt || Math.hypot(wt.x - cx, wt.y - cy) < big.radius + 60 || state.time > memory.wtT) {
      memory.seed = memory.seed || ((me * 7919 + 12345) >>> 0);
      function rnd() { memory.seed = (Math.imul(memory.seed, 1664525) + 1013904223) >>> 0; return memory.seed / 4294967296; }
      var W = b.maxX - b.minX, H = b.maxY - b.minY;
      wt = { x: b.minX + W * (0.15 + 0.7 * rnd()), y: b.minY + H * (0.15 + 0.7 * rnd()) };
      memory.wt = wt; memory.wtT = state.time + 8;
    }
    return clampOut(wt.x, wt.y, false);
  }
  var reach = 500 + big.radius;
  return clampOut(cx + dx / len * reach, cy + dy / len * reach, false);

  function clampOut(x, y, sp) {
    if (!isFinite(x) || !isFinite(y)) { x = big.x; y = big.y; }
    if (b) {
      x = Math.max(b.minX, Math.min(b.maxX, x));
      y = Math.max(b.minY, Math.min(b.maxY, y));
    }
    if (!isFinite(x) || !isFinite(y)) { x = 0; y = 0; }
    return { x: x, y: y, split: !!sp, eject: false };
  }
}
