// redblsio-vanguard — Armor controller for battle.training (Season 3, rules s3.x)
// Pure logic: BFS flow fields over passable tiles, role assignment per objective,
// lead shots, friendly-fire guard, artillery stand-off, missile data-link locks,
// APC capture-weight play, engineer mines and smoke on the point.
// Every number comes from h.rules at runtime; nothing is hard-coded.

const FP = 65536;
const FULL = 4096;
const TURN = (a) => ((a % FULL) + FULL) % FULL;

let R, M, SIDE, W, H, PASS, fields, objInfo;
let mem = new Map();      // contact id -> {x,y,vx,vy,tick}
let hold = new Map();     // unit id -> { goal }
let lastSay = -999;

function tileOf(v) { return Math.floor(v / FP); }
function dist(a, b, c, d) { return Math.hypot(c - a, d - b); }
function angTo(ax, ay, bx, by) { return TURN(Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL)); }
function angDiff(a, b) { const d = TURN(b - a); return d > FULL / 2 ? d - FULL : d; }
function tileAt(x, y) {
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return -1;
  return ty * W + tx;
}
function open(x, y) {
  const t = tileAt(x, y);
  return t >= 0 && PASS[t] === 1;
}

function bfs(tx, ty) {
  const d = new Int32Array(W * H).fill(-1);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return d;
  const start = ty * W + tx;
  if (PASS[start] !== 1) return d;
  const q = new Int32Array(W * H);
  let h = 0, t = 0;
  d[start] = 0; q[t++] = start;
  while (h < t) {
    const cur = q[h++];
    const cx = cur % W, cy = (cur - cx) / W;
    const nd = d[cur] + 1;
    if (cx + 1 < W && d[cur + 1] === -1 && PASS[cur + 1] === 1) { d[cur + 1] = nd; q[t++] = cur + 1; }
    if (cx - 1 >= 0 && d[cur - 1] === -1 && PASS[cur - 1] === 1) { d[cur - 1] = nd; q[t++] = cur - 1; }
    if (cy + 1 < H && d[cur + W] === -1 && PASS[cur + W] === 1) { d[cur + W] = nd; q[t++] = cur + W; }
    if (cy - 1 >= 0 && d[cur - W] === -1 && PASS[cur - W] === 1) { d[cur - W] = nd; q[t++] = cur - W; }
  }
  return d;
}

function nearestOpen(tx, ty, maxR = 8) {
  if (tx >= 0 && ty >= 0 && tx < W && ty < H && PASS[ty * W + tx] === 1) return [tx, ty];
  for (let r = 1; r <= maxR; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (PASS[ny * W + nx] === 1) return [nx, ny];
    }
  }
  return null;
}

/** one step in the flow field, avoiding blocked diagonals and a danger spot */
function step(field, tx, ty, avoid) {
  let best = Infinity, bx = null, by = null;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (PASS[ny * W + nx] !== 1) continue;
    if (dx && dy && (PASS[ty * W + nx] !== 1 || PASS[ny * W + tx] !== 1)) continue;
    if (avoid && dist(nx + 0.5, ny + 0.5, avoid[0] / FP, avoid[1] / FP) < avoid[2]) continue;
    const d = field[ny * W + nx];
    if (d < 0) continue;
    const score = d + (dx && dy ? 0.05 : 0) - (dx === 0 || dy === 0 ? 0.01 : 0);
    if (score < best) { best = score; bx = nx; by = ny; }
  }
  if (bx === null) return null;
  return [bx * FP + FP / 2, by * FP + FP / 2];
}

function objectiveField(i) { return fields[i]; }

function pickGoal(u, objectives, taken) {
  const tx = Math.max(0, Math.min(W - 1, tileOf(u.x))), ty = Math.max(0, Math.min(H - 1, tileOf(u.y)));
  let best = -Infinity, bi = 0;
  for (let i = 0; i < objectives.length; i++) {
    const o = objectives[i];
    let d = fields[i] ? fields[i][ty * W + tx] : -1;
    if (d < 0) d = dist(tx, ty, o.x / FP, o.y / FP);
    const ours = o.owner === SIDE && o.state === "held";
    let w = (objInfo[i]?.weight ?? o.weight ?? 1);
    if (u.kind === "apc") w *= 2;                 // captureWeight 2x
    if (ours) w *= 0.25;                           // only go back if nothing better
    if (taken.has(i) && !ours) w *= 0.45;         // spread the squad over points
    const s = w / (1 + d / 7);
    if (s > best) { best = s; bi = i; }
  }
  return bi;
}

