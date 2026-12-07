/*
 * 球场 · 模型策略竞技场：综合型选手
 * 核心原则：先保全总质量，再获取确定收益；只有半质量仍能稳吃、
 * 路径安全且没有二次威胁时才分裂。所有阈值都相对半径和地图尺寸计算。
 */

function pkFinite(value) {
    return typeof value === "number" && isFinite(value);
}

function pkNumber(value, fallback) {
    return pkFinite(value) ? value : fallback;
}

function pkClamp(value, low, high) {
    return value < low ? low : (value > high ? high : value);
}

function pkLength(x, y) {
    return Math.sqrt(x * x + y * y);
}

function pkMass(item) {
    if (pkFinite(item.mass) && item.mass > 0) {
        return item.mass;
    }
    var r = pkFinite(item.radius) && item.radius > 0 ? item.radius : 1;
    return r * r / 100;
}

function pkKey(item) {
    return String(item.type) + ":" + String(item.id);
}

function pkRandom(memory) {
    var x = memory.rng | 0;
    if (x === 0) {
        x = 0x6d2b79f5;
    }
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    memory.rng = x | 0;
    return (x >>> 0) / 4294967296;
}

function pkClampPoint(x, y, bounds) {
    return {
        x: pkClamp(x, bounds.minX, bounds.maxX),
        y: pkClamp(y, bounds.minY, bounds.maxY)
    };
}

function pkSegmentDistance(px, py, ax, ay, bx, by) {
    var dx = bx - ax;
    var dy = by - ay;
    var len2 = dx * dx + dy * dy;
    if (len2 < 0.000001) {
        return pkLength(px - ax, py - ay);
    }
    var t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = pkClamp(t, 0, 1);
    return pkLength(px - (ax + dx * t), py - (ay + dy * t));
}

function decide(state, memory) {
    memory = memory || {};

    var tick = pkNumber(state && state.tick, 0);
    var sourceCells = state && state.cells ? state.cells : [];
    var first = sourceCells.length ? sourceCells[0] : {x: 0, y: 0, radius: 1};
    var fallbackX = pkNumber(first.x, 0);
    var fallbackY = pkNumber(first.y, 0);

    if (!state || !sourceCells.length) {
        return {x: fallbackX, y: fallbackY, split: false, eject: false};
    }

    if (!memory.ready || pkNumber(memory.lastTick, tick) > tick) {
        memory.ready = true;
        memory.rng = 0x6d2b79f5;
        memory.tracks = Object.create(null);
        memory.foodCache = Object.create(null);
        memory.waypoint = null;
        memory.focusKey = "";
        memory.focusUntil = -1;
        memory.nextSplitTick = 0;
        memory.lastDirX = 0;
        memory.lastDirY = 0;
        memory.lastTick = tick;
    }

    var own = [];
    var totalMass = 0;
    var maxRadius = 0;
    var maxMass = 0;
    var weightedX = 0;
    var weightedY = 0;
    var i;

    for (i = 0; i < sourceCells.length; i++) {
        var rawCell = sourceCells[i];
        if (!rawCell || !pkFinite(rawCell.x) || !pkFinite(rawCell.y)) {
            continue;
        }
        var radius = pkNumber(rawCell.radius, 0);
        if (radius <= 0) {
            continue;
        }
        var mass = pkMass(rawCell);
        var cell = {
            x: rawCell.x,
            y: rawCell.y,
            r: radius,
            mass: mass,
            id: rawCell.id
        };
        own.push(cell);
        totalMass += mass;
        weightedX += cell.x * mass;
        weightedY += cell.y * mass;
        if (radius > maxRadius) {
            maxRadius = radius;
        }
        if (mass > maxMass) {
            maxMass = mass;
        }
    }

    if (!own.length) {
        return {x: fallbackX, y: fallbackY, split: false, eject: false};
    }

    var cx = weightedX / totalMass;
    var cy = weightedY / totalMass;
    var spread = 0;
    for (i = 0; i < own.length; i++) {
        spread = Math.max(spread, pkLength(own[i].x - cx, own[i].y - cy) + own[i].r);
    }

    var rawBounds = state.bounds || {};
    var bounds = {
        minX: pkNumber(rawBounds.minX, cx - 1000),
        maxX: pkNumber(rawBounds.maxX, cx + 1000),
        minY: pkNumber(rawBounds.minY, cy - 1000),
        maxY: pkNumber(rawBounds.maxY, cy + 1000)
    };
    if (bounds.maxX < bounds.minX) {
        var swapX = bounds.maxX;
        bounds.maxX = bounds.minX;
        bounds.minX = swapX;
    }
    if (bounds.maxY < bounds.minY) {
        var swapY = bounds.maxY;
        bounds.maxY = bounds.minY;
        bounds.minY = swapY;
    }

    var visible = Array.isArray(state.visible) ? state.visible : [];
    var previousTracks = memory.tracks || Object.create(null);
    var tracks = Object.create(null);
    var foodCache = memory.foodCache || Object.create(null);
    var currentFood = Object.create(null);
    var enemies = [];
    var foods = [];
    var viruses = [];
    var remaining = pkFinite(state.remaining) ? state.remaining : null;

    /* 清理短期食物记忆；视野外记忆只保留四秒，且会降低权重。 */
    var cacheKeys = Object.keys(foodCache);
    for (i = 0; i < cacheKeys.length; i++) {
        if (!foodCache[cacheKeys[i]] || foodCache[cacheKeys[i]].until < tick) {
            delete foodCache[cacheKeys[i]];
        }
    }

    for (i = 0; i < visible.length; i++) {
        var item = visible[i];
        if (!item || !pkFinite(item.x) || !pkFinite(item.y)) {
            continue;
        }
        var itemRadius = pkNumber(item.radius, 0);
        if (itemRadius <= 0) {
            continue;
        }

        if (item.type === "player" && item.owner !== state.self) {
            var key = pkKey(item);
            var old = previousTracks[key];
            var vx = 0;
            var vy = 0;
            if (old && tick > old.tick && tick - old.tick <= 25) {
                var dt = tick - old.tick;
                var measuredVX = pkClamp((item.x - old.x) / dt, -50, 50);
                var measuredVY = pkClamp((item.y - old.y) / dt, -50, 50);
                vx = old.vx * 0.4 + measuredVX * 0.6;
                vy = old.vy * 0.4 + measuredVY * 0.6;
            }
            var enemy = {
                id: item.id,
                key: key,
                owner: item.owner,
                x: item.x,
                y: item.y,
                r: itemRadius,
                mass: pkMass(item),
                vx: vx,
                vy: vy
            };
            enemies.push(enemy);
            tracks[key] = {
                x: enemy.x,
                y: enemy.y,
                r: enemy.r,
                tick: tick,
                vx: vx,
                vy: vy
            };
        } else if (item.type === "food" || item.type === "ejected") {
            var food = {
                id: item.id,
                key: pkKey(item),
                x: item.x,
                y: item.y,
                r: itemRadius,
                mass: pkMass(item),
                ejected: item.type === "ejected",
                ghost: false
            };
            foods.push(food);
            if (!food.ejected) {
                currentFood[food.key] = true;
                foodCache[food.key] = {
                    key: food.key,
                    id: food.id,
                    x: food.x,
                    y: food.y,
                    r: food.r,
                    mass: food.mass,
                    until: tick + 100
                };
            }
        } else if (item.type === "virus") {
            viruses.push({x: item.x, y: item.y, r: itemRadius, id: item.id});
        }
    }

    memory.tracks = tracks;

    /* 限制缓存规模，避免不限时长局中 memory 持续增长。 */
    cacheKeys = Object.keys(foodCache);
    if (cacheKeys.length > 96) {
        cacheKeys.sort(function(a, b) {
            return foodCache[a].until - foodCache[b].until;
        });
        for (i = 0; i < cacheKeys.length - 96; i++) {
            delete foodCache[cacheKeys[i]];
        }
    }
    memory.foodCache = foodCache;

    var cachedKeys = Object.keys(foodCache);
    for (i = 0; i < cachedKeys.length; i++) {
        var cachedKey = cachedKeys[i];
        if (!currentFood[cachedKey]) {
            var cached = foodCache[cachedKey];
            foods.push({
                id: cached.id,
                key: cached.key,
                x: cached.x,
                y: cached.y,
                r: cached.r,
                mass: cached.mass,
                ejected: false,
                ghost: true,
                freshness: pkClamp((cached.until - tick) / 100, 0, 1)
            });
        }
    }

    /* 只让最相关的大量物体进入后续 O(candidates * threats) 评分。 */
    var hazardCandidates = [];
    for (i = 0; i < enemies.length; i++) {
        var possibleThreat = false;
        var nearestSurface = Infinity;
        for (var j = 0; j < own.length; j++) {
            var ratio = enemies[i].r / own[j].r;
            var surface = pkLength(enemies[i].x - own[j].x, enemies[i].y - own[j].y) - enemies[i].r - own[j].r;
            nearestSurface = Math.min(nearestSurface, surface);
            if (ratio >= 1.08) {
                possibleThreat = true;
            }
        }
        if (possibleThreat) {
            enemies[i].nearestSurface = nearestSurface;
            hazardCandidates.push(enemies[i]);
        }
    }
    hazardCandidates.sort(function(a, b) {
        return a.nearestSurface - b.nearestSurface;
    });
    var hazards = hazardCandidates.slice(0, 40);

    viruses.sort(function(a, b) {
        return pkLength(a.x - cx, a.y - cy) - pkLength(b.x - cx, b.y - cy);
    });
    var nearbyViruses = viruses.slice(0, 24);

    var danger = 0;
    var escapeX = 0;
    var escapeY = 0;
    var strongestThreat = null;
    var strongestThreatCell = null;

    for (i = 0; i < hazards.length; i++) {
        var threat = hazards[i];
        for (var k = 0; k < own.length; k++) {
            var ownCell = own[k];
            var sizeRatio = threat.r / ownCell.r;
            if (sizeRatio < 1.08) {
                continue;
            }
            var tx = ownCell.x - threat.x;
            var ty = ownCell.y - threat.y;
            var distance = Math.max(0.001, pkLength(tx, ty));
            var contact = distance - threat.r - ownCell.r * 0.45;
            var threatRange = threat.r + ownCell.r + 65 + maxRadius * 0.25;
            if (sizeRatio >= 1.58) {
                threatRange += threat.r * 2.6 + 70;
            }
            if (contact < threatRange) {
                var level = pkClamp((threatRange - contact) / threatRange, 0, 1);
                level *= pkClamp(sizeRatio - 0.85, 0.35, 2.2);
                var force = level * level * Math.pow(sizeRatio, 1.4);
                escapeX += tx / distance * force;
                escapeY += ty / distance * force;
                if (level > danger) {
                    danger = level;
                    strongestThreat = threat;
                    strongestThreatCell = ownCell;
                }
            }
        }
    }

    /* 追猎目标：使用速度轨迹做短暂预判，但不让小猎物把全队带过整张图。 */
    var bestObjective = null;
    for (i = 0; i < enemies.length; i++) {
        var prey = enemies[i];
        for (var c = 0; c < own.length; c++) {
            var hunter = own[c];
            if (hunter.r < prey.r * 1.18) {
                continue;
            }
            var chaseDX = prey.x - hunter.x;
            var chaseDY = prey.y - hunter.y;
            var chaseDistance = Math.max(0.001, pkLength(chaseDX, chaseDY));
            var chaseSurface = chaseDistance - hunter.r - prey.r;
            var chaseRange = 250 + hunter.r * 4 + prey.r * 1.5;
            if (chaseSurface > chaseRange) {
                continue;
            }
            if (own.length > 7 && chaseSurface > 110) {
                continue;
            }
            if (remaining !== null && remaining < 12 && chaseSurface > 90) {
                continue;
            }
            var leadTicks = pkClamp(chaseDistance / (8 + hunter.r * 0.035), 0, 18);
            var targetX = prey.x + prey.vx * leadTicks * 0.8;
            var targetY = prey.y + prey.vy * leadTicks * 0.8;
            var intercept = pkClampPoint(targetX, targetY, bounds);
            var preyScore = 72 + 260 * prey.mass / (chaseDistance + 75);
            preyScore += 32 * pkClamp(hunter.r / prey.r - 1.15, 0, 1.6);
            preyScore -= Math.max(0, chaseSurface) * 0.025;
            preyScore -= Math.max(0, own.length - 2) * 3;
            if (memory.focusKey === prey.key && memory.focusUntil >= tick) {
                preyScore += 24;
            }
            if (!bestObjective || preyScore > bestObjective.score) {
                bestObjective = {
                    kind: "prey",
                    key: prey.key,
                    x: intercept.x,
                    y: intercept.y,
                    score: preyScore,
                    prey: prey,
                    cell: hunter,
                    distance: chaseDistance,
                    surface: chaseSurface
                };
            }
        }
    }

    /* 食物按局部密度而非单纯最近距离排序，聚簇价值更高。 */
    for (i = 0; i < foods.length; i++) {
        foods[i].distance = pkLength(foods[i].x - cx, foods[i].y - cy);
        if (foods[i].ghost) {
            foods[i].distance += 80;
        }
    }
    foods.sort(function(a, b) {
        return a.distance - b.distance;
    });
    var foodChoices = foods.slice(0, 80);
    var directFoods = [];
    for (i = 0; i < foods.length && directFoods.length < 220; i++) {
        if (!foods[i].ghost) {
            directFoods.push(foods[i]);
        }
    }

    for (i = 0; i < foodChoices.length; i++) {
        var candidateFood = foodChoices[i];
        var realDistance = pkLength(candidateFood.x - cx, candidateFood.y - cy);
        if (candidateFood.ghost && realDistance > 650 + maxRadius * 4) {
            continue;
        }
        var clusterMass = 0;
        if (!candidateFood.ghost) {
            for (var f = 0; f < directFoods.length; f++) {
                var clusterDistance = pkLength(
                    directFoods[f].x - candidateFood.x,
                    directFoods[f].y - candidateFood.y
                );
                if (clusterDistance < 95 + maxRadius * 1.25) {
                    clusterMass += Math.min(4, directFoods[f].mass);
                }
            }
        } else {
            clusterMass = candidateFood.mass * 0.5;
        }
        clusterMass = Math.min(clusterMass, 30);
        var foodScore = 12 + 330 * (clusterMass + 0.25) / (realDistance + 65 + maxRadius * 0.25);
        if (candidateFood.ejected) {
            foodScore *= 1.15;
        }
        if (candidateFood.ghost) {
            foodScore *= 0.34 + 0.2 * candidateFood.freshness;
        }
        foodScore -= realDistance * 0.003;
        if (memory.focusKey === candidateFood.key && memory.focusUntil >= tick) {
            foodScore += 10;
        }
        if (!bestObjective || foodScore > bestObjective.score) {
            bestObjective = {
                kind: "food",
                key: candidateFood.key,
                x: candidateFood.x,
                y: candidateFood.y,
                score: foodScore,
                food: candidateFood,
                distance: realDistance
            };
        }
    }

    /* 空视野时使用确定性的伪随机路径覆盖地图，不依赖固定地图大小。 */
    var waypoint = memory.waypoint;
    var waypointMargin = Math.min(maxRadius * 1.5 + 20, Math.min(
        (bounds.maxX - bounds.minX) * 0.2,
        (bounds.maxY - bounds.minY) * 0.2
    ));
    var wpReached = waypoint && pkLength(waypoint.x - cx, waypoint.y - cy) < 45 + maxRadius;
    if (!waypoint || waypoint.until < tick || wpReached) {
        var wx = cx;
        var wy = cy;
        for (var attempt = 0; attempt < 4; attempt++) {
            wx = bounds.minX + waypointMargin + pkRandom(memory) * Math.max(0, bounds.maxX - bounds.minX - 2 * waypointMargin);
            wy = bounds.minY + waypointMargin + pkRandom(memory) * Math.max(0, bounds.maxY - bounds.minY - 2 * waypointMargin);
            if (pkLength(wx - cx, wy - cy) > Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 0.22) {
                break;
            }
        }
        waypoint = {x: wx, y: wy, until: tick + 175};
        memory.waypoint = waypoint;
    }

    if (!bestObjective) {
        bestObjective = {
            kind: "explore",
            key: "waypoint",
            x: waypoint.x,
            y: waypoint.y,
            score: 7,
            distance: pkLength(waypoint.x - cx, waypoint.y - cy)
        };
    }

    var candidates = [];
    function addCandidate(x, y, baseScore, kind) {
        if (!pkFinite(x) || !pkFinite(y)) {
            return;
        }
        var point = pkClampPoint(x, y, bounds);
        candidates.push({x: point.x, y: point.y, base: pkNumber(baseScore, 0), kind: kind});
    }

    addCandidate(bestObjective.x, bestObjective.y, bestObjective.score, bestObjective.kind);
    addCandidate(waypoint.x, waypoint.y, 6, "explore");

    var objectiveDX = bestObjective.x - cx;
    var objectiveDY = bestObjective.y - cy;
    var objectiveDistance = Math.max(0.001, pkLength(objectiveDX, objectiveDY));
    var objectiveAngle = Math.atan2(objectiveDY, objectiveDX);
    var steerDistance = pkClamp(objectiveDistance, 90, 250 + maxRadius * 3);
    var offsets = [0.32, -0.32, 0.7, -0.7, 1.15, -1.15, 1.5707963, -1.5707963, Math.PI];
    for (i = 0; i < offsets.length; i++) {
        var offset = offsets[i];
        var alignment = Math.max(0.04, Math.cos(offset));
        var alternativeScore = bestObjective.score * alignment * 0.72 - Math.abs(offset) * 2;
        addCandidate(
            cx + Math.cos(objectiveAngle + offset) * steerDistance,
            cy + Math.sin(objectiveAngle + offset) * steerDistance,
            alternativeScore,
            "detour"
        );
    }

    if (strongestThreat) {
        var escapeLength = pkLength(escapeX, escapeY);
        var escapeAngle;
        if (escapeLength > 0.0001) {
            escapeAngle = Math.atan2(escapeY, escapeX);
        } else {
            escapeAngle = Math.atan2(cy - strongestThreat.y, cx - strongestThreat.x);
        }
        var escapeDistance = 240 + maxRadius * 4;
        var escapeOffsets = [0, 0.38, -0.38, 0.82, -0.82, 1.3, -1.3];
        for (i = 0; i < escapeOffsets.length; i++) {
            addCandidate(
                cx + Math.cos(escapeAngle + escapeOffsets[i]) * escapeDistance,
                cy + Math.sin(escapeAngle + escapeOffsets[i]) * escapeDistance,
                25 + danger * 45,
                "flee"
            );
        }

        /* 小球可躲在病毒后方；大球仍由病毒碰撞惩罚阻止靠近。 */
        if (strongestThreatCell && strongestThreatCell.r < 55) {
            for (i = 0; i < nearbyViruses.length && i < 10; i++) {
                var cover = nearbyViruses[i];
                if (cover.r < strongestThreatCell.r * 1.03 || strongestThreat.r < cover.r * 1.08) {
                    continue;
                }
                var coverDX = cover.x - strongestThreat.x;
                var coverDY = cover.y - strongestThreat.y;
                var coverLength = Math.max(0.001, pkLength(coverDX, coverDY));
                if (pkLength(cover.x - strongestThreatCell.x, cover.y - strongestThreatCell.y) < 280 + maxRadius * 2) {
                    addCandidate(
                        cover.x + coverDX / coverLength * (cover.r + strongestThreatCell.r * 0.35),
                        cover.y + coverDY / coverLength * (cover.r + strongestThreatCell.r * 0.35),
                        30 + danger * 60,
                        "cover"
                    );
                }
            }
        }
    }

    /* 提供全方向备选，避免目标函数在墙角或夹击中陷入局部最优。 */
    var fullCircle = danger > 0.04 ? 16 : 8;
    var ringDistance = 150 + maxRadius * 2.5;
    for (i = 0; i < fullCircle; i++) {
        var ringAngle = Math.PI * 2 * i / fullCircle;
        addCandidate(cx + Math.cos(ringAngle) * ringDistance, cy + Math.sin(ringAngle) * ringDistance, 0, "ring");
    }

    if (own.length > 3 && spread > maxRadius * 5 + 130) {
        addCandidate(cx, cy, 14, "regroup");
    }

    var endgame = remaining !== null && remaining < 18;
    var bestCandidate = null;
    var bestCandidateScore = -Infinity;

    for (i = 0; i < candidates.length; i++) {
        var option = candidates[i];
        var dx = option.x - cx;
        var dy = option.y - cy;
        var optionDistance = pkLength(dx, dy);
        if (optionDistance < 0.001) {
            dx = 0;
            dy = 0;
        } else {
            dx /= optionDistance;
            dy /= optionDistance;
        }
        var step = Math.min(optionDistance, 45 + maxRadius * 1.5);
        var score = option.base - optionDistance * 0.002;
        score += (dx * memory.lastDirX + dy * memory.lastDirY) * 2.5;

        for (var h = 0; h < hazards.length; h++) {
            var enemy = hazards[h];
            var predictedEX = enemy.x + enemy.vx * 7;
            var predictedEY = enemy.y + enemy.vy * 7;
            for (var n = 0; n < own.length; n++) {
                var cellNow = own[n];
                var enemyRatio = enemy.r / cellNow.r;
                if (enemyRatio < 1.08) {
                    continue;
                }
                var cellWeight = 0.4 + 0.6 * cellNow.mass / maxMass;
                var nowDX = cellNow.x - enemy.x;
                var nowDY = cellNow.y - enemy.y;
                var nowDistance = Math.max(0.001, pkLength(nowDX, nowDY));
                var nextX = cellNow.x + dx * step;
                var nextY = cellNow.y + dy * step;
                var nextDistance = Math.max(0.001, pkLength(nextX - predictedEX, nextY - predictedEY));
                var contactRadius = enemy.r * 0.9 + cellNow.r * 0.65;
                var avoidRange = contactRadius + 75 + cellNow.r * 0.65;
                if (enemyRatio >= 1.58) {
                    avoidRange += enemy.r * 2.45 + 65;
                }
                var nowRisk = pkClamp((avoidRange - nowDistance) / avoidRange, 0, 1);
                var nextRisk = pkClamp((avoidRange - nextDistance) / avoidRange, 0, 1);
                var combinedRisk = nextRisk + nowRisk * 0.22;
                if (combinedRisk > 0) {
                    score -= (combinedRisk * combinedRisk * 980 + combinedRisk * 230) * cellWeight;
                    if (endgame) {
                        score -= combinedRisk * 260;
                    }
                }
                if (nextDistance < contactRadius + 8) {
                    score -= 6500 * cellWeight;
                }
                if (nextDistance < nowDistance && nowDistance < avoidRange * 1.35) {
                    score -= 75 * cellWeight;
                }
            }
        }

        for (var v = 0; v < nearbyViruses.length; v++) {
            var virus = nearbyViruses[v];
            for (var m = 0; m < own.length; m++) {
                var virusCell = own[m];
                if (own.length >= 15 || virusCell.r <= virus.r * 1.02) {
                    continue;
                }
                var nextCellX = virusCell.x + dx * step;
                var nextCellY = virusCell.y + dy * step;
                var currentVirusDistance = pkLength(virusCell.x - virus.x, virusCell.y - virus.y);
                var nextVirusDistance = pkLength(nextCellX - virus.x, nextCellY - virus.y);
                var virusClearance = virus.r + virusCell.r + 18;
                if (nextVirusDistance < virusClearance) {
                    score -= 1600 + (virusClearance - nextVirusDistance) * 28;
                } else if (nextVirusDistance < virusClearance + 55 && nextVirusDistance < currentVirusDistance) {
                    score -= 180;
                }
            }
        }

        var projectedX = cx + dx * step;
        var projectedY = cy + dy * step;
        var wallMargin = maxRadius * 1.15 + 18;
        var left = projectedX - bounds.minX;
        var right = bounds.maxX - projectedX;
        var top = projectedY - bounds.minY;
        var bottom = bounds.maxY - projectedY;
        if (left < wallMargin) {
            score -= (wallMargin - left) * 3.2;
        }
        if (right < wallMargin) {
            score -= (wallMargin - right) * 3.2;
        }
        if (top < wallMargin) {
            score -= (wallMargin - top) * 3.2;
        }
        if (bottom < wallMargin) {
            score -= (wallMargin - bottom) * 3.2;
        }
        if (danger > 0.08) {
            var horizontalWall = Math.min(left, right);
            var verticalWall = Math.min(top, bottom);
            if (horizontalWall < wallMargin && verticalWall < wallMargin) {
                score -= 260;
            }
        }

        if (score > bestCandidateScore) {
            bestCandidateScore = score;
            bestCandidate = option;
        }
    }

    if (!bestCandidate) {
        bestCandidate = {x: cx, y: cy, kind: "hold"};
    }

    var shouldSplit = false;
    if (bestObjective.kind === "prey" && bestCandidate.kind === "prey" &&
        tick >= pkNumber(memory.nextSplitTick, 0) && own.length < 16 && own.length <= 3 &&
        (remaining === null || remaining > 10) && danger < 0.16) {
        var splitCell = bestObjective.cell;
        var splitPrey = bestObjective.prey;
        var splitDX = splitPrey.x - splitCell.x;
        var splitDY = splitPrey.y - splitCell.y;
        var splitDistance = Math.max(0.001, pkLength(splitDX, splitDY));
        var splitSurface = splitDistance - splitCell.r - splitPrey.r;
        var splitReach = 55 + splitCell.r * 3.4 + splitPrey.r * 1.4;
        var postRadius = splitCell.r / Math.sqrt(2);
        var eligibleCells = 0;
        for (i = 0; i < own.length; i++) {
            if (own[i].r >= 59.16) {
                eligibleCells++;
            }
        }

        if (eligibleCells === 1 && splitCell.r >= 59.5 &&
            splitCell.r >= splitPrey.r * 1.68 &&
            splitSurface > Math.max(8, splitCell.r * 0.22) &&
            splitSurface < splitReach &&
            splitPrey.mass >= Math.max(1.5, splitCell.mass * 0.025)) {
            shouldSplit = true;

            /* 分裂后半径变小，原本无害的中型球也可能变成捕食者。 */
            for (i = 0; i < enemies.length && shouldSplit; i++) {
                var secondary = enemies[i];
                if (secondary.key === splitPrey.key || secondary.r < postRadius * 1.1) {
                    continue;
                }
                var secondaryDistance = Math.min(
                    pkLength(secondary.x - splitCell.x, secondary.y - splitCell.y),
                    pkLength(secondary.x - splitPrey.x, secondary.y - splitPrey.y)
                );
                if (secondaryDistance < secondary.r + postRadius + 125 + splitCell.r * 2) {
                    shouldSplit = false;
                }
            }

            /* 防止分裂冲锋沿直线撞病毒。 */
            for (i = 0; i < nearbyViruses.length && shouldSplit; i++) {
                var splitVirus = nearbyViruses[i];
                if (postRadius > splitVirus.r * 1.01 &&
                    pkSegmentDistance(splitVirus.x, splitVirus.y, splitCell.x, splitCell.y, splitPrey.x, splitPrey.y) < splitVirus.r + postRadius * 0.75) {
                    shouldSplit = false;
                }
            }
        }
    }

    if (shouldSplit) {
        memory.nextSplitTick = tick + 25;
    }

    if ((bestCandidate.kind === "prey" || bestCandidate.kind === "food") && bestObjective.key) {
        memory.focusKey = bestObjective.key;
        memory.focusUntil = tick + 15;
    } else if (memory.focusUntil < tick) {
        memory.focusKey = "";
    }

    var finalDX = bestCandidate.x - cx;
    var finalDY = bestCandidate.y - cy;
    var finalLength = pkLength(finalDX, finalDY);
    if (finalLength > 0.001) {
        memory.lastDirX = finalDX / finalLength;
        memory.lastDirY = finalDY / finalLength;
    }
    memory.lastTick = tick;

    var finalX = pkFinite(bestCandidate.x) ? bestCandidate.x : cx;
    var finalY = pkFinite(bestCandidate.y) ? bestCandidate.y : cy;
    if (!pkFinite(finalX)) {
        finalX = fallbackX;
    }
    if (!pkFinite(finalY)) {
        finalY = fallbackY;
    }

    return {x: finalX, y: finalY, split: shouldSplit, eject: false};
}