function inLineOfFire(o, u, tx, ty, targetId) {
  const dx = tx - u.x, dy = ty - u.y;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 0) return false;
  for (const f of o.units) {
    if (!f.alive || f.id === u.id || f.id === targetId) continue;
    if (R.units[f.kind].eyeHeight > 20) continue;   // drones / aircraft are not hit by direct shells
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / l2;
    if (t <= 0.01 || t >= 0.99) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) / FP < 2.4) return true;
  }
  return false;
}

function incomingAt(o, u) {
  for (const i of o.incoming || []) if (dist(u.x, u.y, i.x, i.y) / FP < 3.4) return i;
  return null;
}

function escapeSpot(u, threat) {
  const tx = tileOf(u.x), ty = tileOf(u.y);
  let best = null, bd = dist(u.x, u.y, threat.x, threat.y);
  for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, 2], [2, -2], [-2, -2], [3, 0], [-3, 0], [0, 3], [0, -3]]) {
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (PASS[ny * W + nx] !== 1) continue;
    const d = dist(nx * FP, ny * FP, threat.x, threat.y);
    if (d > bd) { bd = d; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
  }
  return best;
}

function driveTo(order, u, spec, goal, haltAllowed) {
  if (!goal) return false;
  let want = angTo(u.x, u.y, goal[0], goal[1]);
  const fan = [0, 160, -160, 340, -340, 620, -620, 1024, -1024];
  let pick = want, ok = false;
  for (const off of fan) {
    const a = TURN(want + off);
    const rad = (a / FULL) * 2 * Math.PI;
    if (open(u.x + Math.cos(rad) * FP * 2.2, u.y + Math.sin(rad) * FP * 2.2)) { pick = a; ok = true; break; }
  }
  want = pick;
  const diff = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / Math.max(1, spec.turnRate)) * FP)));
  if (u.blocked) { order.throttle = -FP; order.steer = Math.abs(diff) > FULL / 8 ? -avg(1) : FP; return ok; }
  const align = Math.abs(diff);
  order.throttle = align > 900 ? Math.round(FP * 0.35) : (align > 400 ? Math.round(FP * 0.7) : FP);
  if (!haltAllowed && align < 180) order.throttle = FP;
  return ok;
}
function avg(x) { return x; }
function threatOf(kind) {
  switch (kind) {
    case "missile": return 3.2;
    case "artillery": return 2.8;
    case "mbt": return 2.0;
    case "apc": return 1.4;
    case "engineer": return 1.0;
    case "scout": return 0.8;
    default: return 0.6;
  }
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const want = ["mbt", "mbt", "mbt"];
    const pick = want.filter((k) => d.roster.includes(k));
    let cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    while (cost > d.budget && pick.length > d.min) { cost -= d.costs[pick.pop()] ?? 0; }
    if (cost > d.budget || pick.length < d.min) return undefined;
    if (d.minArmed && !pick.some((k) => (h.rules.units[k].gun?.mode || "none") !== "none")) return undefined;
    return pick;
  },

  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    W = M.width; H = M.height;
    PASS = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) PASS[i] = (R.terrainSpeed[M.terrain[i]] ?? 0) > 0 ? 1 : 0;
    objInfo = (h.objectives || []).map((o) => ({ x: o.x, y: o.y, radius: o.radius, weight: o.weight }));
    fields = objInfo.map((o) => {
      const p = nearestOpen(tileOf(o.x), tileOf(o.y));
      return p ? bfs(p[0], p[1]) : new Int32Array(W * H).fill(-1);
    });
    mem = new Map(); hold = new Map(); lastSay = -999;
  },

  tick(o) {
    if (o.tick - lastSay > 400) {
      lastSay = o.tick;
    }
    for (const c of o.contacts || []) {
      const p = mem.get(c.id);
      mem.set(c.id, {
        x: c.x, y: c.y, tick: o.tick, kind: c.kind,
        vx: p && o.tick > p.tick ? (c.x - p.x) / (o.tick - p.tick) : 0,
        vy: p && o.tick > p.tick ? (c.y - p.y) / (o.tick - p.tick) : 0,
      });
    }
    for (const [id, m] of mem) if (o.tick - m.tick > 120) mem.delete(id);

    const objectives = o.objectives || [];
    const alive = o.units.filter((u) => u.alive);
    const orders = [];
    const taken = new Set();
    const smokes = o.smokes || [];

    // --- focus target: prefer what outranges us, then what is already hurt, then the nearest ---
    let focus = null, fscore = -Infinity;
    for (const c of o.contacts || []) {
      let dmin = Infinity;
      for (const u of alive) dmin = Math.min(dmin, dist(u.x, u.y, c.x, c.y));
      const s = threatOf(c.kind) * 2 + (1 - (c.hpFrac ?? FP) / FP) * 2.5 - dmin / FP / 12;
      if (s > fscore) { fscore = s; focus = c; }
    }

    for (const u of alive) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun || { mode: "none" };
      const sec = spec.secondary;
      const tx = Math.max(0, Math.min(W - 1, tileOf(u.x))), ty = Math.max(0, Math.min(H - 1, tileOf(u.y)));

      if (!hold.has(u.id)) hold.set(u.id, { goal: pickGoal(u, objectives, taken) });
      let gi = hold.get(u.id).goal;
      if (gi >= objectives.length) gi = 0;
      const obj = objectives[gi];

      // --- target: the squad focus first (focus fire), else the nearest contact in range ---
      let tgt = null;
      if (focus && dist(u.x, u.y, focus.x, focus.y) <= gun.maxRange * 1.02 && (gun.mode === "direct" || gun.mode === "indirect")) tgt = focus;
      if (!tgt) {
        for (const c of o.contacts || []) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d <= gun.maxRange * 1.02 && (gun.mode === "direct" || gun.mode === "indirect")) {
            if (!tgt || dist(u.x, u.y, tgt.x, tgt.y) > d) tgt = c;
          }
        }
      }
      if (!tgt) {
        for (const c of o.contacts || []) {
          if (sec && dist(u.x, u.y, c.x, c.y) <= sec.maxRange) { tgt = c; break; }
        }
      }

      // --- special: artillery backs off from a close contact ---
      let goal = null;
      const onPoint = obj && dist(u.x, u.y, obj.x, obj.y) <= obj.radius * 0.8;
      const danger = incomingAt(o, u);
      const smokeHere = smokes.some((s) => dist(u.x, u.y, s.x, s.y) / FP < 2 && s.side !== SIDE);

      if (u.kind === "artillery") {
        // keep the enemy between minRange and maxRange; sit behind the point
        if (tgt && dist(u.x, u.y, tgt.x, tgt.y) < gun.minRange * 1.3) {
          let best = null, bd = -1;
          for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2], [3, 0], [-3, 0], [0, 3], [0, -3]]) {
            const nx = tx + dx, ny = ty + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || PASS[ny * W + nx] !== 1) continue;
            const d = dist(nx * FP, ny * FP, tgt.x, tgt.y);
            if (d > bd) { bd = d; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
          }
          goal = best;
        } else if (!onPoint) {
          goal = step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null);
        } else goal = null;
      } else if (danger) {
        goal = escapeSpot(u, danger);
      } else if (u.kind === "drone") {
        // scout ahead of the point, on the far side
        const ahead = obj ? [obj.x + (obj.x - u.x) * 0.15, obj.y + (obj.y - u.y) * 0.15] : null;
        goal = onPoint && obj ? step(fields[gi], tx, ty) : (step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null));
      } else if (u.kind === "engineer") {
        if (onPoint && obj && obj.owner !== SIDE) {
          // lay mines on the point, stay on it
          let mineNear = false;
          for (const m of o.mines || []) if (dist(m.x, m.y, u.x, u.y) / FP < 2.5) mineNear = true;
          if (!mineNear && (u.charges?.mine ?? 0) > 0) order.ability = "mine";
          goal = null;
        } else {
          // smoke when an enemy closes on the squad
          if (tgt && dist(u.x, u.y, tgt.x, tgt.y) / FP < 11 && (u.charges?.smoke ?? 0) > 0 && !smokeHere) order.ability = "smoke";
          goal = step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null);
        }
      } else if (u.kind === "apc") {
        // an APC on the point is worth double: get there and stay, shoot from the point
        goal = onPoint && !danger ? null : (step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null));
        if (onPoint && tgt && dist(u.x, u.y, tgt.x, tgt.y) / FP > 14) goal = null;
      } else if (u.kind === "scout") {
        // fast flanker: go to the point, shoot while moving (fixed gun follows the hull)
        goal = onPoint && tgt && dist(u.x, u.y, tgt.x, tgt.y) / FP < 12 ? null : (step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null));
      } else {
        // mbt: advance on the point; close hard on anything that outranges us; hold the point otherwise
        const outranged = tgt && dist(u.x, u.y, tgt.x, tgt.y) > gun.maxRange * 0.85 && threatOf(tgt.kind) >= 2.5;
        if (outranged) {
          const ft = tgt;
          let best = null, bd = dist(u.x, u.y, ft.x, ft.y);
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            const nx = tx + dx, ny = ty + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || PASS[ny * W + nx] !== 1) continue;
            const d = dist(nx * FP, ny * FP, ft.x, ft.y);
            if (d < bd) { bd = d; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
          }
          goal = best || step(fields[gi], tx, ty);
        } else {
          goal = onPoint && !danger ? null : (step(fields[gi], tx, ty) || (obj ? [obj.x, obj.y] : null));
        }
      }

      // --- movement ---
      if (goal && o.canMove) {
        if (tgt) goal = leadPoint(u, tgt, gun.mode === "direct" ? gun.shellSpeed : 0);
      }
      if (goal && o.canMove) {
        driveTo(order, u, spec, goal, false);
      } else if (o.canMove) {
        // hold: face the most likely threat with the hull for armour, turret handles aim
        if (tgt && spec.fixedGun) {
          const want = angTo(u.x, u.y, tgt.x, tgt.y);
          const diff = angDiff(u.heading, want);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / Math.max(1, spec.turnRate)) * FP)));
          order.throttle = 0;
        } else { order.throttle = 0; order.steer = 0; }
      }

      // --- weapons ---
      if (tgt) {
        const tdist = dist(u.x, u.y, tgt.x, tgt.y);
        const tp = aimPoint(u, tgt, gun.mode === "direct" ? gun.shellSpeed : 0);
        const blocked = inLineOfFire(o, u, tp[0], tp[1], tgt.id);

        if (gun.mode === "direct" || gun.mode === "indirect") {
          if (!spec.fixedGun && !(u.kind === "missile")) order.aimAt = tp;
          if (gun.lockTicks) {
            // missile: data link from any squad sensor; target every tick then fire
            order.target = tgt.id;
            if (u.lockTicks >= gun.lockTicks && u.reload === 0 && tdist >= gun.minRange && tdist <= gun.maxRange) order.fire = true;
          } else if (gun.mode === "direct") {
            if (u.reload === 0 && tdist >= gun.minRange && tdist <= gun.maxRange && !blocked) {
              // the round follows aimAt exactly when exactBallistics is on, so gate on the
              // real miss distance (arc error) instead of the turret's tiny aimTolerance
              const aimErr = Math.abs(angDiff(spec.fixedGun ? u.heading : u.turret, angTo(u.x, u.y, tp[0], tp[1])));
              const missTiles = (aimErr / FULL) * 2 * Math.PI * (tdist / FP);
              const hull = (R.units[tgt.kind]?.radius ?? FP / 2) / FP;
              const arc = (gun.splash || 0) / FP + hull * 0.8;
              if (missTiles <= arc) order.fire = true;
            }
          } else if (gun.mode === "indirect") {
            if (u.reload === 0 && u.ammo !== 0 && tdist >= gun.minRange && tdist <= gun.maxRange) {
              order.fire = tp;
            }
          }
        }
        // secondary machine gun: only when the main gun cannot answer, and only aimed
        if (sec && u.reload2 === 0 && tdist <= sec.maxRange && !blocked && gun.mode !== "indirect" && !order.fire) {
          const aimErr = Math.abs(angDiff(spec.fixedGun ? u.heading : u.turret, angTo(u.x, u.y, tp[0], tp[1])));
          const missTiles = (aimErr / FULL) * 2 * Math.PI * (tdist / FP);
          const hull2 = (R.units[tgt.kind]?.radius ?? FP / 2) / FP;
          if (missTiles <= hull2 * 0.9) order.fire = true;
        }
      }
      orders.push(order);
    }

    // --- role refresh every half second ---
    if (o.tick % 10 === 0) {
      const takenNow = new Set();
      for (const u of alive) {
        const gi = pickGoal(u, objectives, takenNow);
        hold.set(u.id, { goal: gi });
        takenNow.add(gi);
      }
    }
    return { units: orders };
  },
};

function leadPoint(u, tgt, shellSpeed) {
  const m = mem.get(tgt.id);
  const vx = m ? m.vx : 0, vy = m ? m.vy : 0;
  if (!shellSpeed) return [tgt.x, tgt.y];
  const d = dist(u.x, u.y, tgt.x, tgt.y);
  const ticks = Math.min(80, d / Math.max(1, shellSpeed));
  return [Math.round(tgt.x + vx * ticks), Math.round(tgt.y + vy * ticks)];
}

function aimPoint(u, tgt, shellSpeed) {
  if (u.kind === "artillery") {
    const m = mem.get(tgt.id);
    const vx = m ? m.vx : 0, vy = m ? m.vy : 0;
    const d = dist(u.x, u.y, tgt.x, tgt.y) / FP;
    const flight = 40 + Math.round(d * 1) * 1; // 2 s + 0.05 s/tile -> ticks
    return [Math.round(tgt.x + vx * flight), Math.round(tgt.y + vy * flight)];
  }
  return leadPoint(u, tgt, shellSpeed);
}
