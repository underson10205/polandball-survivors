// Polandball Survivors - Core Authoritative Simulation & 60FPS Renderer
window.PBEngine = (() => {
  const Data = window.PBData;
  const Renderer = window.PBRenderer;
  const Audio = window.PBAudio;
  const Storage = window.PBStorage;
  const Net = window.PBNetwork;

  const MAX_WEAPONS = 6;
  const MAX_PASSIVES = 6;
  function getEnemyCap(t) {
    if (t < 180) {
      return Math.round(180 + (t / 180) * 40); // 180 -> 220
    }
    // 3 min to 6 min: massive swarm escalation up to 680 enemies! (True late-game horde crush)
    const progress = Math.min(1, (t - 180) / 180);
    return Math.round(220 + Math.pow(progress, 1.1) * 460);
  }
  const MAX_PROJECTILES = 160;
  const MAX_ZONES = 18;
  const MAX_PARTICLES = 90;
  const MAX_TEXTS = 24;
  const WORLD_SPAWN_MIN = 460;
  const WORLD_SPAWN_MAX = 680;
  const GRID_CELL = 110;

  let canvas = null;
  let ctx = null;
  let rafId = null;
  let lastFrameTs = 0;

  // Spatial Hash Grid (numeric keys -> zero string allocation per frame!)
  const enemyGrid = new Map();
  let zoneSprites = null;

  function gridKey(cx, cy) {
    return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
  }

  function rebuildEnemyGrid() {
    enemyGrid.clear();
    const list = state.enemies;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const k = gridKey(Math.floor(e.x / GRID_CELL), Math.floor(e.y / GRID_CELL));
      let cell = enemyGrid.get(k);
      if (!cell) {
        cell = [];
        enemyGrid.set(k, cell);
      }
      cell.push(e);
    }
  }

  function forEachEnemyNear(x, y, range, fn) {
    const r = range + 48; // account for largest boss radius
    const minX = Math.floor((x - r) / GRID_CELL);
    const maxX = Math.floor((x + r) / GRID_CELL);
    const minY = Math.floor((y - r) / GRID_CELL);
    const maxY = Math.floor((y + r) / GRID_CELL);
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        const cell = enemyGrid.get(gridKey(cx, cy));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) {
          const e = cell[i];
          if (e.hp > 0 && fn(e) === false) return;
        }
      }
    }
  }

  function getZoneSprite(evolved) {
    if (!zoneSprites) {
      const make = (isEvo) => {
        const c = document.createElement('canvas');
        c.width = 128;
        c.height = 128;
        const gctx = c.getContext('2d');
        const grad = gctx.createRadialGradient(64, 64, 4, 64, 64, 62);
        if (isEvo) {
          grad.addColorStop(0, '#e0f2fe');
          grad.addColorStop(0.5, '#38bdf8');
          grad.addColorStop(1, 'rgba(37, 99, 235, 0)');
        } else {
          grad.addColorStop(0, '#fef08a');
          grad.addColorStop(0.55, '#f97316');
          grad.addColorStop(1, 'rgba(220, 38, 38, 0)');
        }
        gctx.fillStyle = grad;
        gctx.fillRect(0, 0, 128, 128);
        return c;
      };
      zoneSprites = { normal: make(false), evolved: make(true) };
    }
    return evolved ? zoneSprites.evolved : zoneSprites.normal;
  }

  function pushProjectile(pr) {
    if (state.projectiles.length >= MAX_PROJECTILES) {
      state.projectiles.shift();
    }
    state.projectiles.push(pr);
  }

  let callbacks = {
    onHudUpdate: () => {},
    onLevelUpOpen: () => {},
    onLevelUpWait: () => {},
    onLevelUpClose: () => {},
    onChestOpen: () => {},
    onGameOver: () => {},
    onBossWarning: () => {},
    onToast: () => {}
  };

  const PLAYER_COLORS = ['#fde047', '#38bdf8', '#4ade80'];

  let state = null;
  let guestInterp = { enemies: new Map(), players: new Map(), lastSnap: null };
  let localInput = { dx: 0, dy: 0, dash: false };
  let guestRemoteInputs = {}; // pid -> { dx, dy, dash }
  let snapAccum = 0;
  let inputSendAccum = 0;
  let hudAccum = 0;

  function getPlayerByPid(pid) {
    if (!state) return null;
    return state.players.find(p => p.pid === pid) || null;
  }

  function init(canvasEl, cbs) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d');
    callbacks = { ...callbacks, ...cbs };
    resize();
    window.addEventListener('resize', resize);
  }

  function resize() {
    if (!canvas) return;
    // Cap DPR at 1.5 for crisp visuals without 4x Retina fill-rate stalls
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function createPlayer(pid, charId, x, y, shopBonuses) {
    const def = Data.CHARACTERS.find(c => c.id === charId) || Data.CHARACTERS[0];
    const sb = shopBonuses || { mightMult: 1, maxHpFlat: 0, speedMult: 1, cooldownMult: 1, magnetMult: 1, armorFlat: 0, greedMult: 1, revives: 0 };
    const maxHp = Math.round(def.stats.maxHp + sb.maxHpFlat);
    const p = {
      pid, // 0 = 1P(Host), 1 = 2P(Guest), 2 = 3P(Guest)
      charId: def.id,
      name: def.name,
      x, y,
      vx: 0, vy: 0,
      lookX: 1, lookY: 0,
      radius: 21,
      hp: maxHp,
      maxHp,
      baseStats: { ...def.stats },
      shop: sb,
      revivesLeft: sb.revives || 0,
      weapons: [{ id: def.startWeapon, level: 1, evolved: false, cd: 0.25, damageDealt: 0 }],
      passives: {},
      invuln: 0,
      hitFlash: 0,
      dashCd: 0,
      dashTime: 0,
      dashDirX: 1,
      dashDirY: 0,
      downed: false,
      disconnected: false,
      reviveProgress: 0,
      emote: null,
      emoteTimer: 0,
      orbitAngle: 0,
      orbitActiveTimer: 0,
      orbitCdTimer: 0,
      synergyActive: false,
      speedBoostTimer: 0,
      vampireSword: !!sb.vampireSword,
      vampireHelm: !!sb.vampireHelm,
      vampireArmor: !!sb.vampireArmor,
      vampireShield: !!sb.vampireShield,
      vampireSet: !!sb.vampireSet,
      vampireBarrierTimer: 0,
      vampireBarrierCooldown: 0,
      vampireDrainCd: 0
    };
    Storage.recordWeaponSeen(def.startWeapon, false);
    return p;
  }

  function getComputedStats(p) {
    let speedMult = p.shop.speedMult;
    let cooldownMult = p.shop.cooldownMult;
    let mightMult = p.shop.mightMult;
    let areaMult = 1.0 + (p.shop.areaBonus || 0);
    let magnetMult = p.shop.magnetMult;
    let xpMult = p.baseStats.xpMult + (p.shop.xpBonus || 0);
    let maxHpBonus = 0;
    let regenBonus = p.shop.regenFlat || 0;
    let armorBonus = p.shop.armorFlat;
    let amountBonus = p.shop.amountFlat || 0;
    let projSpeedMult = 1.0;
    let critChance = 0.14 + (p.shop.critBonus || 0);
    let knockbackMult = 1.0;
    let durationMult = 1.0;
    const rangedCut = Math.min(1.0, p.shop.rangedCut || 0);

    for (const [passId, lvl] of Object.entries(p.passives)) {
      const def = Data.PASSIVES[passId];
      if (!def || lvl <= 0) continue;
      if (def.stat === 'speedMult') speedMult += def.perLevel * lvl;
      if (def.stat === 'cooldownMult') cooldownMult += def.perLevel * lvl;
      if (def.stat === 'mightMult') mightMult += def.perLevel * lvl;
      if (def.stat === 'areaMult') areaMult += def.perLevel * lvl;
      if (def.stat === 'magnetMult') magnetMult += def.perLevel * lvl;
      if (def.stat === 'xpMult') xpMult += def.perLevel * lvl;
      if (def.stat === 'maxHpFlat') maxHpBonus += def.perLevel * lvl;
      if (def.stat === 'regenFlat') regenBonus += def.perLevel * lvl;
      if (def.stat === 'armorFlat') armorBonus += def.perLevel * lvl;
      if (def.stat === 'amountFlat') amountBonus += def.perLevel * lvl;
      if (def.stat === 'projSpeedMult') projSpeedMult += def.perLevel * lvl;
      if (def.stat === 'critChance') critChance += def.perLevel * lvl;
      if (def.stat === 'knockbackMult') knockbackMult += def.perLevel * lvl;
      if (def.stat === 'durationMult') durationMult += def.perLevel * lvl;
      if (def.stat === 'gearBonus') {
        amountBonus += Math.ceil(lvl / 2); // +1 at Lv.1, +2 at Lv.3, +3 at Lv.5
        cooldownMult -= 0.04 * lvl;
      }
      if (def.stat === 'mightAndSpeed') {
        mightMult += 0.08 * lvl;
        speedMult += 0.05 * lvl;
      }
      if (def.stat === 'areaAndRegen') {
        areaMult += 0.08 * lvl;
        regenBonus += 0.35 * lvl;
      }
      if (def.stat === 'areaAndMight') {
        areaMult += 0.08 * lvl;
        mightMult += 0.07 * lvl;
      }
      if (def.stat === 'critAndMight') {
        critChance += 0.08 * lvl;
        mightMult += 0.06 * lvl;
      }
      if (def.stat === 'mightAndProjSpeed') {
        mightMult += 0.09 * lvl;
        projSpeedMult += 0.08 * lvl;
      }
      if (def.stat === 'maxHpAndRegen') {
        maxHpBonus += 25 * lvl;
        regenBonus += 0.40 * lvl;
      }
    }

    if (p.synergyActive) {
      cooldownMult *= 0.90; // +10% attack speed co-op synergy!
    }

    const baseSpeed = p.baseStats.speed * speedMult;
    const finalSpeed = (p.speedBoostTimer > 0 || p.speedBoostActive) ? baseSpeed * 1.35 : baseSpeed;

    return {
      maxHp: Math.round(p.baseStats.maxHp + p.shop.maxHpFlat + maxHpBonus),
      speed: finalSpeed,
      might: p.baseStats.might * mightMult,
      cooldown: Math.max(0.32, p.baseStats.cooldown * cooldownMult),
      area: p.baseStats.area * areaMult,
      amount: p.baseStats.amount + amountBonus,
      armor: p.baseStats.armor + armorBonus,
      regen: p.baseStats.regen + regenBonus,
      magnet: p.baseStats.magnet * magnetMult,
      xpMult,
      projSpeedMult,
      critChance: Math.min(0.85, critChance),
      knockbackMult,
      durationMult,
      rangedCut
    };
  }

  function getWeaponStats(w, pStats) {
    const def = Data.WEAPONS[w.id];
    const b = def.base;
    const lv = Math.min(def.maxLevel, w.level);
    const evo = w.evolved;
    // Evolved Laser keeps full satellite power; Evolved Pilum has balanced legion barrage
    const isEvoLaser = evo && w.id === 'laser';
    const isEvoPilum = evo && w.id === 'pilum';

    const evoDmgMult = evo ? (isEvoLaser ? 1.9 : (isEvoPilum ? 1.75 : 1.58)) : 1;
    const evoCdMult = evo ? (isEvoLaser ? 0.66 : (isEvoPilum ? 0.68 : 0.75)) : 1;
    const evoCountAdd = evo ? (isEvoLaser ? 2 : (isEvoPilum ? 2 : 1)) : 0;
    const evoAreaMult = evo ? (isEvoLaser ? 1.48 : (isEvoPilum ? 1.35 : 1.24)) : 1;
    const evoSpeedMult = evo ? (isEvoLaser ? 1.22 : (isEvoPilum ? 1.25 : 1.18)) : 1;
    const evoDurMult = evo ? (isEvoLaser ? 1.65 : 1.40) : 1;
    const evoKbMult = evo ? (isEvoLaser ? 1.6 : (isEvoPilum ? 1.60 : 1.40)) : 1;

    let damage = b.damage * (1 + (lv - 1) * 0.35) * evoDmgMult;
    let cooldown = b.cooldown * Math.pow(0.915, lv - 1) * evoCdMult;
    let count = b.count + Math.floor(lv / 2) + evoCountAdd + pStats.amount;
    let area = (b.area || 1) * (1 + (lv - 1) * 0.11) * evoAreaMult * pStats.area;
    let speed = (b.speed || 350) * (1 + (lv - 1) * 0.06) * evoSpeedMult * (pStats.projSpeedMult || 1);
    let pierce = (b.pierce || 1) + Math.floor(lv / 2) + (evo ? 99 : 0);
    let duration = (b.duration || 2.5) * (1 + (lv - 1) * 0.14) * evoDurMult * (pStats.durationMult || 1);

    if (w.id === 'katana' && lv >= 2) count = Math.max(count, 2);
    if (w.id === 'teacup' && evo) { count = Math.max(7, count + 1); duration = 999; cooldown = 0.1; }
    if (w.id === 'roar') count = 1;
    if (w.id === 'baguette') {
      pierce = (b.pierce || 12) + (lv - 1) * 3 + (evo ? 99 : 0);
      duration = Math.max(2.8, duration * (evo ? 1.15 : 1.0));
      if (evo) count = Math.min(4, Math.max(3, 3 + pStats.amount));
    }
    if (w.id === 'hoe') {
      count = Math.min(4, Math.max(1, b.count + Math.floor((lv - 1) / 2) + (evo ? 1 : 0) + pStats.amount));
      pierce = (b.pierce || 4) + lv * 2 + (evo ? 8 : 0);
    }
    if (w.id === 'puukko') {
      count = Math.min(6, Math.max(1, b.count + Math.floor((lv - 1) / 2) + (evo ? 2 : 0) + pStats.amount));
      pierce = (b.pierce || 99) + (evo ? 99 : 0);
      if (evo) damage *= 1.35;
    }
    if (w.id === 'maracas') {
      const baseNoteCount = [3, 4, 4, 5, 5][Math.min(4, Math.max(0, lv - 1))];
      count = Math.min(evo ? 7 : 5, Math.max(1, baseNoteCount + (evo ? 1 : 0) + pStats.amount));
      if (evo) damage *= 1.25;
    }
    if (w.id === 'hockey_puck') {
      count = Math.min(5, Math.max(1, b.count + Math.floor((lv - 1) / 2) + (evo ? 1 : 0) + pStats.amount));
      pierce = (b.pierce || 6) + lv * 2 + (evo ? 12 : 0);
      if (evo) damage *= 1.20;
    }

    return {
      damage: Math.round(damage * pStats.might),
      cooldown: Math.max(0.14, cooldown * pStats.cooldown),
      count: Math.min(14, Math.max(1, count)),
      area,
      speed,
      pierce,
      duration,
      knockback: (b.knockback || 90) * evoKbMult * (pStats.knockbackMult || 1)
    };
  }

  function start(config) {
    // config: { mode: 'solo'|'coop_host'|'coop_guest', stageId, difficultyId?, myPid?, players?: [{ pid, charId, shop }], p1Char?, p2Char?, p2Shop? }
    const stage = Data.STAGES.find(s => s.id === config.stageId) || Data.STAGES[0];
    const difficulty = (Data.DIFFICULTIES || []).find(d => d.id === config.difficultyId) || (Data.DIFFICULTIES || [])[1] || {
      id: 'normal', name: 'ノーマル', icon: '⚔️', enemyHpMult: 1, bossHpMult: 1, enemyDmgMult: 1, spawnMult: 1, healBonus: 0, coinMult: 1
    };
    const shop1 = Storage.getShopBonuses();

    let playerSpecs = config.players;
    if (!Array.isArray(playerSpecs) || playerSpecs.length === 0) {
      if (config.mode === 'coop_host' || config.mode === 'coop_guest') {
        playerSpecs = [
          { pid: 0, charId: config.p1Char || 'poland', shop: shop1 },
          { pid: 1, charId: config.p2Char || 'japan', shop: config.p2Shop || shop1 }
        ];
      } else {
        playerSpecs = [{ pid: 0, charId: config.p1Char || 'poland', shop: shop1 }];
      }
    }

    const spawnOffsets = playerSpecs.length === 1
      ? [[0, 0]]
      : (playerSpecs.length === 2 ? [[-45, 0], [45, 0]] : [[0, -45], [-46, 36], [46, 36]]);

    const players = playerSpecs.map((spec, idx) => {
      const [ox, oy] = spawnOffsets[idx] || [idx * 40, 0];
      return createPlayer(spec.pid, spec.charId || 'poland', ox, oy, spec.shop || shop1);
    });

    const myPid = typeof config.myPid === 'number'
      ? config.myPid
      : (config.mode === 'coop_guest' ? (players[1]?.pid ?? 1) : players[0].pid);
    const myStartP = players.find(p => p.pid === myPid) || players[0];

    state = {
      mode: config.mode,
      myPid,
      stage,
      difficulty,
      running: true,
      paused: false,
      endless: false,
      victoryTriggered: false,
      ended: false,
      time: 0,
      nextEid: 1,
      players,
      enemies: [],
      projectiles: [],
      enemyBullets: [],
      zones: [],
      beams: [],
      slashes: [],
      novas: [],
      chains: [],
      pickups: [],
      particles: [],
      texts: [],
      xp: 0,
      xpNeed: 18,
      level: 1,
      kills: 0,
      coinsEarned: 0,
      evolvedCount: 0,
      revivedPartnerCount: 0,
      spawnAccum: 0,
      midBossIndex: 0,
      finalBossSpawned: false,
      shake: 0,
      camera: { x: myStartP.x, y: myStartP.y },
      levelUp: {
        active: false,
        choicesByPid: {},
        pickedByPid: {}
      },
      chestPending: false,
      customBgm: config.customBgm || null
    };

    guestInterp = { enemies: new Map(), players: new Map(), lastSnap: null };
    localInput = { dx: 0, dy: 0, dash: false };
    guestRemoteInputs = {};
    for (const p of players) {
      if (p.pid !== 0) guestRemoteInputs[p.pid] = { dx: 0, dy: 0, dash: false };
    }
    snapAccum = 0;
    inputSendAccum = 0;
    hudAccum = 0;

    // Unlock first play / co-op achievements
    const s = Storage.get();
    s.totalRuns += 1;
    Storage.save();
    tryUnlockAch('first_play');
    if (config.mode !== 'solo') tryUnlockAch('coop_play');
    Storage.updateDailyMission('play', 1);

    Audio.ensure();
    const initialBgm = (state.customBgm && state.customBgm !== 'auto') ? state.customBgm : stage.id;
    Audio.startBgm(initialBgm);

    if (rafId) cancelAnimationFrame(rafId);
    lastFrameTs = performance.now();
    rafId = requestAnimationFrame(loop);
    emitHud();
  }

  function stop() {
    if (state) state.running = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    Audio.stopBgm();
  }

  function setPaused(p) {
    if (!state || state.mode !== 'solo') return;
    state.paused = p;
  }

  function setLocalInput(dx, dy, dash = false) {
    localInput.dx = dx;
    localInput.dy = dy;
    if (dash) localInput.dash = true;
  }

  function triggerDash() {
    localInput.dash = true;
  }

  function getMyCharId() {
    if (!state || !state.running) return null;
    const me = getPlayerByPid(state.myPid);
    return me ? me.charId : null;
  }

  function sendEmote(emoteId, customText = null) {
    if (!state || !state.running) return;
    const me = getPlayerByPid(state.myPid);
    let text = customText;
    if (!text) {
      if (emoteId === 'special') {
        const charDef = me ? Data.CHARACTERS.find(c => c.id === me.charId) : null;
        text = charDef ? charDef.special : '🚀 Poland can into space!!';
      } else {
        const def = Data.EMOTES.find(e => e.id === emoteId);
        if (!def) return;
        text = `${def.icon} ${def.label}`;
      }
    }
    if (me) {
      me.emote = text;
      me.emoteTimer = 2.8;
      me.lastAutoSpeechTime = state.time;
    }
    Audio.playSfx('emote');

    if (state.mode === 'coop_guest') {
      Net.send('emote', { text });
    } else if (state.mode === 'coop_host') {
      Net.send('emote', { pid: state.myPid, text });
    }
  }

  function triggerPlayerAutoSpeech(p, eventType) {
    if (!state || !state.running || !p || p.dead) return;
    if (p.emote && p.emoteTimer > 0.8) return;
    if (state.time - (p.lastAutoSpeechTime || 0) < 5.5) return;
    const charDef = Data.CHARACTERS.find(c => c.id === p.charId);
    let pool = [];
    if (eventType === 'levelup') {
      pool = charDef?.levelQuotes || ['⚡ レベルアップ！強くなった！', '✨ 力がみなぎる！', charDef?.special];
    } else if (eventType === 'evolve') {
      pool = ['🌟 武器進化！究極奥義！', '✨ 真の力が覚醒した！', charDef?.special];
    } else if (eventType === 'lowhp') {
      pool = ['😱 Kurwa! 死ぬ！', '🆘 助けて！HPがヤバい！', '💦 メディックー！'];
    } else if (eventType === 'boss_kill') {
      pool = ['🏆 ボス撃破！ざまあみろ！', '🎉 我らの勝利だ！', charDef?.special];
    } else if (eventType === 'food') {
      pool = ['😋 うまい！回復した！', '🍲 ごちそうさま！', '✨ 生き返った！'];
    }
    pool = (pool || []).filter(Boolean);
    if (!pool.length) return;
    const text = pool[Math.floor(Math.random() * pool.length)];
    p.emote = text;
    p.emoteTimer = 2.5;
    p.lastAutoSpeechTime = state.time;
    if (p.pid === state.myPid) {
      if (state.mode === 'coop_guest') Net.send('emote', { text });
      else if (state.mode === 'coop_host') Net.send('emote', { pid: state.myPid, text });
    }
  }

  function tryUnlockAch(id) {
    const ach = Storage.unlockAchievement(id);
    if (ach) {
      callbacks.onToast(`🏆 実績解除: ${ach.name} (+${ach.reward}🪙)`);
    }
  }

  function handlePeerDisconnected(pid) {
    if (!state || state.mode !== 'coop_host') return;
    const p = getPlayerByPid(pid);
    if (p) {
      p.disconnected = true;
      p.downed = true;
      p.hp = 0;
      p.emote = '📡 切断';
      p.emoteTimer = 4;
    }
    delete guestRemoteInputs[pid];
    // If level-up modal was waiting on the disconnected peer, unblock remaining players immediately
    if (state.levelUp.active) {
      state.levelUp.pickedByPid[pid] = true;
      checkAllPickedLevelUp();
    }
  }

  // === NETWORK MESSAGE HANDLERS ===
  function handleNetMessage(type, payload, fromPid = 1) {
    if (!state) return;

    if (state.mode === 'coop_host') {
      if (type === 'inp') {
        if (!guestRemoteInputs[fromPid]) guestRemoteInputs[fromPid] = { dx: 0, dy: 0, dash: false };
        guestRemoteInputs[fromPid].dx = payload.dx || 0;
        guestRemoteInputs[fromPid].dy = payload.dy || 0;
        if (payload.dash) guestRemoteInputs[fromPid].dash = true;
      } else if (type === 'lvl_pick') {
        applyLevelChoice(fromPid, payload.choice);
      } else if (type === 'emote') {
        const gp = getPlayerByPid(fromPid);
        if (gp) {
          gp.emote = payload.text;
          gp.emoteTimer = 2.6;
          Audio.playSfx('emote');
          // Relay emote to all guests (so 3P sees 2P's emote and vice versa!)
          Net.send('emote', { pid: fromPid, text: payload.text });
        }
      }
      return;
    }

    if (state.mode === 'coop_guest') {
      if (type === 'snap') {
        applyGuestSnapshot(payload);
      } else if (type === 'fx') {
        if (payload.sfx) Audio.playSfx(payload.sfx);
        if (payload.shake) state.shake = Math.max(state.shake, payload.shake);
        if (payload.bossWarn) {
          callbacks.onBossWarning(payload.bossWarn);
        }
        if (payload.bgm) Audio.setBgmMode(payload.bgm);
        if (payload.text) {
          state.texts.push({ x: payload.x, y: payload.y, text: payload.text, color: payload.color || '#fff', life: 0.75, maxLife: 0.75, big: !!payload.big });
        }
        if (payload.burst) {
          spawnBurst(payload.x, payload.y, payload.color || '#facc15', payload.count || 10);
        }
      } else if (type === 'emote') {
        const p = getPlayerByPid(payload.pid);
        if (p) { p.emote = payload.text; p.emoteTimer = 2.6; }
        Audio.playSfx('emote');
      } else if (type === 'lvl_open') {
        state.levelUp.active = true;
        Audio.playSfx('levelup');
        callbacks.onLevelUpOpen(payload.choices, payload.level, state.players.length);
      } else if (type === 'lvl_wait') {
        callbacks.onLevelUpWait(payload.msg);
      } else if (type === 'lvl_close') {
        state.levelUp.active = false;
        callbacks.onLevelUpClose();
      } else if (type === 'chest') {
        Audio.playSfx('chest');
        callbacks.onChestOpen(payload.rewards, true, payload.dropCount || 1);
      } else if (type === 'gameover') {
        state.ended = true;
        Audio.stopBgm();
        Audio.playSfx(payload.victory ? 'victory' : 'hurt');
        if (payload.coinsEarned > 0) Storage.addCoins(payload.coinsEarned);
        callbacks.onGameOver(payload);
      }
    }
  }

  // === MAIN LOOP ===
  function loop(ts) {
    if (!state || !state.running) return;
    const rawDt = (ts - lastFrameTs) / 1000;
    lastFrameTs = ts;
    const dt = Math.min(0.05, Math.max(0.001, rawDt));

    if (state.mode === 'coop_guest') {
      updateGuest(dt);
    } else if (!state.paused && !state.ended && !state.levelUp.active && !state.chestPending) {
      updateAuthoritative(dt);
    } else {
      // Still tick shake & particles subtly if needed
      if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 25);
    }

    render();

    hudAccum += dt;
    if (hudAccum >= 0.1) {
      hudAccum = 0;
      emitHud();
    }

    rafId = requestAnimationFrame(loop);
  }

  // === AUTHORITATIVE SIMULATION (SOLO & CO-OP HOST) ===
  function updateAuthoritative(dt) {
    state.time += dt;
    if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 28);
    rebuildEnemyGrid();

    // 1. Co-op friendship synergy check (supports 2P and 3P!)
    if (state.players.length >= 2) {
      for (const p of state.players) {
        if (p.downed || p.disconnected) { p.synergyActive = false; continue; }
        p.synergyActive = state.players.some(other =>
          other.pid !== p.pid && !other.downed && !other.disconnected && Math.hypot(other.x - p.x, other.y - p.y) < 240
        );
      }
    }

    // 2. Update Players
    for (let i = 0; i < state.players.length; i++) {
      const p = state.players[i];
      if (p.disconnected) { p.vx = 0; p.vy = 0; continue; }
      const inp = p.pid === 0 ? localInput : (guestRemoteInputs[p.pid] || { dx: 0, dy: 0, dash: false });
      const stats = getComputedStats(p);
      p.maxHp = stats.maxHp;

      if (p.invuln > 0) p.invuln = Math.max(0, p.invuln - dt);
      if (p.speedBoostTimer > 0) p.speedBoostTimer = Math.max(0, p.speedBoostTimer - dt);
      if (p.vampireBarrierTimer > 0) p.vampireBarrierTimer = Math.max(0, p.vampireBarrierTimer - dt);
      if (p.vampireBarrierCooldown > 0) p.vampireBarrierCooldown = Math.max(0, p.vampireBarrierCooldown - dt);
      if (p.vampireDrainCd > 0) p.vampireDrainCd = Math.max(0, p.vampireDrainCd - dt);
      if (p.hitFlash > 0) p.hitFlash = Math.max(0, p.hitFlash - dt * 4);
      if (p.dashCd > 0) p.dashCd = Math.max(0, p.dashCd - dt);
      if (p.emoteTimer > 0) {
        p.emoteTimer -= dt;
        if (p.emoteTimer <= 0) p.emote = null;
      }

      if (p.downed) {
        p.vx = 0; p.vy = 0;
        // Check if any alive teammate(s) are reviving!
        const revivers = state.players.filter(other => other.pid !== p.pid && !other.downed && !other.disconnected && Math.hypot(other.x - p.x, other.y - p.y) < 88);
        if (revivers.length > 0) {
          p.reviveProgress += (dt / 2.4) * (revivers.length >= 2 ? 1.55 : 1);
          if (p.reviveProgress >= 1) {
            p.downed = false;
            p.reviveProgress = 0;
            p.hp = Math.round(p.maxHp * 0.55);
            p.invuln = 2.6;
            state.revivedPartnerCount++;
            tryUnlockAch('coop_revive');
            Audio.playSfx('revive');
            spawnBurst(p.x, p.y, '#fde047', 22);
            addFloatingText(p.x, p.y - 30, '✨ REVIVE!!', '#fde047', true);
            broadcastFx({ sfx: 'revive', burst: true, x: p.x, y: p.y, color: '#fde047', count: 22, text: '✨ REVIVE!!', big: true });
          }
        } else {
          p.reviveProgress = Math.max(0, p.reviveProgress - dt * 0.35);
        }
        continue;
      }

      // Natural HP regeneration
      if (stats.regen > 0 && p.hp < p.maxHp) {
        p.hp = Math.min(p.maxHp, p.hp + stats.regen * dt);
      }

      // Movement & Dash
      let mx = inp.dx || 0;
      let my = inp.dy || 0;
      const mag = Math.hypot(mx, my);
      if (mag > 0.05) {
        mx /= Math.max(1, mag);
        my /= Math.max(1, mag);
        p.lookX = mx;
        p.lookY = my;
      }

      if (inp.dash && p.dashCd <= 0) {
        p.dashCd = p.vampireSet ? 1.0 : 2.6;
        p.dashTime = 0.18;
        p.invuln = Math.max(p.invuln, 0.28);
        p.dashDirX = mag > 0.1 ? mx : p.lookX;
        p.dashDirY = mag > 0.1 ? my : p.lookY;
        Audio.playSfx('dash');
        spawnBurst(p.x, p.y, p.vampireHelm ? '#d946ef' : '#38bdf8', p.vampireHelm ? 12 : 8);
        if (state.mode === 'coop_host') broadcastFx({ sfx: 'dash' });
      }
      inp.dash = false;

      if (p.dashTime > 0) {
        p.dashTime -= dt;
        const dashSpeedMult = p.vampireHelm ? (2.85 * 1.5) : 2.85; // ヴァンパイアヘルムでダッシュ移動距離1.5倍！
        p.vx = p.dashDirX * stats.speed * dashSpeedMult;
        p.vy = p.dashDirY * stats.speed * dashSpeedMult;
      } else {
        p.vx = mx * stats.speed;
        p.vy = my * stats.speed;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;

      // Update Weapons
      updatePlayerWeapons(p, stats, dt);
    }

    // Check total defeat (all connected players downed)
    if (state.players.every(p => p.downed || p.disconnected)) {
      finishRun(false);
      return;
    }

    // 3. Camera smoothly follows local player (1P)
    const camTarget = getPlayerByPid(state.myPid) || state.players[0];
    state.camera.x += (camTarget.x - state.camera.x) * Math.min(1, dt * 9);
    state.camera.y += (camTarget.y - state.camera.y) * Math.min(1, dt * 9);

    // 4. Spawn Enemies & Bosses
    updateSpawning(dt);

    // 5. Update Enemies & Rebuild Spatial Grid for Projectile/Zone Collisions
    updateEnemies(dt);
    rebuildEnemyGrid();

    // 6. Update Projectiles, Enemy Bullets, Zones, Slashes, Beams, Novas
    updateProjectiles(dt);
    updateEnemyBullets(dt);
    updateZones(dt);
    updateVisualEffects(dt);

    // 7. Update Pickups (XP, Coins, Heal, Magnet, Chests)
    updatePickups(dt);

    // 8. Broadcast Snapshot to Guests (20 Hz — smooth with 60fps interpolation)
    if (state.mode === 'coop_host') {
      snapAccum += dt;
      if (snapAccum >= 0.05) {
        snapAccum = 0;
        broadcastSnapshot();
      }
    }
  }

  function updatePlayerWeapons(p, stats, dt) {
    for (const w of p.weapons) {
      const def = Data.WEAPONS[w.id];
      const ws = getWeaponStats(w, stats);

      // Orbit weapon handled continuously
      if (def.type === 'orbit') {
        if (w.evolved) {
          p.orbitActiveTimer = 99;
          p.orbitAngle += ws.speed * 1.42 * dt;
          checkOrbitHits(p, w, ws);
        } else {
          if (p.orbitActiveTimer > 0) {
            p.orbitActiveTimer -= dt;
            p.orbitAngle += ws.speed * dt;
            checkOrbitHits(p, w, ws);
          } else {
            p.orbitCdTimer -= dt;
            if (p.orbitCdTimer <= 0) {
              p.orbitActiveTimer = ws.duration;
              p.orbitCdTimer = Math.max(0.45, ws.cooldown - ws.duration);
            }
          }
        }
        continue;
      }

      w.cd -= dt;
      if (w.cd <= 0) {
        w.cd = ws.cooldown;
        fireWeapon(p, w, def, ws);
      }
    }
  }

  function checkOrbitHits(p, w, ws) {
    // Teacup orbit stays close to player so enemies cannot enter the blind spot!
    // Area upgrades expand the cup hitbox itself instead of pushing it outward.
    const orbitR = w.evolved ? 78 : 70;
    const hitR = (w.evolved ? 32 : 28) * ws.area;
    for (let i = 0; i < ws.count; i++) {
      const a = p.orbitAngle + (i * Math.PI * 2) / ws.count;
      const ox = p.x + Math.cos(a) * orbitR;
      const oy = p.y + Math.sin(a) * orbitR;
      forEachEnemyNear(ox, oy, hitR, (e) => {
        if (e.orbitHitCd > 0) return;
        const dx = e.x - ox;
        const dy = e.y - oy;
        const sumR = hitR + e.radius;
        if (dx * dx + dy * dy < sumR * sumR) {
          e.orbitHitCd = w.evolved ? 0.16 : 0.20;
          damageEnemy(e, ws.damage, p, w, ox, oy, 220);
        }
      });
    }
  }

  function findNearestEnemy(x, y, maxDist = 750) {
    let best = null;
    let bestD2 = maxDist * maxDist;
    const list = state.enemies;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const dx = e.x - x;
      const dy = e.y - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = e; }
    }
    return best;
  }

  function fireWeapon(p, w, def, ws) {
    const target = findNearestEnemy(p.x, p.y);
    const baseAngle = target ? Math.atan2(target.y - p.y, target.x - p.x) : Math.atan2(p.lookY, p.lookX);

    switch (def.type) {
      case 'boomerang': {
        for (let i = 0; i < ws.count; i++) {
          const spread = (i - (ws.count - 1) / 2) * 0.32;
          const a = baseAngle + spread;
          pushProjectile({
            id: state.nextEid++,
            kind: 'plunger',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x, y: p.y,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            ax: -Math.cos(a) * ws.speed * 1.45,
            ay: -Math.sin(a) * ws.speed * 1.45,
            radius: (w.evolved ? 16.5 : 17) * ws.area,
            damage: ws.damage,
            pierce: 99,
            life: w.evolved ? 1.92 : 1.55,
            spin: 0,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'slash': {
        Audio.playSfx('slash');
        const dirA = Math.atan2(p.lookY, p.lookX);
        const dirs = [];
        if (w.evolved) {
          const c = Math.min(7, Math.max(5, ws.count + 1));
          for (let i = 0; i < c; i++) dirs.push(dirA + (i * Math.PI * 2) / c);
        } else {
          dirs.push(dirA);
          if (ws.count >= 2) dirs.push(dirA + Math.PI);
          for (let i = 2; i < ws.count; i++) dirs.push(dirA + (i % 2 === 0 ? 0.55 : -0.55) * Math.ceil(i / 2));
        }
        const range = (w.evolved ? 96 : 108) * ws.area;
        const slashHitR = range * 0.72;
        for (const a of dirs) {
          const sx = p.x + Math.cos(a) * (range * 0.52);
          const sy = p.y + Math.sin(a) * (range * 0.52);
          if (state.slashes.length < 28) {
            state.slashes.push({ x: sx, y: sy, angle: a, radius: range * 0.68, evolved: w.evolved, life: 0.24, maxLife: 0.24 });
          }
          forEachEnemyNear(sx, sy, slashHitR, (e) => {
            const dx = e.x - sx;
            const dy = e.y - sy;
            const sumR = slashHitR + e.radius;
            if (dx * dx + dy * dy < sumR * sumR) {
              damageEnemy(e, ws.damage, p, w, p.x, p.y, 130);
            }
          });
        }
        break;
      }

      case 'homing': {
        for (let i = 0; i < ws.count; i++) {
          const a = baseAngle + (i - (ws.count - 1) / 2) * 0.45;
          pushProjectile({
            id: state.nextEid++,
            kind: 'missile',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x, y: p.y,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            speed: ws.speed,
            radius: 13 * ws.area,
            blastRadius: (w.evolved ? 64 : 72) * ws.area,
            damage: ws.damage,
            pierce: 1,
            life: 2.6,
            retargetCd: 0,
            target: null,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'arc': {
        // France: Baguette high-piercing majestic arc & Evolved Parisian Tornado
        for (let i = 0; i < ws.count; i++) {
          const spread = (i - (ws.count - 1) / 2) * 0.38;
          const a = -Math.PI / 2 + spread + (p.lookX >= 0 ? 0.32 : -0.32);
          pushProjectile({
            id: state.nextEid++,
            kind: 'baguette',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x, y: p.y,
            vx: Math.cos(a) * ws.speed * 0.95,
            vy: Math.sin(a) * ws.speed * 1.05,
            gravity: w.evolved ? 0 : 380,
            spiralAngle: (i * Math.PI * 2) / ws.count,
            spiralR: 24,
            originX: p.x,
            originY: p.y,
            radius: (w.evolved ? 18 : 17.5) * ws.area,
            damage: ws.damage,
            pierce: w.evolved ? 99 : ws.pierce,
            life: w.evolved ? Math.min(3.2, Math.max(2.6, ws.duration * 0.85)) : Math.max(2.8, ws.duration * 0.95),
            spin: 0,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'rapid': {
        for (let i = 0; i < ws.count; i++) {
          const a = baseAngle + (i - (ws.count - 1) / 2) * 0.14;
          pushProjectile({
            id: state.nextEid++,
            kind: 'bratwurst',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 18,
            y: p.y + Math.sin(a) * 18,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            radius: 10 * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            life: 1.35,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'fan': {
        Audio.playSfx('slash');
        if (w.evolved) {
          // --- EVOLVED: レギオン大行進 (Legion Grand March) ---
          // 1. 360-degree radial Legion Ring of 8 golden javelins!
          const ringCount = 8;
          for (let i = 0; i < ringCount; i++) {
            const a = (i * Math.PI * 2) / ringCount + state.time * 2;
            pushProjectile({
              id: state.nextEid++,
              kind: 'pilum',
              evolved: true,
              owner: p.pid,
              weapon: w,
              x: p.x, y: p.y,
              vx: Math.cos(a) * ws.speed,
              vy: Math.sin(a) * ws.speed,
              radius: 14 * ws.area,
              damage: Math.round(ws.damage * 0.90),
              pierce: 99, // Infinite penetration for legion ring!
              life: 1.8,
              hitSet: new Map()
            });
          }
          // 2. Heavy Legion Phalanx spear salvo straight toward target!
          const phalanxCount = Math.min(3, Math.max(2, Math.floor(ws.count / 2)));
          const phalanxSpread = 0.20;
          for (let i = 0; i < phalanxCount; i++) {
            const spreadA = (i - (phalanxCount - 1) / 2) * phalanxSpread;
            const a = baseAngle + spreadA;
            pushProjectile({
              id: state.nextEid++,
              kind: 'pilum',
              evolved: true,
              isHeavyPhalanx: true,
              owner: p.pid,
              weapon: w,
              x: p.x + Math.cos(a) * 16,
              y: p.y + Math.sin(a) * 16,
              vx: Math.cos(a) * (ws.speed * 1.25),
              vy: Math.sin(a) * (ws.speed * 1.25),
              radius: 18 * ws.area,
              damage: Math.round(ws.damage * 1.35),
              pierce: 99,
              life: 2.0,
              hitSet: new Map()
            });
          }
        } else {
          // --- BASE: ピルム投槍陣 ---
          const total = ws.count;
          const arcSpan = Math.min(Math.PI * 0.75, 0.18 * total);
          for (let i = 0; i < total; i++) {
            const a = baseAngle - arcSpan / 2 + (total > 1 ? (i * arcSpan) / (total - 1) : 0);
            pushProjectile({
              id: state.nextEid++,
              kind: 'pilum',
              evolved: false,
              owner: p.pid,
              weapon: w,
              x: p.x, y: p.y,
              vx: Math.cos(a) * ws.speed,
              vy: Math.sin(a) * ws.speed,
              radius: 13 * ws.area,
              damage: ws.damage,
              pierce: ws.pierce,
              life: 1.7,
              hitSet: new Map()
            });
          }
        }
        break;
      }

      case 'nova': {
        Audio.playSfx('roar');
        const maxR = (w.evolved ? 136 : 148) * ws.area;
        if (state.novas.length < 18) {
          state.novas.push({ x: p.x, y: p.y, radius: 18, maxRadius: maxR, evolved: w.evolved, isRoar: true, life: 0.42, maxLife: 0.42 });
        }
        spawnBurst(p.x, p.y, w.evolved ? '#e0f2fe' : '#38bdf8', w.evolved ? 14 : 9);
        if (w.evolved) state.shake = Math.max(state.shake, 6);
        forEachEnemyNear(p.x, p.y, maxR, (e) => {
          const dx = e.x - p.x;
          const dy = e.y - p.y;
          const sumR = maxR + e.radius;
          if (dx * dx + dy * dy < sumR * sumR) {
            damageEnemy(e, ws.damage, p, w, p.x, p.y, ws.knockback);
            if (w.evolved) e.slowTimer = 2.1;
          }
        });
        break;
      }

      case 'lightning': {
        // Evolved Laser (Satellite Orbital Cannon) stays at FULL original strength & area!
        const candidates = [];
        const maxR2 = 560 * 560;
        for (let i = 0; i < state.enemies.length; i++) {
          const e = state.enemies[i];
          const dx = e.x - p.x;
          const dy = e.y - p.y;
          if (dx * dx + dy * dy < maxR2) candidates.push(e);
        }
        if (candidates.length === 0) break;
        Audio.playSfx('laser');
        for (let i = 0; i < ws.count; i++) {
          const t = candidates[Math.floor(Math.random() * candidates.length)];
          if (!t) continue;
          const hitR = (w.evolved ? 68 : 42) * ws.area;
          if (state.beams.length < 18) {
            state.beams.push({ x: t.x, y: t.y, radius: hitR, evolved: w.evolved, life: 0.28, maxLife: 0.28 });
          }
          forEachEnemyNear(t.x, t.y, hitR, (e) => {
            const dx = e.x - t.x;
            const dy = e.y - t.y;
            const sumR = hitR + e.radius;
            if (dx * dx + dy * dy < sumR * sumR) {
              damageEnemy(e, ws.damage, p, w, t.x, t.y, 40);
            }
          });
        }
        break;
      }

      case 'zone': {
        for (let i = 0; i < ws.count; i++) {
          const a = Math.random() * Math.PI * 2;
          const dist = 70 + Math.random() * 140;
          if (state.zones.length >= MAX_ZONES) state.zones.shift();
          state.zones.push({
            id: state.nextEid++,
            x: p.x + Math.cos(a) * dist,
            y: p.y + Math.sin(a) * dist,
            radius: (w.evolved ? 52 : 56) * ws.area,
            damage: ws.damage,
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            life: ws.duration,
            maxLife: ws.duration,
            tick: 0
          });
        }
        break;
      }

      case 'bounce': {
        // Italy: Screen-bouncing Pizza Cutter (Runetracer style!)
        for (let i = 0; i < ws.count; i++) {
          const a = baseAngle + (i - (ws.count - 1) / 2) * 0.55 + (Math.random() - 0.5) * 0.25;
          pushProjectile({
            id: state.nextEid++,
            kind: 'pizza',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x, y: p.y,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            radius: (w.evolved ? 16.5 : 17) * ws.area,
            damage: ws.damage,
            pierce: 99,
            life: ws.duration,
            spin: 0,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'chain': {
        // Sweden: Mjolnir Chain Lightning bouncing across nearby enemies!
        const maxChains = (def.base.chains || 3) + w.level + (w.evolved ? 3 : 0);
        const chainRange = (w.evolved ? 225 : 195) * ws.area;
        const casts = Math.min(3, ws.count);
        let anyHit = false;
        for (let c = 0; c < casts; c++) {
          let cur = findNearestEnemy(p.x + (c * 45 - 20), p.y, 520);
          if (!cur) break;
          anyHit = true;
          const visited = new Set();
          const pts = [[Math.round(p.x), Math.round(p.y)]];
          for (let hop = 0; hop < maxChains && cur; hop++) {
            visited.add(cur.id);
            pts.push([Math.round(cur.x), Math.round(cur.y)]);
            damageEnemy(cur, ws.damage, p, w, p.x, p.y, 75);
            if (w.evolved && state.novas.length < 18) {
              state.novas.push({ x: cur.x, y: cur.y, radius: 9, maxRadius: 40, evolved: true, life: 0.17, maxLife: 0.17, isBlast: false });
            }
            // Jump to closest unvisited enemy within chainRange
            let next = null;
            let bestD2 = chainRange * chainRange;
            const cx0 = cur.x;
            const cy0 = cur.y;
            forEachEnemyNear(cx0, cy0, chainRange, (cand) => {
              if (visited.has(cand.id)) return;
              const dx = cand.x - cx0;
              const dy = cand.y - cy0;
              const d2 = dx * dx + dy * dy;
              if (d2 < bestD2) { bestD2 = d2; next = cand; }
            });
            cur = next;
          }
          if (state.chains.length < 16) {
            state.chains.push({ pts, evolved: w.evolved, life: 0.24, maxLife: 0.24 });
          }
        }
        if (anyHit) Audio.playSfx('laser');
        break;
      }

      case 'wave': {
        // Singapore: Merlion high-pressure piercing hydro wave!
        Audio.playSfx('slash');
        const dirA = target ? baseAngle : Math.atan2(p.lookY, p.lookX);
        const waveCount = Math.min(4, ws.count);
        for (let i = 0; i < waveCount; i++) {
          const spread = (i - (waveCount - 1) / 2) * 0.28;
          const a = dirA + spread;
          pushProjectile({
            id: state.nextEid++,
            kind: 'merlion',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 18,
            y: p.y + Math.sin(a) * 18,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            radius: (w.evolved ? 25 : 20) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            life: w.evolved ? 1.38 : 1.15,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'aura': {
        // Switzerland: Continuous pulsing Red Cross Garlic Aura (+ lifesteal on kill when evolved!)
        const auraR = (w.evolved ? 116 : 92) * ws.area;
        forEachEnemyNear(p.x, p.y, auraR, (e) => {
          const dx = e.x - p.x;
          const dy = e.y - p.y;
          const sumR = auraR + e.radius;
          if (dx * dx + dy * dy < sumR * sumR) {
            const wasAlive = e.hp > 0;
            damageEnemy(e, ws.damage, p, w, p.x, p.y, ws.knockback);
            if (w.evolved && wasAlive && e.hp <= 0 && !p.downed) {
              p.hp = Math.min(p.maxHp, p.hp + 1.3);
            }
          }
        });
        break;
      }

      case 'cross_spin': {
        // Spain: Curving Matador Flamenco Sabers sweeping in graceful opposing arcs!
        Audio.playSfx('slash');
        const total = w.evolved ? Math.min(8, Math.max(6, ws.count + 2)) : Math.min(6, ws.count);
        for (let i = 0; i < total; i++) {
          const a = baseAngle + (i * Math.PI * 2) / total + (w.evolved ? state.time * 0.6 : 0);
          const sign = i % 2 === 0 ? 1 : -1;
          pushProjectile({
            id: state.nextEid++,
            kind: 'matador',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 14,
            y: p.y + Math.sin(a) * 14,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            speed: ws.speed,
            curveRate: sign * (w.evolved ? 2.25 : 1.75),
            radius: (w.evolved ? 16 : 14.5) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            life: w.evolved ? 1.85 : ws.duration,
            spin: a,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'broadside': {
        // Portugal: Age of Discovery Caravel dual-broadside cannonball salvos!
        Audio.playSfx('explosion');
        const dirA = Math.atan2(p.lookY, p.lookX);
        const sideAngles = w.evolved
          ? [dirA + Math.PI / 2, dirA - Math.PI / 2, dirA + Math.PI / 4, dirA - Math.PI / 4]
          : [dirA + Math.PI / 2, dirA - Math.PI / 2];
        const perSide = w.evolved
          ? Math.min(3, Math.max(2, Math.ceil(ws.count * 0.65)))
          : Math.min(4, Math.max(1, ws.count));
        for (const sideA of sideAngles) {
          for (let i = 0; i < perSide; i++) {
            const spread = (i - (perSide - 1) / 2) * 0.19;
            const a = sideA + spread;
            pushProjectile({
              id: state.nextEid++,
              kind: 'caravel',
              evolved: w.evolved,
              owner: p.pid,
              weapon: w,
              x: p.x + Math.cos(a) * 16,
              y: p.y + Math.sin(a) * 16,
              vx: Math.cos(a) * ws.speed,
              vy: Math.sin(a) * ws.speed,
              radius: (w.evolved ? 15.5 : 13.5) * ws.area,
              blastRadius: (w.evolved ? 56 : 42) * ws.area,
              damage: ws.damage,
              pierce: ws.pierce,
              knockback: ws.knockback,
              life: w.evolved ? 1.45 : 1.25,
              spin: 0,
              hitSet: new Map()
            });
          }
        }
        break;
      }

      case 'fissure': {
        // Mozambique: Earth Fissure / Agricultural Hoe ground slam!
        Audio.playSfx('earth');
        const count = w.evolved ? Math.min(4, Math.max(2, ws.count)) : Math.min(3, ws.count);
        const dirA = target ? baseAngle : Math.atan2(p.lookY, p.lookX);

        for (let i = 0; i < count; i++) {
          let a;
          if (w.evolved && count >= 4) {
            a = dirA + (i * Math.PI) / 2; // 4-way cross crevasse!
          } else if (w.evolved && count === 2) {
            a = dirA + (i === 0 ? -0.32 : 0.32);
          } else {
            a = dirA + (i - (count - 1) / 2) * 0.28;
          }

          pushProjectile({
            id: state.nextEid++,
            kind: 'hoe_fissure',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x,
            y: p.y,
            startX: p.x,
            startY: p.y,
            angle: a,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            speed: ws.speed,
            length: 0,
            maxLength: (w.evolved ? 240 : 190) * ws.area,
            radius: (w.evolved ? 22 : 17) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            life: (w.evolved ? 0.90 : 0.70) * (p.computedStats?.durationMult || 1),
            maxLife: (w.evolved ? 0.90 : 0.70) * (p.computedStats?.durationMult || 1),
            nodes: [{ x: p.x, y: p.y }],
            hitSet: new Map()
          });
        }
        break;
      }

      case 'knife_throw': {
        // Finland: Puukko Hunting Knife rapid throw!
        Audio.playSfx('slash');
        const count = ws.count;
        const dirA = target ? baseAngle : Math.atan2(p.lookY, p.lookX);
        for (let i = 0; i < count; i++) {
          const a = count === 1 ? dirA : dirA + (i - (count - 1) / 2) * 0.16;
          pushProjectile({
            id: state.nextEid++,
            kind: 'puukko',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 14,
            y: p.y + Math.sin(a) * 14,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            angle: a,
            radius: (w.evolved ? 15 : 12) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            life: 1.25,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'maracas_pulse': {
        // Mexico: Maracas fiesta soundwaves & chili sparks!
        Audio.playSfx('click');
        const count = ws.count;
        const baseRot = (state.time * 3.5) % (Math.PI * 2);
        for (let i = 0; i < count; i++) {
          const a = baseRot + (i * Math.PI * 2) / count;
          pushProjectile({
            id: state.nextEid++,
            kind: 'maracas_pulse',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 16,
            y: p.y + Math.sin(a) * 16,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            baseAngle: a,
            radius: (w.evolved ? 14 : 9.5) * ws.area,
            blastRadius: (w.evolved ? 52 : 28) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            life: 1.15,
            age: 0,
            hitSet: new Map()
          });
        }
        break;
      }

      case 'ricochet_puck': {
        // Canada: Fast bouncing vulcanized rubber hockey puck!
        Audio.playSfx('hit');
        const count = ws.count;
        const dirA = target ? baseAngle : Math.atan2(p.lookY, p.lookX);
        for (let i = 0; i < count; i++) {
          const a = count === 1 ? dirA : dirA + (i - (count - 1) / 2) * 0.22;
          pushProjectile({
            id: state.nextEid++,
            kind: 'hockey_puck',
            evolved: w.evolved,
            owner: p.pid,
            weapon: w,
            x: p.x + Math.cos(a) * 18,
            y: p.y + Math.sin(a) * 18,
            vx: Math.cos(a) * ws.speed,
            vy: Math.sin(a) * ws.speed,
            radius: (w.evolved ? 13.5 : 8.5) * ws.area,
            damage: ws.damage,
            pierce: ws.pierce,
            knockback: ws.knockback,
            bounces: w.evolved ? 8 : 5,
            life: w.evolved ? 3.6 : 3.0,
            spin: 0,
            hitSet: new Map()
          });
        }
        break;
      }
    }
  }

  function syncActiveBgm() {
    if (!state) return;
    if (state.customBgm && state.customBgm !== 'auto') {
      if (Audio.getCurrentTrack() !== state.customBgm) {
        Audio.setBgmMode(state.customBgm);
        if (state.mode === 'coop_host') broadcastFx({ bgm: state.customBgm });
      }
      return;
    }
    let targetTrack = state.stage.id;
    if (state.enemies.some(e => e.isFinalBoss)) {
      targetTrack = (state.stage.id === 'inferno' || state.stage.id === 'moon') ? 'boss_dominus' : 'finalboss';
    } else if (state.enemies.some(e => e.isMidBoss)) {
      targetTrack = 'midboss';
    } else if (state.time >= 210) {
      // Climax battle frenzy during 3:30+ swarm surge!
      if (state.stage.id === 'moon' || state.stage.id === 'space') targetTrack = 'battle_megalovania';
      else if (state.stage.id === 'inferno') targetTrack = 'battle_symphonic';
      else if (state.stage.id === 'desert') targetTrack = 'battle_glamour';
      else targetTrack = 'battle_spear_hero';
    }
    if (Audio.getCurrentTrack() !== targetTrack) {
      Audio.setBgmMode(targetTrack);
      if (state.mode === 'coop_host') broadcastFx({ bgm: targetTrack });
    }
  }

  // === SPAWNING & WAVES ===
  function updateSpawning(dt) {
    const t = state.time;
    const dCfg = state.difficulty;
    const activePlayers = state.players.filter(p => !p.disconnected).length || 1;
    const diff = state.stage.difficulty * (1 + (activePlayers - 1) * 0.55) * dCfg.enemyHpMult;
    const bossDiff = state.stage.difficulty * (1 + (activePlayers - 1) * 0.95) * dCfg.bossHpMult;
    // Balanced mob HP ramp so late-game massive hordes can be mowed down satisfyingly!
    const midRamp = t > 60 ? Math.pow((t - 60) / 95, 1.45) * 1.55 : 0;
    const timeMult = 1 + t / 85 + midRamp;

    // Stage-specific Mid-bosses at 90s, 180s, 270s!
    const stageMidIds = state.stage.midBosses || ['boss_viking', 'boss_prussia', 'boss_ufo'];
    const midSchedule = [
      { at: 90, id: stageMidIds[0] },
      { at: 180, id: stageMidIds[1] },
      { at: 270, id: stageMidIds[2] }
    ];
    if (state.midBossIndex < midSchedule.length && t >= midSchedule[state.midBossIndex].at) {
      const b = midSchedule[state.midBossIndex];
      state.midBossIndex++;
      spawnEnemy(b.id, bossDiff * (1 + t / 175));
      const def = Data.ENEMIES[b.id];
      syncActiveBgm();
      triggerBossAlert(`⚠️ 中ボス出現: ${def.name}！（♪ Will_you_still_cry_）`);
    }

    // Stage-specific Final Boss at stage.duration (360s = 6 min)!
    const stageFinalId = state.stage.finalBoss || 'reichtangle';
    if (!state.finalBossSpawned && t >= state.stage.duration) {
      state.finalBossSpawned = true;
      spawnEnemy(stageFinalId, bossDiff * 1.32);
      const fDef = Data.ENEMIES[stageFinalId];
      const cryPart = fDef?.alertCry ? ` "${fDef.alertCry}"` : '';
      syncActiveBgm();
      triggerBossAlert(`🚨 最終ボス襲来: ${fDef?.name || stageFinalId}${cryPart}（♪ Dominus_Deus）`);
    }

    // Endless extra stage final bosses every 90s after 6 min
    if (state.endless && Math.floor(t) > state.stage.duration + 30 && Math.floor(t) % 90 === 0 && Math.floor(t - dt) % 90 !== 0) {
      spawnEnemy(stageFinalId, bossDiff * (1.45 + (t - state.stage.duration) / 125));
      const fDef = Data.ENEMIES[stageFinalId];
      syncActiveBgm();
      triggerBossAlert(`🚨 強化${fDef?.name || '最終ボス'}出現！`);
    }

    // Regular wave spawns (3:00〜6:00 Vampire Survivors late-game horde surge!)
    const stageSpawnMult = state.stage.spawnMult || 1.0;
    let baseRate;
    if (t < 180) {
      // 0 ~ 3 min: steady build-up from 2.2 to 9.0 spawns/sec
      baseRate = 2.2 + (t / 180) * 6.8;
    } else {
      // 3 ~ 6 min: massive horde surge from 9.0 up to 56 spawns/sec!
      const surge = Math.min(1, (t - 180) / 180);
      baseRate = 9.0 + Math.pow(surge, 1.2) * 47.0;
    }
    const coopMult = 1 + (activePlayers - 1) * 0.35;
    const spawnRate = baseRate * coopMult * dCfg.spawnMult * stageSpawnMult;
    const curCap = getEnemyCap(t);

    state.spawnAccum += dt * spawnRate;
    while (state.spawnAccum >= 1 && state.enemies.length < curCap) {
      state.spawnAccum -= 1;
      const pool = getWavePool(t, state.stage.id);
      let id = pool[Math.floor(Math.random() * pool.length)];

      // After 3 min (180s), cap regular shooters on screen to at most 4
      if (t >= 180 && Data.ENEMIES[id]?.shooter) {
        const currentShooters = state.enemies.filter(e => e.shooter && !e.isBoss).length;
        if (currentShooters >= 4) {
          const nonShooters = pool.filter(candId => !Data.ENEMIES[candId]?.shooter);
          if (nonShooters.length > 0) {
            id = nonShooters[Math.floor(Math.random() * nonShooters.length)];
          }
        }
      }

      spawnEnemy(id, diff * timeMult);
    }

    // Periodic horde wave rushes every 20s between 3 min and 6 min!
    if (t >= 180 && t < state.stage.duration) {
      if (Math.floor(t) % 20 === 0 && Math.floor(t - dt) % 20 !== 0) {
        const surgeCount = Math.min(48, Math.max(24, Math.round(24 + ((t - 180) / 180) * 24)));
        const pool = getWavePool(t, state.stage.id).filter(mId => !Data.ENEMIES[mId]?.shooter);
        const leadP = state.players.find(p => !p.downed) || state.players[0];
        if (leadP) {
          for (let s = 0; s < surgeCount; s++) {
            if (state.enemies.length >= curCap) break;
            const a = (s * Math.PI * 2) / surgeCount + Math.random() * 0.2;
            const spawnDist = 420 + Math.random() * 80;
            const mobId = pool[Math.floor(Math.random() * pool.length)];
            spawnEnemy(mobId, diff * timeMult * 0.65, {
              x: leadP.x + Math.cos(a) * spawnDist,
              y: leadP.y + Math.sin(a) * spawnDist
            });
          }
          addFloatingText(leadP.x, leadP.y - 40, '⚠️ 敵軍団の猛攻ラッシュ!!', '#ef4444', true);
        }
      }
    }
  }

  function getWavePool(t, stageId) {
    if (stageId === 'moon') {
      // Stage 6: 月面基地 — ローバー・月面ウサギ重装兵・コスモノートソ連兵・流星クレーター・月面モノリス
      if (t < 45) return ['moon_rover', 'moon_rover', 'lunar_rabbit', 'meteor_ball', 'meteor_ball', 'mali_ball'];
      if (t < 130) return ['moon_rover', 'lunar_rabbit', 'meteor_ball', 'astro_soviet', 'monolith_slab', 'mali_ball'];
      if (t < 180) return ['moon_rover', 'lunar_rabbit', 'lunar_rabbit', 'meteor_ball', 'astro_soviet', 'monolith_slab', 'monolith_slab'];
      // 3分以降: 遠距離兵を抑え、猛突進のウサギ兵＆ローバー＆隕石ボールが押し寄せる！
      return ['moon_rover', 'moon_rover', 'lunar_rabbit', 'lunar_rabbit', 'meteor_ball', 'meteor_ball', 'monolith_slab', 'astro_soviet', 'mali_ball'];
    }
    if (stageId === 'inferno') {
      // Stage 5: 深淵のマグマ魔境 — ネパール魔獣・オハイオ怪物・チリワーム・バチカン審判魔導・ダークキューブ
      if (t < 45) return ['nepal_demon', 'nepal_demon', 'ohio_monster', 'chile_snake', 'chile_snake', 'mali_ball'];
      if (t < 130) return ['nepal_demon', 'ohio_monster', 'chile_snake', 'vatican_mage', 'dark_cube', 'mali_ball'];
      if (t < 180) return ['nepal_demon', 'ohio_monster', 'ohio_monster', 'chile_snake', 'vatican_mage', 'dark_cube', 'dark_cube'];
      // 3分以降: 魔導弾を抑え、凶暴なネパール魔獣＆オハイオ＆チリワームの大群突撃！
      return ['nepal_demon', 'nepal_demon', 'ohio_monster', 'ohio_monster', 'chile_snake', 'chile_snake', 'dark_cube', 'vatican_mage', 'mali_ball'];
    }
    if (stageId === 'desert') {
      // Stage 4: 黄金の古代砂漠 — サウジ・トルコ・古代ミイラ・モロッコ・マリ・砂漠石壁・疾風
      if (t < 50) return ['saudi_ball', 'saudi_ball', 'turkey_ball', 'morocco_ball', 'mali_ball'];
      if (t < 130) return ['saudi_ball', 'turkey_ball', 'morocco_ball', 'egypt_mummy', 'mali_ball', 'speed_ball'];
      if (t < 180) return ['saudi_ball', 'turkey_ball', 'morocco_ball', 'egypt_mummy', 'kazakh_brick', 'mali_ball', 'speed_ball'];
      // 3分以降: ミイラの呪弾を抑え、サウジ・トルコ・モロッコ・疾風ボールが怒涛の進軍！
      return ['saudi_ball', 'saudi_ball', 'turkey_ball', 'turkey_ball', 'morocco_ball', 'speed_ball', 'kazakh_brick', 'egypt_mummy', 'mali_ball'];
    }
    if (stageId === 'space') {
      // Stage 3: 宇宙軌道 — 韓国・エイリアン・イスラエルキューブ・サイバードローン・カザフブリック・宇宙砲台
      if (t < 50) return ['korea_ball', 'korea_ball', 'alien_ball', 'space_drone', 'space_drone', 'mali_ball'];
      if (t < 140) return ['korea_ball', 'alien_ball', 'space_drone', 'turret_ball', 'israel_cube', 'mali_ball'];
      if (t < 180) return ['korea_ball', 'alien_ball', 'space_drone', 'israel_cube', 'kazakh_brick', 'turret_ball', 'mali_ball'];
      // 3分以降: 砲撃を抑え、大量のサイバードローンとエイリアン大群が殺到！
      return ['alien_ball', 'alien_ball', 'space_drone', 'space_drone', 'space_drone', 'israel_cube', 'kazakh_brick', 'korea_ball', 'mali_ball'];
    }
    if (stageId === 'sky') {
      // Stage 2: 成層圏スカイウェイ — ブラジル・アルゼンチン・コロンビア・カメルーン・対空砲台・超ターボ
      if (t < 50) return ['brazil_ball', 'brazil_ball', 'argentina_ball', 'cameroon_ball', 'speed_ball', 'mali_ball'];
      if (t < 130) return ['brazil_ball', 'argentina_ball', 'colombia_ball', 'cameroon_ball', 'speed_ball', 'turret_ball', 'mali_ball'];
      if (t < 180) return ['brazil_ball', 'argentina_ball', 'colombia_ball', 'speed_ball', 'turret_ball', 'cameroon_ball', 'mali_ball'];
      // 3分以降: 対空砲を抑え、ブラジル・アルゼンチン・コロンビア・高速ターボが空を埋め尽くす！
      return ['brazil_ball', 'brazil_ball', 'argentina_ball', 'argentina_ball', 'colombia_ball', 'speed_ball', 'cameroon_ball', 'turret_ball', 'mali_ball'];
    }
    // Stage 1: ヨーロッパ大草原 — ギリシャ・スイス傭兵・オーストリア貴族・バイキング・ローグ・海賊
    if (t < 40) return ['greece_ball', 'greece_ball', 'slime_ball', 'pirate_ball', 'mali_ball'];
    if (t < 110) return ['greece_ball', 'swiss_ball', 'austria_ball', 'viking_ball', 'pirate_ball', 'mali_ball'];
    if (t < 180) return ['greece_ball', 'swiss_ball', 'austria_ball', 'viking_ball', 'pirate_ball', 'mali_ball'];
    // 3分以降: 貴族の遠距離弾を抑え、ローグ・海賊・バイキング・ギリシャ歩兵の押し寄せる波！
    return ['greece_ball', 'greece_ball', 'swiss_ball', 'viking_ball', 'viking_ball', 'slime_ball', 'pirate_ball', 'austria_ball', 'mali_ball'];
  }

  function spawnEnemy(id, scale = 1, customPos = null) {
    const def = Data.ENEMIES[id];
    if (!def) return;
    const alivePlayers = state.players.filter(p => !p.downed);
    const anchor = alivePlayers[Math.floor(Math.random() * alivePlayers.length)] || state.players[0];
    const angle = Math.random() * Math.PI * 2;
    const dist = WORLD_SPAWN_MIN + Math.random() * (WORLD_SPAWN_MAX - WORLD_SPAWN_MIN);
    const hp = Math.max(1, Math.round(def.hp * scale));
    const dmgMult = state.difficulty?.enemyDmgMult || 1.0;

    state.enemies.push({
      id: state.nextEid++,
      type: def.id,
      name: def.name,
      x: customPos ? customPos.x : anchor.x + Math.cos(angle) * dist,
      y: customPos ? customPos.y : anchor.y + Math.sin(angle) * dist,
      vx: 0, vy: 0,
      kbX: 0, kbY: 0,
      hp,
      maxHp: hp,
      speed: def.speed * (1 + Math.min(0.45, state.time / 900)),
      damage: Math.max(1, Math.round(def.damage * (0.92 + scale * 0.14) * dmgMult)),
      radius: def.radius,
      xp: def.xp,
      isBoss: !!def.isBoss,
      isMidBoss: !!def.isMidBoss,
      isFinalBoss: !!def.isFinalBoss,
      dasher: !!def.dasher,
      summoner: !!def.summoner,
      shooter: !!def.shooter,
      phase2: false,
      shootCd: def.isBoss ? 1.4 : (1.5 + Math.random() * 2),
      chargeCd: def.isFinalBoss ? 4.2 : 4.8,
      chargeTime: 0,
      chargeDx: 0, chargeDy: 0,
      summonCd: 6.5,
      spiralAngle: 0,
      hitFlash: 0,
      orbitHitCd: 0,
      slowTimer: 0,
      lookX: 0, lookY: 0
    });
  }

  function triggerBossAlert(msg) {
    Audio.playSfx('boss');
    state.shake = Math.max(state.shake, 10);
    callbacks.onBossWarning(msg);
    if (state.mode === 'coop_host') {
      broadcastFx({ sfx: 'boss', shake: 10, bossWarn: msg });
    }
  }

  function updateEnemies(dt) {
    const alive = state.players.filter(p => !p.downed);
    if (alive.length === 0) return;

    const enemies = state.enemies;
    for (let i = enemies.length - 1; i >= 0; i--) {
      const e = enemies[i];
      const def = Data.ENEMIES[e.type] || {};
      if (e.hitFlash > 0) e.hitFlash = Math.max(0, e.hitFlash - dt * 5);
      if (e.orbitHitCd > 0) e.orbitHitCd -= dt;
      if (e.slowTimer > 0) e.slowTimer -= dt;
      if (e.speechTimer > 0) {
        e.speechTimer -= dt;
        if (e.speechTimer <= 0) e.speech = null;
      }

      // Nearest alive player
      let target = alive[0];
      let minDist = Math.hypot(target.x - e.x, target.y - e.y);
      for (let j = 1; j < alive.length; j++) {
        const d = Math.hypot(alive[j].x - e.x, alive[j].y - e.y);
        if (d < minDist) { minDist = d; target = alive[j]; }
      }

      // Despawn very distant regular mobs to keep action dense
      if (!e.isBoss && minDist > 1250) {
        enemies.splice(i, 1);
        continue;
      }

      const nx = minDist > 1 ? (target.x - e.x) / minDist : 0;
      const ny = minDist > 1 ? (target.y - e.y) / minDist : 0;
      e.lookX = nx;
      e.lookY = ny;

      const slowFactor = e.slowTimer > 0 ? (e.isBoss ? 0.78 : 0.45) : 1.0;

      // Final Boss Phase 2 Rage Transition at 50% HP!
      if (e.isFinalBoss && !e.phase2 && e.hp <= e.maxHp * 0.5) {
        e.phase2 = true;
        e.speed *= 1.24;
        state.shake = Math.max(state.shake, 14);
        Audio.playSfx('boss');
        const rageText = def.rageCry || '🔥 RAGE MODE!!';
        e.speech = rageText;
        e.speechTimer = 2.6;
        addFloatingText(e.x, e.y - 72, rageText, '#ef4444', true);
        if (state.mode === 'coop_host') {
          broadcastFx({ sfx: 'boss', shake: 14, text: rageText, x: e.x, y: e.y - 72, color: '#ef4444', big: true });
        }
      }

      // Boss Dash-Charge AI (Final Bosses + Mid-boss dashers!)
      if (e.dasher) {
        if (e.chargeTime > 0) {
          e.chargeTime -= dt;
          const mult = e.isFinalBoss ? (e.phase2 ? 3.5 : 3.1) : 2.65;
          e.vx = e.chargeDx * e.speed * mult;
          e.vy = e.chargeDy * e.speed * mult;
        } else {
          e.chargeCd -= dt;
          e.vx = nx * e.speed * slowFactor;
          e.vy = ny * e.speed * slowFactor;
          if (e.chargeCd <= 0 && minDist < 520) {
            e.chargeCd = e.isFinalBoss ? (e.phase2 ? 3.2 : 4.5) : 5.0;
            e.chargeTime = e.isFinalBoss ? 0.72 : 0.55;
            e.chargeDx = nx;
            e.chargeDy = ny;
            const cry = e.isFinalBoss
              ? (e.phase2 ? (def.rageCry || 'RAGE!!') : (def.dashCry || '突撃!!'))
              : (def.dashCry || '⚔️ 猛突撃！');
            e.speech = cry;
            e.speechTimer = 2.4;
            addFloatingText(e.x, e.y - e.radius - 16, cry, '#ef4444', true);
            if (state.mode === 'coop_host') broadcastFx({ text: cry, x: e.x, y: e.y - e.radius - 16, color: '#ef4444', big: true });
          }
        }
      } else if (e.shooter && !e.isBoss && minDist < 240) {
        e.vx = -nx * e.speed * 0.35;
        e.vy = -ny * e.speed * 0.35;
      } else {
        e.vx = nx * e.speed * slowFactor;
        e.vy = ny * e.speed * slowFactor;
      }

      // Boss Summoner AI (Stage Mid-Boss Summoners & Final Boss Phase 2!)
      if (e.summoner && (!e.isFinalBoss || e.phase2) && state.enemies.length < getEnemyCap(state.time) - 6) {
        e.summonCd -= dt;
        if (e.summonCd <= 0) {
          e.summonCd = e.isFinalBoss ? 7.5 : 8.5;
          const count = e.isFinalBoss ? 4 : 3;
          const mobId = def.summonId || 'cameroon_ball';
          for (let s = 0; s < count; s++) {
            const a = (s * Math.PI * 2) / count + state.time;
            spawnEnemy(mobId, state.stage.difficulty * (1 + state.time / 180), {
              x: e.x + Math.cos(a) * (e.radius + 36),
              y: e.y + Math.sin(a) * (e.radius + 36)
            });
          }
        }
      }

      // Shooting logic (data-driven patterns for all 12 stage bosses!)
      if (e.shooter && minDist < 600) {
        e.shootCd -= dt;
        if (e.shootCd <= 0) {
          const baseA = Math.atan2(target.y - e.y, target.x - e.x);
          const bCol = (e.phase2 && def.bulletColorP2) ? def.bulletColorP2 : (def.bulletColor || '#ef4444');
          if (e.isFinalBoss) {
            e.shootCd = e.phase2 ? 1.55 : 2.15;
            e.spiralAngle += 0.42;
            const bullets = e.phase2 ? 14 : 10;
            const spd = e.phase2 ? 275 : 245;
            for (let k = 0; k < bullets; k++) {
              const a = baseA + e.spiralAngle + (k * Math.PI * 2) / bullets;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * spd, vy: Math.sin(a) * spd, r: 9.5, damage: Math.round(e.damage * 0.72), life: 3.6, color: bCol });
            }
          } else if (e.isBoss && def.bulletPattern === 'ring14') {
            e.shootCd = 1.85;
            e.spiralAngle += 0.38;
            for (let k = 0; k < 14; k++) {
              const a = e.spiralAngle + (k * Math.PI * 2) / 14;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * 240, vy: Math.sin(a) * 240, r: 8.5, damage: Math.round(e.damage * 0.66), life: 3.5, color: bCol });
            }
          } else if (e.isBoss && def.bulletPattern === 'ring12') {
            e.shootCd = 2.0;
            e.spiralAngle += 0.35;
            for (let k = 0; k < 12; k++) {
              const a = e.spiralAngle + (k * Math.PI * 2) / 12;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * 230, vy: Math.sin(a) * 230, r: 8.5, damage: Math.round(e.damage * 0.65), life: 3.5, color: bCol });
            }
          } else if (e.isBoss && def.bulletPattern === 'ring10') {
            e.shootCd = 2.05;
            e.spiralAngle += 0.3;
            for (let k = 0; k < 10; k++) {
              const a = e.spiralAngle + (k * Math.PI * 2) / 10;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * 235, vy: Math.sin(a) * 235, r: 8.5, damage: Math.round(e.damage * 0.66), life: 3.4, color: bCol });
            }
          } else if (e.isBoss && def.bulletPattern === 'fan7') {
            e.shootCd = 1.95;
            for (let k = -3; k <= 3; k++) {
              const a = baseA + k * 0.22;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * 245, vy: Math.sin(a) * 245, r: 8.5, damage: Math.round(e.damage * 0.68), life: 3.2, color: bCol });
            }
          } else if (e.isBoss) {
            e.shootCd = 2.3;
            for (let k = -2; k <= 2; k++) {
              const a = baseA + k * 0.3;
              state.enemyBullets.push({ x: e.x, y: e.y, vx: Math.cos(a) * 220, vy: Math.sin(a) * 220, r: 8, damage: Math.round(e.damage * 0.65), life: 3.0, color: bCol });
            }
          } else {
            // Regular mob shooting: lower frequency after 3 minutes (4.6s vs 2.9s) & cap active bullets
            e.shootCd = state.time >= 180 ? 4.6 : 2.9;
            const regBulletCount = state.enemyBullets.filter(b => !b.isBoss).length;
            if (regBulletCount < (state.time >= 180 ? 8 : 14)) {
              state.enemyBullets.push({
                x: e.x, y: e.y,
                vx: Math.cos(baseA) * (state.time >= 180 ? 175 : 195),
                vy: Math.sin(baseA) * (state.time >= 180 ? 175 : 195),
                r: 6.5,
                damage: e.damage,
                life: 2.6,
                color: '#facc15'
              });
            }
          }
        }
      }

      // Apply knockback decay
      e.x += (e.vx + e.kbX) * dt;
      e.y += (e.vy + e.kbY) * dt;
      e.kbX *= Math.pow(0.05, dt);
      e.kbY *= Math.pow(0.05, dt);

      // Soft separation against neighbors (lightweight O(N) sample)
      if (i > 0) {
        const other = enemies[(i * 7 + 3) % enemies.length];
        if (other && other !== e) {
          const dx = e.x - other.x;
          const dy = e.y - other.y;
          const minSep = e.radius + other.radius;
          const d2 = dx * dx + dy * dy;
          if (d2 > 0.1 && d2 < minSep * minSep) {
            const d = Math.sqrt(d2);
            const push = (minSep - d) * 0.35;
            e.x += (dx / d) * push;
            e.y += (dy / d) * push;
          }
        }
      }

      // Collision with players
      for (const p of alive) {
        const d = Math.hypot(p.x - e.x, p.y - e.y);
        if (d < p.radius + e.radius - 3) {
          damagePlayer(p, e.damage);
        }
      }
    }

    updateEnemySpeech(dt);
  }

  // === POLANDBALL ENEMY SPEECH SYSTEM (Max 3〜4 visible on screen) ===
  const MAX_ONSCREEN_SPEECHES = 3;

  function countOnScreenSpeeches(cx, cy, cullX, cullY) {
    if (!state || !state.enemies) return 0;
    let count = 0;
    for (const e of state.enemies) {
      if (e.speech && Math.abs(e.x - cx) <= cullX && Math.abs(e.y - cy) <= cullY) {
        count++;
      }
    }
    return count;
  }

  function triggerEnemySpeech(e, category = 'idle', force = false) {
    if (!e || (!force && e.speech)) return false;
    const quotesObj = Data.ENEMY_QUOTES && Data.ENEMY_QUOTES[e.type];
    if (!quotesObj) return false;
    const pool = (category === 'hit' ? quotesObj.hit : quotesObj.idle) || quotesObj.idle;
    if (!pool || pool.length === 0) return false;
    const text = pool[Math.floor(Math.random() * pool.length)];
    e.speech = text;
    e.speechTimer = e.isBoss ? 2.5 : 2.1;
    return true;
  }

  function updateEnemySpeech(dt) {
    if (!state || !state.enemies || state.enemies.length === 0) return;
    const cx = state.camera.x;
    const cy = state.camera.y;
    const cullX = (canvas.width || 800) / 2 + 25;
    const cullY = (canvas.height || 600) / 2 + 25;

    const activeCount = countOnScreenSpeeches(cx, cy, cullX, cullY);

    if (state.enemySpeechTimer === undefined) state.enemySpeechTimer = 1.6;
    state.enemySpeechTimer -= dt;

    if (state.enemySpeechTimer <= 0) {
      state.enemySpeechTimer = 1.6 + Math.random() * 1.4; // random mutter every ~1.6 - 3.0s
      if (activeCount < MAX_ONSCREEN_SPEECHES) {
        const candidates = state.enemies.filter(e => {
          return !e.speech &&
                 Math.abs(e.x - cx) <= cullX - 35 &&
                 Math.abs(e.y - cy) <= cullY - 35;
        });
        if (candidates.length > 0) {
          const bossCandidate = candidates.find(c => c.isBoss);
          const pick = (bossCandidate && Math.random() < 0.35)
            ? bossCandidate
            : candidates[Math.floor(Math.random() * candidates.length)];
          triggerEnemySpeech(pick, 'idle');
        }
      }
    }
  }

  function damagePlayer(p, rawDamage, isRanged = false) {
    if (p.invuln > 0 || p.downed) return;

    // ヴァンパイアアーマーの無敵バリア発動中
    if (p.vampireBarrierTimer > 0) {
      Audio.playSfx('click');
      addFloatingText(p.x, p.y - 28, '🛡️ バリア無効！', '#d946ef', true);
      return;
    }

    // ヴァンパイアシールド: 遠距離攻撃を受けた時 25%の確率でダメージ分回復！
    if (isRanged && p.vampireShield && Math.random() < 0.25) {
      const stats = getComputedStats(p);
      const healAmount = Math.max(1, Math.round(rawDamage));
      p.hp = Math.min(stats.maxHp, p.hp + healAmount);
      p.invuln = 0.35;
      Audio.playSfx('levelup');
      spawnBurst(p.x, p.y, '#c026d3', 10);
      addFloatingText(p.x, p.y - 28, `🦇 弾幕吸収! +${healAmount} HP`, '#c026d3', true);
      return;
    }

    // ヴァンパイアアーマー: 被弾時 20%の確率で 5秒間無敵バリア発動（CT 10秒）
    if (p.vampireArmor && (p.vampireBarrierCooldown || 0) <= 0 && Math.random() < 0.20) {
      p.vampireBarrierTimer = 5.0;
      p.vampireBarrierCooldown = 15.0; // 5秒バリア + 10秒クールタイム
      p.invuln = 0.55;
      Audio.playSfx('levelup');
      spawnBurst(p.x, p.y, '#d946ef', 16);
      state.shake = Math.max(state.shake, 6);
      addFloatingText(p.x, p.y - 34, '🦇 コウモリ無敵バリア!! (5秒)', '#d946ef', true);
      return; // 初回被弾もバリアが完全に防ぐ
    }

    const stats = getComputedStats(p);
    const dmg = Math.max(1, Math.round(rawDamage - stats.armor));
    p.hp -= dmg;
    p.invuln = 0.55;
    p.hitFlash = 1.0;
    state.shake = Math.max(state.shake, 6);
    Audio.playSfx('hurt');
    addFloatingText(p.x, p.y - 24, `-${dmg}`, '#fb7185', false);
    if (state.mode === 'coop_host') broadcastFx({ sfx: 'hurt', shake: 5 });

    if (p.hp > 0 && p.hp < p.maxHp * 0.28) {
      triggerPlayerAutoSpeech(p, 'lowhp');
    }

    if (p.hp <= 0) {
      if (p.revivesLeft > 0) {
        p.revivesLeft--;
        p.hp = Math.round(p.maxHp * 0.65);
        p.invuln = 2.6;
        Audio.playSfx('revive');
        spawnBurst(p.x, p.y, '#fde047', 24);
        addFloatingText(p.x, p.y - 34, '✨ 不屈の復活!!', '#fde047', true);
        // Push away nearby enemies
        for (const e of state.enemies) {
          if (e.isBoss) continue;
          const d = Math.hypot(e.x - p.x, e.y - p.y);
          if (d < 220 && d > 1) {
            e.kbX += ((e.x - p.x) / d) * 420;
            e.kbY += ((e.y - p.y) / d) * 420;
          }
        }
      } else {
        p.hp = 0;
        p.downed = true;
        p.reviveProgress = 0;
        if (state.players.length >= 2) {
          p.emote = '🆘 蘇生して！';
          p.emoteTimer = 999;
        }
      }
    }
  }

  function damageEnemy(e, dmg, player, weapon, srcX, srcY, kbForce = 80) {
    if (e.hp <= 0) return;
    const critChance = player ? getComputedStats(player).critChance : 0.14;
    const isCrit = Math.random() < critChance;
    const finalDmg = Math.round(dmg * (isCrit ? 1.55 : 1));
    e.hp -= finalDmg;
    e.hitFlash = 0.9;
    if (weapon) weapon.damageDealt += finalDmg;

    // Bosses have 96% knockback resistance so they feel heavy and threatening
    const resist = e.isBoss ? 0.04 : (e.type === 'kazakh_brick' ? 0.25 : 1.0);
    const dx = e.x - srcX;
    const dy = e.y - srcY;
    const d = Math.hypot(dx, dy) || 1;
    e.kbX += (dx / d) * kbForce * resist;
    e.kbY += (dy / d) * kbForce * resist;

    if (state.texts.length < MAX_TEXTS) {
      addFloatingText(e.x + (Math.random() - 0.5) * 14, e.y - e.radius, `${finalDmg}`, isCrit ? '#fde047' : '#ffffff', isCrit);
    }

    // ヴァンパイアソード: 攻撃命中時 10%の確率で 3 HP回復（吸血）
    if (player && player.vampireSword && player.hp < player.maxHp && (player.vampireDrainCd || 0) <= 0) {
      if (Math.random() < 0.10) {
        player.hp = Math.min(player.maxHp, player.hp + 3);
        player.vampireDrainCd = 0.04;
        if (state.texts.length < MAX_TEXTS) {
          addFloatingText(player.x + (Math.random() - 0.5) * 16, player.y - 24, '🩸 +3', '#ec4899', false);
        }
      }
    }

    if (e.hp <= 0) {
      killEnemy(e);
    } else {
      if (Math.random() < 0.25) {
        Audio.playSfx('hit');
      }
      // Polandball enemy speech reaction on hit
      if (!e.speech && state) {
        const cx = state.camera.x;
        const cy = state.camera.y;
        const cullX = (canvas.width || 800) / 2 + 25;
        const cullY = (canvas.height || 600) / 2 + 25;
        if (Math.abs(e.x - cx) <= cullX && Math.abs(e.y - cy) <= cullY) {
          if (countOnScreenSpeeches(cx, cy, cullX, cullY) < MAX_ONSCREEN_SPEECHES) {
            const hitChance = e.isBoss ? 0.22 : 0.045;
            if (Math.random() < hitChance) {
              triggerEnemySpeech(e, 'hit');
            }
          }
        }
      }
    }
  }

  function killEnemy(e) {
    const idx = state.enemies.indexOf(e);
    if (idx !== -1) state.enemies.splice(idx, 1);

    state.kills++;
    Storage.recordEnemyKill(e.type);
    Storage.updateDailyMission('kill', 1);
    const save = Storage.get();
    save.totalKills++;
    if (save.totalKills >= 100) tryUnlockAch('kills_100');
    if (save.totalKills >= 1000) tryUnlockAch('kills_1000');

    spawnBurst(e.x, e.y, e.isBoss ? '#facc15' : '#f8fafc', e.isBoss ? 32 : 7);
    Audio.playSfx(e.isBoss ? 'explosion' : 'kill');
    if (e.isBoss) {
      const me = getPlayerByPid(state.myPid);
      if (me) triggerPlayerAutoSpeech(me, 'boss_kill');
    }

    // Drop XP gem
    state.pickups.push({
      id: state.nextEid++,
      kind: 'xp',
      x: e.x, y: e.y,
      val: e.xp,
      tier: e.xp >= 15 ? 2 : (e.xp >= 7 ? 1 : 0)
    });

    // Drop random goodies & restore stage BGM when bosses are cleared!
    if (e.isMidBoss) {
      state.pickups.push({ id: state.nextEid++, kind: 'chest', x: e.x + 12, y: e.y, val: 1 });
      // Midboss drops Roast Chicken (tier 2, 70%) or Sachertorte (tier 3, 30%)!
      const bossTier = Math.random() < 0.30 ? 3 : 2;
      const bossHeal = (Data.HEAL_ITEMS && Data.HEAL_ITEMS[bossTier]) || { icon: '🍗', name: 'ローストチキン', heal: 110 };
      state.pickups.push({ id: state.nextEid++, kind: 'heal', x: e.x - 18, y: e.y + 8, tier: bossTier, val: bossHeal.heal });
      addFloatingText(e.x, e.y - 30, `🎁 宝箱＆${bossHeal.icon}${bossHeal.name}！`, '#fde047', true);
      if (state.mode === 'coop_host') broadcastFx({ sfx: 'explosion', burst: true, x: e.x, y: e.y, color: '#facc15', count: 28, text: `🎁 宝箱＆${bossHeal.icon}ドロップ！`, big: true });
      syncActiveBgm();
    } else if (e.isFinalBoss) {
      state.pickups.push({ id: state.nextEid++, kind: 'chest', x: e.x, y: e.y, val: 1 });
      if (e.type === 'boss_napoleon') tryUnlockAch('defeat_napoleon');
      else if (e.type === 'boss_ussr') tryUnlockAch('defeat_ussr');
      else if (e.type === 'reichtangle') tryUnlockAch('defeat_reichtangle');
      else if (e.type === 'boss_pyramid') tryUnlockAch('defeat_pyramid');
      else if (e.type === 'boss_omega_reich') tryUnlockAch('defeat_omega_reich');
      else if (e.type === 'boss_luna_reich') tryUnlockAch('defeat_luna_reich');
      if (state.stage.id === 'space' && state.players.some(p => p.charId === 'poland')) {
        tryUnlockAch('poland_space');
      }
      if (!state.victoryTriggered) {
        state.victoryTriggered = true;
        finishRun(true, e.name);
      } else {
        syncActiveBgm();
      }
    } else {
      const r = Math.random();
      const anyLowHp = state.players.some(p => !p.downed && !p.disconnected && p.hp < p.maxHp * 0.55);
      const healChance = (anyLowHp ? 0.048 : 0.034) + (state.difficulty?.healBonus || 0);
      if ((e.type === 'mali_ball' || e.type === 'saudi_ball') && r < 0.18) {
        state.pickups.push({ id: state.nextEid++, kind: 'coin', x: e.x + 8, y: e.y + 4, val: Math.max(2, Math.round(4 * state.stage.coinMult)) });
      } else if (r < 0.025) {
        state.pickups.push({ id: state.nextEid++, kind: 'coin', x: e.x + 8, y: e.y + 4, val: Math.max(1, Math.round(2 * state.stage.coinMult)) });
      } else if (r < 0.030) {
        state.pickups.push({ id: state.nextEid++, kind: 'magnet', x: e.x, y: e.y - 8, val: 1 });
      }
      // Independent varied heal drop roll so Mali coins never block heals!
      if (Math.random() < healChance) {
        const hr = Math.random() * 100;
        let pickedTier = 0;
        if (hr < 55) pickedTier = 0;       // 🥟 ピエロギ (55%)
        else if (hr < 77) pickedTier = 1;  // 🍕 マルゲリータピザ (22%)
        else if (hr < 87) pickedTier = 4;  // 🍾 特製ウォッカ (10%)
        else if (hr < 97) pickedTier = 2;  // 🍗 ローストチキン (10%)
        else pickedTier = 3;               // 🍰 至高のザッハトルテ (3%)
        const hItem = (Data.HEAL_ITEMS && Data.HEAL_ITEMS[pickedTier]) || { heal: 35 };
        state.pickups.push({ id: state.nextEid++, kind: 'heal', x: e.x - 8, y: e.y + 6, tier: pickedTier, val: hItem.heal });
      }
    }
  }

  function updateProjectiles(dt) {
    for (let i = state.projectiles.length - 1; i >= 0; i--) {
      const pr = state.projectiles[i];
      pr.life -= dt;
      if (pr.life <= 0) {
        state.projectiles.splice(i, 1);
        continue;
      }

      if (pr.kind === 'plunger') {
        pr.vx += pr.ax * dt;
        pr.vy += pr.ay * dt;
        pr.spin += dt * 16;
        // Evolved Galaxy Plunger pulls nearby enemies gently toward it via spatial grid!
        if (pr.evolved) {
          forEachEnemyNear(pr.x, pr.y, 112, (e) => {
            if (e.isBoss) return;
            const dx = pr.x - e.x;
            const dy = pr.y - e.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < 12544 && d2 > 100) {
              const d = Math.sqrt(d2);
              e.x += (dx / d) * 82 * dt;
              e.y += (dy / d) * 82 * dt;
            }
          });
        }
      } else if (pr.kind === 'missile') {
        // Throttle target re-acquisition so 30 missiles don't scan all enemies every frame
        pr.retargetCd = (pr.retargetCd || 0) - dt;
        if (!pr.target || pr.target.hp <= 0 || pr.retargetCd <= 0) {
          pr.target = findNearestEnemy(pr.x, pr.y, 520);
          pr.retargetCd = 0.16;
        }
        const target = pr.target;
        if (target) {
          const desired = Math.atan2(target.y - pr.y, target.x - pr.x);
          const cur = Math.atan2(pr.vy, pr.vx);
          let diff = desired - cur;
          while (diff > Math.PI) diff -= Math.PI * 2;
          while (diff < -Math.PI) diff += Math.PI * 2;
          const nextA = cur + Math.max(-5.5 * dt, Math.min(5.5 * dt, diff));
          pr.vx = Math.cos(nextA) * pr.speed;
          pr.vy = Math.sin(nextA) * pr.speed;
        }
      } else if (pr.kind === 'baguette') {
        pr.spin += dt * (pr.evolved ? 16 : 13);
        if (pr.evolved) {
          pr.spiralAngle += dt * 5.4;
          pr.spiralR += dt * 105;
          const owner = getPlayerByPid(pr.owner) || state.players[0];
          pr.x = owner.x + Math.cos(pr.spiralAngle) * pr.spiralR;
          pr.y = owner.y + Math.sin(pr.spiralAngle) * pr.spiralR;
        } else {
          pr.vy += pr.gravity * dt;
        }
      } else if (pr.kind === 'pizza') {
        pr.spin += dt * 17;
        const owner = getPlayerByPid(pr.owner) || state.players[0];
        const halfW = Math.min(580, window.innerWidth * 0.48);
        const halfH = Math.min(380, window.innerHeight * 0.46);
        if (pr.x < owner.x - halfW && pr.vx < 0) pr.vx = -pr.vx;
        else if (pr.x > owner.x + halfW && pr.vx > 0) pr.vx = -pr.vx;
        if (pr.y < owner.y - halfH && pr.vy < 0) pr.vy = -pr.vy;
        else if (pr.y > owner.y + halfH && pr.vy > 0) pr.vy = -pr.vy;
      } else if (pr.kind === 'matador') {
        const curA = Math.atan2(pr.vy, pr.vx) + (pr.curveRate || 1.75) * dt;
        const spd = pr.speed || 390;
        pr.vx = Math.cos(curA) * spd;
        pr.vy = Math.sin(curA) * spd;
        pr.spin += dt * (pr.evolved ? 14 : 11);
      } else if (pr.kind === 'caravel') {
        pr.spin += dt * 9;
      } else if (pr.kind === 'hoe_fissure') {
        if (pr.length < pr.maxLength) {
          const step = pr.speed * dt;
          pr.length = Math.min(pr.maxLength, pr.length + step);
          pr.x = pr.startX + Math.cos(pr.angle) * pr.length;
          pr.y = pr.startY + Math.sin(pr.angle) * pr.length;

          const lastNode = pr.nodes[pr.nodes.length - 1];
          const dist = Math.hypot(pr.x - lastNode.x, pr.y - lastNode.y);
          if (dist >= 26 && pr.nodes.length < 12) {
            const perpA = pr.angle + Math.PI / 2;
            const jitter = (Math.random() - 0.5) * 16 * (pr.evolved ? 1.3 : 1.0);
            pr.nodes.push({
              x: pr.x + Math.cos(perpA) * jitter,
              y: pr.y + Math.sin(perpA) * jitter
            });
            if (state.particles.length < 160) {
              state.particles.push({
                x: pr.x,
                y: pr.y,
                vx: (Math.random() - 0.5) * 50,
                vy: -Math.random() * 60 - 20,
                r: Math.random() * 2.8 + 2,
                color: pr.evolved ? '#fde047' : '#78350f',
                life: 0.32,
                maxLife: 0.32
              });
            }
          }
        }
      } else if (pr.kind === 'puukko') {
        pr.angle = Math.atan2(pr.vy, pr.vx);
        if (state.particles.length < 160 && Math.random() < 0.35) {
          state.particles.push({
            x: pr.x,
            y: pr.y,
            vx: -pr.vx * 0.04 + (Math.random() - 0.5) * 12,
            vy: -pr.vy * 0.04 + (Math.random() - 0.5) * 12,
            r: Math.random() * 2 + 1.2,
            color: pr.evolved ? '#38bdf8' : '#e0f2fe',
            life: 0.22,
            maxLife: 0.22
          });
        }
      } else if (pr.kind === 'maracas_pulse') {
        pr.age = (pr.age || 0) + dt;
        const curSpd = Math.hypot(pr.vx, pr.vy);
        const waveA = pr.baseAngle + Math.sin(pr.age * 9) * 0.35;
        pr.vx = Math.cos(waveA) * curSpd;
        pr.vy = Math.sin(waveA) * curSpd;
        if (state.particles.length < 160 && Math.random() < 0.35) {
          state.particles.push({
            x: pr.x,
            y: pr.y,
            vx: (Math.random() - 0.5) * 30,
            vy: (Math.random() - 0.5) * 30,
            r: Math.random() * 2.5 + 1.5,
            color: pr.evolved ? '#facc15' : '#f97316',
            life: 0.25,
            maxLife: 0.25
          });
        }
      } else if (pr.kind === 'hockey_puck') {
        pr.spin += dt * 20;
        const owner = getPlayerByPid(pr.owner) || state.players[0];
        const halfW = Math.min(620, window.innerWidth * 0.49);
        const halfH = Math.min(420, window.innerHeight * 0.48);
        let bounced = false;
        if (owner) {
          if ((pr.x < owner.x - halfW && pr.vx < 0) || (pr.x > owner.x + halfW && pr.vx > 0)) {
            pr.vx = -pr.vx;
            bounced = true;
          }
          if ((pr.y < owner.y - halfH && pr.vy < 0) || (pr.y > owner.y + halfH && pr.vy > 0)) {
            pr.vy = -pr.vy;
            bounced = true;
          }
        }
        if (bounced) {
          pr.bounces = (pr.bounces || 0) - 1;
          Audio.playSfx('click');
          if (pr.evolved) spawnBurst(pr.x, pr.y, '#facc15', 6);
          if (pr.bounces <= 0) pr.life = 0;
        }
      }

      if (!(pr.kind === 'baguette' && pr.evolved) && pr.kind !== 'hoe_fissure') {
        pr.x += pr.vx * dt;
        pr.y += pr.vy * dt;
      }

      // Fast spatial-grid hit checks!
      const ownerP = getPlayerByPid(pr.owner) || state.players[0];
      if (pr.kind === 'hoe_fissure') {
        for (let n = 0; n < pr.nodes.length; n++) {
          const node = pr.nodes[n];
          forEachEnemyNear(node.x, node.y, pr.radius, (e) => {
            const prevHit = pr.hitSet.get(e.id) || 0;
            if (state.time - prevHit < 0.28) return;
            const dx = e.x - node.x;
            const dy = e.y - node.y;
            const sumR = pr.radius + e.radius;
            if (dx * dx + dy * dy < sumR * sumR) {
              pr.hitSet.set(e.id, state.time);
              damageEnemy(e, pr.damage, ownerP, pr.weapon, node.x, node.y, pr.knockback || 120);
              spawnBurst(node.x, node.y, pr.evolved ? '#facc15' : '#854d0e', 3);
              pr.pierce--;
              if (pr.pierce <= 0) return false;
            }
          });
          if (pr.pierce <= 0) break;
        }
      } else {
        forEachEnemyNear(pr.x, pr.y, pr.radius, (e) => {
          const prevHit = pr.hitSet.get(e.id) || 0;
          if (state.time - prevHit < 0.24) return;
          const dx = e.x - pr.x;
          const dy = e.y - pr.y;
          const sumR = pr.radius + e.radius;
          if (dx * dx + dy * dy < sumR * sumR) {
            pr.hitSet.set(e.id, state.time);
            if (pr.kind === 'missile') {
              explodeMissile(pr, ownerP);
              pr.pierce = 0;
              return false;
            } else {
              damageEnemy(e, pr.damage, ownerP, pr.weapon, pr.x, pr.y, pr.knockback || 100);
              if (pr.kind === 'caravel' && pr.blastRadius) {
                const splashR = pr.blastRadius;
                if (state.novas.length < 18) {
                  state.novas.push({ x: pr.x, y: pr.y, radius: 10, maxRadius: splashR, evolved: pr.evolved, life: 0.19, maxLife: 0.19, isBlast: true });
                }
                const splashDmg = Math.round(pr.damage * (pr.evolved ? 0.55 : 0.4));
                forEachEnemyNear(pr.x, pr.y, splashR, (e2) => {
                  if (e2.id === e.id) return;
                  const sdx = e2.x - pr.x;
                  const sdy = e2.y - pr.y;
                  const sSum = splashR + e2.radius;
                  if (sdx * sdx + sdy * sdy < sSum * sSum) {
                    damageEnemy(e2, splashDmg, ownerP, pr.weapon, pr.x, pr.y, 120);
                  }
                });
              } else if (pr.kind === 'maracas_pulse' && pr.blastRadius) {
                const splashR = pr.blastRadius;
                spawnBurst(pr.x, pr.y, pr.evolved ? '#facc15' : '#f97316', 7);
                const splashDmg = Math.round(pr.damage * (pr.evolved ? 0.6 : 0.45));
                forEachEnemyNear(pr.x, pr.y, splashR, (e2) => {
                  if (e2.id === e.id) return;
                  damageEnemy(e2, splashDmg, ownerP, pr.weapon, pr.x, pr.y, 110);
                });
              } else if (pr.kind === 'puukko') {
                spawnBurst(pr.x, pr.y, pr.evolved ? '#38bdf8' : '#bae6fd', pr.evolved ? 5 : 3);
              } else if (pr.kind === 'hockey_puck') {
                Audio.playSfx('click');
                if (pr.evolved) spawnBurst(pr.x, pr.y, '#facc15', 6);
              }
              pr.pierce--;
              if (pr.pierce <= 0) return false;
            }
          }
        });
      }
      if (pr.pierce <= 0) state.projectiles.splice(i, 1);
    }
  }

  function explodeMissile(pr, ownerP) {
    Audio.playSfx('explosion');
    if (state.novas.length < 18) {
      state.novas.push({ x: pr.x, y: pr.y, radius: 12, maxRadius: pr.blastRadius, evolved: pr.evolved, life: 0.24, maxLife: 0.24, isBlast: true });
    }
    spawnBurst(pr.x, pr.y, pr.evolved ? '#fb923c' : '#facc15', 8);
    forEachEnemyNear(pr.x, pr.y, pr.blastRadius, (e) => {
      const dx = e.x - pr.x;
      const dy = e.y - pr.y;
      const sumR = pr.blastRadius + e.radius;
      if (dx * dx + dy * dy < sumR * sumR) {
        damageEnemy(e, pr.damage, ownerP, pr.weapon, pr.x, pr.y, 150);
      }
    });
    // Evolved cluster bombs (sweet-spot balance)
    if (pr.evolved && !pr.isCluster) {
      for (let k = 0; k < 3; k++) {
        const a = (k * Math.PI * 2) / 3 + Math.random() * 0.4;
        pushProjectile({
          id: state.nextEid++,
          kind: 'missile',
          evolved: false,
          isCluster: true,
          owner: pr.owner,
          weapon: pr.weapon,
          x: pr.x + Math.cos(a) * 16,
          y: pr.y + Math.sin(a) * 16,
          vx: Math.cos(a) * 250,
          vy: Math.sin(a) * 250,
          speed: 250,
          radius: 8.5,
          blastRadius: 48,
          damage: Math.round(pr.damage * 0.55),
          pierce: 1,
          life: 0.42,
          retargetCd: 0.1,
          target: null,
          hitSet: new Map()
        });
      }
    }
  }

  function updateEnemyBullets(dt) {
    const alive = state.players.filter(p => !p.downed && !p.disconnected);
    for (let i = state.enemyBullets.length - 1; i >= 0; i--) {
      const b = state.enemyBullets[i];
      b.life -= dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      if (b.life <= 0) { state.enemyBullets.splice(i, 1); continue; }
      for (const p of alive) {
        const dx = p.x - b.x;
        const dy = p.y - b.y;
        const sumR = p.radius + b.r - 2;
        if (dx * dx + dy * dy < sumR * sumR) {
          const cut = getComputedStats(p).rangedCut || 0;
          if (cut >= 1.0) {
            Audio.playSfx('click');
            spawnBurst(b.x, b.y, '#38bdf8', 7);
            addFloatingText(p.x, p.y - p.radius - 10, '🛡️ BLOCK!', '#38bdf8', false);
            if (state.mode === 'coop_host') broadcastFx({ sfx: 'click', burst: true, x: b.x, y: b.y, color: '#38bdf8', count: 7, text: '🛡️ BLOCK!' });
          } else {
            const finalDmg = cut > 0 ? Math.max(1, Math.round(b.damage * (1 - cut))) : b.damage;
            damagePlayer(p, finalDmg, true);
            if (cut > 0) spawnBurst(b.x, b.y, '#93c5fd', 4);
          }
          state.enemyBullets.splice(i, 1);
          break;
        }
      }
    }
  }

  function updateZones(dt) {
    for (let i = state.zones.length - 1; i >= 0; i--) {
      const z = state.zones[i];
      z.life -= dt;
      z.tick -= dt;
      if (z.life <= 0) { state.zones.splice(i, 1); continue; }
      if (z.tick <= 0) {
        z.tick = 0.34;
        const ownerP = getPlayerByPid(z.owner) || state.players[0];
        forEachEnemyNear(z.x, z.y, z.radius, (e) => {
          const dx = e.x - z.x;
          const dy = e.y - z.y;
          const sumR = z.radius + e.radius;
          if (dx * dx + dy * dy < sumR * sumR) {
            damageEnemy(e, z.damage, ownerP, z.weapon, z.x, z.y, 18);
          }
        });
      }
    }
  }

  function updateVisualEffects(dt) {
    for (let i = state.slashes.length - 1; i >= 0; i--) {
      state.slashes[i].life -= dt;
      if (state.slashes[i].life <= 0) state.slashes.splice(i, 1);
    }
    for (let i = state.beams.length - 1; i >= 0; i--) {
      state.beams[i].life -= dt;
      if (state.beams[i].life <= 0) state.beams.splice(i, 1);
    }
    for (let i = state.novas.length - 1; i >= 0; i--) {
      const n = state.novas[i];
      n.life -= dt;
      n.radius = n.maxRadius * (1 - n.life / n.maxLife);
      if (n.life <= 0) state.novas.splice(i, 1);
    }
    for (let i = state.chains.length - 1; i >= 0; i--) {
      state.chains[i].life -= dt;
      if (state.chains[i].life <= 0) state.chains.splice(i, 1);
    }
    for (let i = state.particles.length - 1; i >= 0; i--) {
      const pt = state.particles[i];
      pt.life -= dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= 0.94;
      pt.vy *= 0.94;
      if (pt.life <= 0) state.particles.splice(i, 1);
    }
    for (let i = state.texts.length - 1; i >= 0; i--) {
      const t = state.texts[i];
      t.life -= dt;
      t.y -= 34 * dt;
      if (t.life <= 0) state.texts.splice(i, 1);
    }
  }

  function updatePickups(dt) {
    const alive = state.players.filter(p => !p.downed);
    if (alive.length === 0) return;

    // Limit XP gem count by merging old far gems if huge pile
    if (state.pickups.length > 260) {
      const idx = state.pickups.findIndex(pk => pk.kind === 'xp' && !pk.magnetized);
      if (idx !== -1) state.pickups.splice(idx, 1);
    }

    for (let i = state.pickups.length - 1; i >= 0; i--) {
      const pk = state.pickups[i];
      let target = null;
      let bestD = Infinity;
      let pullR = 0;

      for (const p of alive) {
        const d = Math.hypot(p.x - pk.x, p.y - pk.y);
        if (d < bestD) {
          bestD = d;
          target = p;
          pullR = getComputedStats(p).magnet;
        }
      }
      if (!target) continue;

      if (pk.kind !== 'chest' && (pk.magnetized || bestD < pullR)) {
        pk.magnetized = true;
        const spd = 480;
        const dx = target.x - pk.x;
        const dy = target.y - pk.y;
        const d = Math.hypot(dx, dy) || 1;
        pk.x += (dx / d) * spd * dt;
        pk.y += (dy / d) * spd * dt;
      }

      if (bestD < target.radius + (pk.kind === 'chest' ? 24 : 14)) {
        state.pickups.splice(i, 1);
        collectPickup(pk, target);
      }
    }
  }

  function collectPickup(pk, collector) {
    if (pk.kind === 'xp') {
      const mult = getComputedStats(collector).xpMult;
      state.xp += pk.val * mult;
      Audio.playSfx('xp');
      if (state.xp >= state.xpNeed) {
        triggerLevelUp();
      }
    } else if (pk.kind === 'coin') {
      const diffMult = state.difficulty?.coinMult ?? 1.0;
      const bonus = Math.max(1, Math.round(pk.val * (collector.shop.greedMult || 1) * diffMult));
      state.coinsEarned += bonus;
      Audio.playSfx('coin');
    } else if (pk.kind === 'heal') {
      triggerPlayerAutoSpeech(collector, 'food');
      const hDef = (Data.HEAL_ITEMS && Data.HEAL_ITEMS[pk.tier || 0]) || { tier: 0, heal: 35, floatText: '🥟 +35 HP', floatCol: '#4ade80' };
      const healAmt = pk.val || hDef.heal;
      for (const p of state.players) {
        if (!p.downed) {
          p.hp = Math.min(p.maxHp, p.hp + healAmt);
          if (hDef.invuln) p.invuln = Math.max(p.invuln, hDef.invuln);
          if (hDef.speedBoost) p.speedBoostTimer = Math.max(p.speedBoostTimer || 0, hDef.speedBoost);
        }
      }
      if (hDef.tier === 3) {
        Audio.playSfx('levelup');
        spawnBurst(collector.x, collector.y, '#facc15', 26);
      } else if (hDef.tier === 2 || hDef.tier === 4) {
        Audio.playSfx('evolve');
        spawnBurst(collector.x, collector.y, hDef.tier === 4 ? '#38bdf8' : '#10b981', 18);
      } else {
        Audio.playSfx('revive');
        spawnBurst(collector.x, collector.y, '#4ade80', 12);
      }
      addFloatingText(collector.x, collector.y - 26, hDef.floatText || `+${healAmt} HP`, hDef.floatCol || '#4ade80', true);
      if (state.mode === 'coop_host') {
        broadcastFx({
          sfx: hDef.tier >= 3 ? 'levelup' : (hDef.tier === 2 || hDef.tier === 4 ? 'evolve' : 'revive'),
          text: hDef.floatText,
          color: hDef.floatCol,
          x: collector.x,
          y: collector.y
        });
      }
    } else if (pk.kind === 'magnet') {
      Audio.playSfx('levelup');
      addFloatingText(collector.x, collector.y - 30, '🧲 全回収！', '#38bdf8', true);
      for (const item of state.pickups) {
        if (item.kind === 'xp' || item.kind === 'coin') item.magnetized = true;
      }
    } else if (pk.kind === 'chest') {
      tryUnlockAch('defeat_midboss');
      openBossChest();
    }
  }

  // === LEVEL UP & EVOLUTION ===
  function triggerLevelUp() {
    state.xp -= state.xpNeed;
    state.level++;
    state.xpNeed = Math.round(18 + state.level * 12 + Math.pow(state.level, 1.42) * 3.2);
    if (state.level >= 15) tryUnlockAch('level_15');

    state.levelUp.active = true;
    state.levelUp.choicesByPid = {};
    state.levelUp.pickedByPid = {};

    // In co-op, reserve newly offered weapons/passives across players so teammates never receive duplicates simultaneously!
    const reservedNew = state.players.length > 1 ? { weapons: new Set(), passives: new Set() } : null;

    for (const p of state.players) {
      if (p.disconnected) {
        state.levelUp.pickedByPid[p.pid] = true;
        continue;
      }
      const choices = generateChoicesForPlayer(p, reservedNew);
      state.levelUp.choicesByPid[p.pid] = choices;
      if (reservedNew) {
        for (const ch of choices) {
          if (ch.kind === 'weapon' && !p.weapons.some(w => w.id === ch.id)) reservedNew.weapons.add(ch.id);
          if (ch.kind === 'passive' && !(p.passives[ch.id] > 0)) reservedNew.passives.add(ch.id);
        }
      }
    }

    Audio.playSfx('levelup');
    callbacks.onLevelUpOpen(state.levelUp.choicesByPid[0], state.level, state.players.length);

    if (state.mode === 'coop_host') {
      for (const p of state.players) {
        if (p.pid === 0 || p.disconnected) continue;
        Net.send('lvl_open', { choices: state.levelUp.choicesByPid[p.pid], level: state.level }, p.pid);
      }
    }
  }

  function generateChoicesForPlayer(p, reservedNew = null) {
    const pool = [];

    // Co-op exclusive abilities: collect all weapons & passives already taken by OTHER players!
    const otherWeapons = new Set();
    const otherPassives = new Set();
    if (state.players.length > 1) {
      for (const other of state.players) {
        if (other.pid === p.pid) continue;
        for (const ow of other.weapons) otherWeapons.add(ow.id);
        for (const [opId, opLv] of Object.entries(other.passives || {})) {
          if (opLv > 0) otherPassives.add(opId);
        }
      }
    }

    // 1. Strict Evolution Rule: Weapon Lv.5 + Matching Passive Lv.5 -> GUARANTEED on next Level-Up!
    for (const w of p.weapons) {
      const def = Data.WEAPONS[w.id];
      const passDef = Data.PASSIVES[def.evolvePassive];
      const passLv = p.passives[def.evolvePassive] || 0;
      if (!w.evolved && w.level >= def.maxLevel && passLv >= passDef.maxLevel) {
        pool.push({
          kind: 'evolve',
          id: w.id,
          title: `★ ${def.evolvedName}`,
          icon: def.evolvedIcon,
          badge: '🌟 進化確定！(Lv.5＋Lv.5)',
          desc: def.evolvedDesc,
          evolveHint: `条件達成: ${def.icon}Lv.5 ＋ ${passDef.icon}Lv.5`,
          priority: 1000
        });
      }
    }

    // 2. Existing weapons upgrade (Lv.1 -> Lv.5)
    for (const w of p.weapons) {
      const def = Data.WEAPONS[w.id];
      if (!w.evolved && w.level < def.maxLevel) {
        const nextLv = w.level + 1;
        const passDef = Data.PASSIVES[def.evolvePassive];
        const passLv = p.passives[def.evolvePassive] || 0;
        const hint = passLv >= passDef.maxLevel
          ? `✅ 相棒 ${passDef.icon}${passDef.name} Lv.5達成！（武器Lv.5で次LvUP進化）`
          : `進化相棒: ${passDef.icon} ${passDef.name} (現在 Lv.${passLv}/5)`;
        pool.push({
          kind: 'weapon',
          id: w.id,
          title: def.name,
          icon: def.icon,
          badge: nextLv === def.maxLevel ? `Lv.${w.level} → Lv.5 (MAX)` : `Lv.${w.level} → Lv.${nextLv}`,
          desc: def.levelUp[w.level - 1] || '威力・性能アップ！',
          evolveHint: hint,
          priority: passLv >= passDef.maxLevel ? 30 : 22
        });
      }
    }

    // 3. New weapons (if slots left; in co-op, skip weapons owned by or reserved for teammates!)
    if (p.weapons.length < MAX_WEAPONS) {
      for (const def of Object.values(Data.WEAPONS)) {
        if (p.weapons.some(w => w.id === def.id)) continue;
        if (otherWeapons.has(def.id)) continue;
        if (reservedNew && reservedNew.weapons.has(def.id)) continue;
        const passDef = Data.PASSIVES[def.evolvePassive];
        const passLv = p.passives[def.evolvePassive] || 0;
        pool.push({
          kind: 'weapon',
          id: def.id,
          title: def.name,
          icon: def.icon,
          badge: passLv > 0 ? '🔥 進化ペア武器!' : 'NEW 武器!',
          desc: def.desc,
          evolveHint: `進化相棒: ${passDef.icon} ${passDef.name} (現在 Lv.${passLv}/5)`,
          priority: passLv > 0 ? 24 : 14
        });
      }
    }

    // 4. Passives (Lv.1 -> Lv.5; in co-op, skip NEW passives owned by or reserved for teammates!)
    const passiveCount = Object.keys(p.passives).length;
    for (const def of Object.values(Data.PASSIVES)) {
      const cur = p.passives[def.id] || 0;
      if (cur >= def.maxLevel) continue;
      if (cur === 0 && passiveCount >= MAX_PASSIVES) continue;
      if (cur === 0 && otherPassives.has(def.id)) continue;
      if (cur === 0 && reservedNew && reservedNew.passives.has(def.id)) continue;
      const ownedMatches = p.weapons.filter(w => !w.evolved && Data.WEAPONS[w.id]?.evolvePassive === def.id);
      const ownedW = ownedMatches.sort((a, b) => b.level - a.level)[0] || null;
      const wDef = ownedW ? Data.WEAPONS[ownedW.id] : Data.WEAPONS[def.evolves];
      const nextLv = cur + 1;
      const hint = ownedW
        ? (ownedW.level >= wDef.maxLevel
            ? `🔥 相棒 ${wDef.icon}${wDef.name} Lv.5達成！（これをLv.5で次LvUP進化）`
            : `進化相棒: ${wDef.icon} ${wDef.name} (現在 Lv.${ownedW.level}/5)`)
        : `進化対象: ${wDef.icon} ${wDef.name}`;
      pool.push({
        kind: 'passive',
        id: def.id,
        title: def.name,
        icon: def.icon,
        badge: cur === 0
          ? (ownedW ? '🔥 進化シナジー!' : 'NEW パッシブ')
          : (nextLv === def.maxLevel ? `Lv.${cur} → Lv.5 (MAX)` : `Lv.${cur} → Lv.${nextLv}`),
        desc: def.desc,
        evolveHint: hint,
        priority: ownedW ? (ownedW.level >= wDef.maxLevel ? 34 : 26) : 12
      });
    }

    // GUARANTEED: all ready Lv.5+Lv.5 evolutions always appear first!
    const evos = pool.filter(c => c.kind === 'evolve');
    const rest = pool.filter(c => c.kind !== 'evolve').sort((a, b) => (Math.random() * 22 + b.priority) - (Math.random() * 22 + a.priority));
    const picked = [...evos, ...rest].slice(0, 3);

    // Fallback if everything maxed!
    const healBonusOptions = [
      { kind: 'heal_bonus', id: 'pierogi', title: '特盛ピエロギ', icon: '🥟', badge: '回復ボーナス', desc: 'HPを50回復＆1.5秒間無敵！', heal: 50, invuln: 1.5 },
      { kind: 'heal_bonus', id: 'pizza', title: '特製マルゲリータピザ', icon: '🍕', badge: '回復ボーナス', desc: 'HPを75回復＆1.5秒間無敵！', heal: 75, invuln: 1.5 },
      { kind: 'heal_bonus', id: 'chicken', title: '黄金のローストチキン', icon: '🍗', badge: 'ごちそう回復', desc: 'HPを110回復＆2秒間無敵！', heal: 110, invuln: 2.0 },
      { kind: 'heal_bonus', id: 'vodka', title: 'スピリッツ・ウォッカ', icon: '🍾', badge: '速度ボーナス', desc: 'HPを45回復＆8秒間移動速度+35%！', heal: 45, speedBoost: 8.0 },
      { kind: 'heal_bonus', id: 'sachertorte', title: '奇跡のザッハトルテ', icon: '🍰', badge: '全快ボーナス', desc: 'HPを完全全快＆3秒間無敵バリア！', heal: 999, invuln: 3.0 }
    ];
    let healOptIdx = Math.floor(Math.random() * healBonusOptions.length);
    while (picked.length < 3) {
      if (picked.length % 2 === 0) {
        picked.push(healBonusOptions[healOptIdx % healBonusOptions.length]);
        healOptIdx++;
      } else {
        picked.push({ kind: 'coin_bonus', id: 'gold', title: 'ポーランド金貨袋', icon: '🪙', badge: 'コインボーナス', desc: 'ゴールドコイン +15 を獲得！' });
      }
    }
    return picked;
  }

  function pickLocalUpgrade(choice) {
    if (!state || !state.levelUp.active) return;
    if (state.mode === 'coop_guest') {
      Net.send('lvl_pick', { choice });
      callbacks.onLevelUpWait('他のプレイヤーの選択を待っています…');
      return;
    }
    applyLevelChoice(0, choice);
  }

  function checkAllPickedLevelUp() {
    if (!state || !state.levelUp.active) return;
    const pending = state.players.filter(pl => !pl.disconnected && !state.levelUp.pickedByPid[pl.pid]);
    if (pending.length === 0) {
      state.levelUp.active = false;
      callbacks.onLevelUpClose();
      if (state.mode === 'coop_host') Net.send('lvl_close', {});
      return;
    }
    const waitNames = pending.map(pl => `${pl.pid + 1}P`).join('・');
    const waitMsg = `${waitNames}の選択を待っています…`;
    if (state.levelUp.pickedByPid[0]) {
      callbacks.onLevelUpWait(waitMsg);
    }
    if (state.mode === 'coop_host') {
      for (const pl of state.players) {
        if (pl.pid !== 0 && !pl.disconnected && state.levelUp.pickedByPid[pl.pid]) {
          Net.send('lvl_wait', { msg: waitMsg }, pl.pid);
        }
      }
    }
  }

  function applyLevelChoice(pid, choice) {
    if (!state || !state.levelUp.active || state.levelUp.pickedByPid[pid]) return;
    const p = getPlayerByPid(pid);
    if (!p) return;

    state.levelUp.pickedByPid[pid] = true;
    applyChoiceEffect(p, choice);
    checkAllPickedLevelUp();
  }

  function applyChoiceEffect(p, choice) {
    if (choice.kind === 'evolve') {
      const w = p.weapons.find(x => x.id === choice.id);
      if (w) {
        w.evolved = true;
        state.evolvedCount++;
        Storage.recordWeaponSeen(w.id, true);
        Storage.updateDailyMission('evolve', 1);
        Audio.playSfx('evolve');
        tryUnlockAch('first_evolve');
        if (state.evolvedCount >= 3) tryUnlockAch('three_evolves');
        spawnBurst(p.x, p.y, '#fde047', 26);
        addFloatingText(p.x, p.y - 36, `★ ${Data.WEAPONS[w.id].evolvedName}!`, '#fde047', true);
        triggerPlayerAutoSpeech(p, 'evolve');
      }
    } else if (choice.kind === 'weapon') {
      const existing = p.weapons.find(x => x.id === choice.id);
      if (existing) existing.level = Math.min(Data.WEAPONS[choice.id].maxLevel, existing.level + 1);
      else p.weapons.push({ id: choice.id, level: 1, evolved: false, cd: 0.2, damageDealt: 0 });
      Storage.recordWeaponSeen(choice.id, false);
      Audio.playSfx('click');
      triggerPlayerAutoSpeech(p, 'levelup');
    } else if (choice.kind === 'passive') {
      p.passives[choice.id] = Math.min(Data.PASSIVES[choice.id].maxLevel, (p.passives[choice.id] || 0) + 1);
      if (choice.id === 'burger') {
        p.maxHp = getComputedStats(p).maxHp;
        p.hp = Math.min(p.maxHp, p.hp + 25);
      }
      Audio.playSfx('click');
      triggerPlayerAutoSpeech(p, 'levelup');
    } else if (choice.kind === 'heal_bonus') {
      const healAmt = choice.heal || 50;
      p.hp = Math.min(p.maxHp, p.hp + healAmt);
      if (choice.invuln) p.invuln = Math.max(p.invuln, choice.invuln);
      if (choice.speedBoost) p.speedBoostTimer = Math.max(p.speedBoostTimer || 0, choice.speedBoost);
      Audio.playSfx(choice.invuln >= 3 ? 'levelup' : 'revive');
      addFloatingText(p.x, p.y - 28, `${choice.icon} +${healAmt} HP`, '#4ade80', true);
      triggerPlayerAutoSpeech(p, 'food');
    } else if (choice.kind === 'coin_bonus') {
      const diffMult = state.difficulty?.coinMult ?? 1.0;
      state.coinsEarned += Math.max(1, Math.round(15 * diffMult));
    }
  }

  function openBossChest() {
    state.chestPending = true;

    // Boss Chest Roll: 10% Triple Jackpot (3 items), 20% Double Hit (2 items), 70% Standard (1 item)
    const r = Math.random();
    let dropCount = 1;
    if (r < 0.10) {
      dropCount = 3; // 10% 超当たり！ 3連ジャックポット
    } else if (r < 0.30) {
      dropCount = 2; // 20% 当たり！ 2連ドロップ
    } else {
      dropCount = 1; // 70% 通常
    }

    const rewardsByPid = [];
    for (const p of state.players) {
      if (p.disconnected) continue;
      const playerRewards = [];
      for (let step = 0; step < dropCount; step++) {
        const choices = generateChoicesForPlayer(p);
        // Prefer evolution if available!
        const evo = choices.find(c => c.kind === 'evolve');
        const picked = evo || choices[0];
        applyChoiceEffect(p, picked);
        playerRewards.push(picked);
      }
      const diffMult = state.difficulty?.coinMult ?? 1.0;
      const baseCoin = Math.max(1, Math.round(18 * state.stage.coinMult * diffMult));
      const coinBonus = baseCoin * dropCount;
      state.coinsEarned += coinBonus;
      rewardsByPid.push({
        pid: p.pid,
        playerName: `${p.pid + 1}P ${p.name}`,
        dropCount,
        rewards: playerRewards,
        reward: playerRewards[0], // backward compatibility
        coins: coinBonus
      });
    }

    Audio.playSfx('chest');
    callbacks.onChestOpen(rewardsByPid, state.players.length >= 2, dropCount);
    if (state.mode === 'coop_host') {
      Net.send('chest', { rewards: rewardsByPid, dropCount });
    }
  }

  function closeBossChest() {
    if (state) state.chestPending = false;
  }

  function continueEndless() {
    if (!state) return;
    state.ended = false;
    state.endless = true;
    Audio.startBgm(state.stage.id);
  }

  function finishRun(victory, defeatedBossName = null) {
    state.ended = true;
    Audio.stopBgm();
    Audio.playSfx(victory ? 'victory' : 'hurt');

    // Compute final coin reward (rebalanced for rewarding multi-run progression)
    const coinMult = state.stage.coinMult * (state.difficulty?.coinMult || 1.0);
    const timeCoins = Math.floor(state.time * 0.12 * coinMult);
    const killCoins = Math.floor(state.kills * 0.03 * coinMult);
    const clearBonus = victory ? Math.round(65 * coinMult) : 0;
    const totalCoins = state.coinsEarned + timeCoins + killCoins + clearBonus;
    Storage.addCoins(totalCoins);

    // Save best time
    const save = Storage.get();
    const prevBest = save.bestTime[state.stage.id] || 0;
    if (state.time > prevBest) {
      save.bestTime[state.stage.id] = Math.floor(state.time);
      Storage.save();
    }

    const stageFinalDef = Data.ENEMIES[state.stage.finalBoss];
    const summary = {
      victory,
      finalBossName: defeatedBossName || stageFinalDef?.name || '最終ボス',
      stageName: state.stage.name,
      difficultyLabel: `${state.difficulty?.icon || '⚔️'} ${state.difficulty?.name || 'ノーマル'}`,
      time: state.time,
      level: state.level,
      kills: state.kills,
      coinsEarned: totalCoins,
      canEndless: victory && !state.endless && state.mode === 'solo',
      players: state.players.map(p => ({
        pid: p.pid,
        charId: p.charId,
        name: p.name,
        weapons: p.weapons.map(w => ({
          id: w.id,
          name: w.evolved ? Data.WEAPONS[w.id].evolvedName : Data.WEAPONS[w.id].name,
          icon: w.evolved ? Data.WEAPONS[w.id].evolvedIcon : Data.WEAPONS[w.id].icon,
          level: w.level,
          evolved: w.evolved,
          damage: Math.round(w.damageDealt)
        }))
      }))
    };

    if (state.mode === 'coop_host') {
      Net.send('gameover', summary);
    }
    callbacks.onGameOver(summary);
  }

  // === NETWORK SNAPSHOT SYNC ===
  function broadcastFx(fx) {
    if (state && state.mode === 'coop_host') Net.send('fx', fx);
  }

  function broadcastSnapshot() {
    const snap = {
      t: Math.round(state.time * 10) / 10,
      xp: Math.round(state.xp),
      xn: state.xpNeed,
      lv: state.level,
      k: state.kills,
      c: state.coinsEarned,
      pl: state.players.map(p => ({
        i: p.pid,
        ch: p.charId,
        x: Math.round(p.x),
        y: Math.round(p.y),
        lx: Math.round(p.lookX * 10) / 10,
        ly: Math.round(p.lookY * 10) / 10,
        hp: Math.round(p.hp),
        mh: p.maxHp,
        dn: p.downed ? 1 : 0,
        dc2: p.disconnected ? 1 : 0,
        rv: Math.round(p.reviveProgress * 100) / 100,
        hf: p.hitFlash > 0.1 ? 1 : 0,
        mv: Math.hypot(p.vx, p.vy) > 10 ? 1 : 0,
        dc: Math.round(p.dashCd * 10) / 10,
        sy: p.synergyActive ? 1 : 0,
        em: p.emote || '',
        oa: Math.round(p.orbitAngle * 100) / 100,
        ot: p.orbitActiveTimer > 0 ? 1 : 0,
        sb: p.speedBoostTimer > 0 ? 1 : 0,
        iv: p.invuln > 0.3 ? 1 : 0,
        w: p.weapons.map(w => [w.id, w.level, w.evolved ? 1 : 0]),
        pa: p.passives
      })),
      en: state.enemies.map(e => [
        e.id, e.type, Math.round(e.x), Math.round(e.y), e.radius,
        Math.round(e.hp), e.maxHp, e.hitFlash > 0.1 ? 1 : 0, e.isBoss ? 1 : 0, e.slowTimer > 0 ? 1 : 0
      ]),
      pr: state.projectiles.slice(0, 120).map(p => [
        p.kind, Math.round(p.x), Math.round(p.y), Math.round(p.radius),
        Math.round(Math.atan2(p.vy || 0, p.vx || 1) * 10) / 10,
        p.evolved ? 1 : 0, Math.round((p.spin || 0) * 10) / 10
      ]),
      eb: state.enemyBullets.slice(0, 70).map(b => [Math.round(b.x), Math.round(b.y), b.r, b.color]),
      zn: state.zones.map(z => [Math.round(z.x), Math.round(z.y), Math.round(z.radius), z.evolved ? 1 : 0, Math.round((z.life / z.maxLife) * 10) / 10]),
      sl: state.slashes.map(s => [Math.round(s.x), Math.round(s.y), Math.round(s.angle * 100) / 100, Math.round(s.radius), s.evolved ? 1 : 0, Math.round((s.life / s.maxLife) * 10) / 10]),
      bm: state.beams.map(b => [Math.round(b.x), Math.round(b.y), Math.round(b.radius), b.evolved ? 1 : 0, Math.round((b.life / b.maxLife) * 10) / 10]),
      nv: state.novas.map(n => [Math.round(n.x), Math.round(n.y), Math.round(n.radius), n.evolved ? 1 : 0, n.isBlast ? 1 : 0, Math.round((n.life / n.maxLife) * 10) / 10, n.isRoar ? 1 : 0]),
      ch: state.chains.map(c => [c.pts, c.evolved ? 1 : 0, Math.round((c.life / c.maxLife) * 10) / 10]),
      pk: state.pickups.slice(0, 140).map(pk => [pk.kind, Math.round(pk.x), Math.round(pk.y), pk.tier || 0])
    };
    Net.send('snap', snap);
  }

  function applyGuestSnapshot(snap) {
    state.time = snap.t;
    state.xp = snap.xp;
    state.xpNeed = snap.xn;
    state.level = snap.lv;
    state.kills = snap.k;
    state.coinsEarned = snap.c;

    // Update players with interpolation targets (supports 2P & 3P!)
    for (const sp of snap.pl) {
      let p = getPlayerByPid(sp.i);
      if (!p) {
        p = createPlayer(sp.i, sp.ch, sp.x, sp.y);
        state.players.push(p);
      }
      p.targetX = sp.x;
      p.targetY = sp.y;
      if (Math.hypot(p.x - sp.x, p.y - sp.y) > 220) {
        p.x = sp.x; p.y = sp.y;
      }
      p.lookX = sp.lx;
      p.lookY = sp.ly;
      p.hp = sp.hp;
      p.maxHp = sp.mh;
      p.downed = !!sp.dn;
      p.disconnected = !!sp.dc2;
      p.reviveProgress = sp.rv;
      p.hitFlash = sp.hf ? 0.8 : 0;
      p.moving = !!sp.mv;
      p.dashCd = sp.dc;
      p.synergyActive = !!sp.sy;
      if (sp.em) p.emote = sp.em;
      else if (p.emoteTimer <= 0) p.emote = null;
      p.orbitAngle = sp.oa;
      p.orbitActiveTimer = sp.ot ? 1 : 0;
      p.speedBoostActive = !!sp.sb;
      p.invulnActive = !!sp.iv;
      p.weapons = sp.w.map(arr => ({ id: arr[0], level: arr[1], evolved: !!arr[2], damageDealt: 0 }));
      p.passives = sp.pa || {};
    }

    // Enemies with interpolation map
    const seen = new Set();
    const nextEnemies = [];
    for (const arr of snap.en) {
      const [id, type, x, y, radius, hp, maxHp, hf, isBoss, slow] = arr;
      seen.add(id);
      let prev = guestInterp.enemies.get(id);
      if (!prev) {
        prev = { id, type, x, y, targetX: x, targetY: y, radius, hp, maxHp, hitFlash: 0, isBoss: !!isBoss, slowTimer: 0 };
        guestInterp.enemies.set(id, prev);
      } else {
        prev.targetX = x;
        prev.targetY = y;
        prev.hp = hp;
        prev.maxHp = maxHp;
        prev.hitFlash = hf ? 0.8 : 0;
        prev.slowTimer = slow ? 1 : 0;
      }
      nextEnemies.push(prev);
    }
    for (const id of guestInterp.enemies.keys()) {
      if (!seen.has(id)) guestInterp.enemies.delete(id);
    }
    state.enemies = nextEnemies;

    state.projectiles = snap.pr.map(a => ({ kind: a[0], x: a[1], y: a[2], radius: a[3], angle: a[4], evolved: !!a[5], spin: a[6] }));
    state.enemyBullets = snap.eb.map(a => ({ x: a[0], y: a[1], r: a[2], color: a[3] }));
    state.zones = snap.zn.map(a => ({ x: a[0], y: a[1], radius: a[2], evolved: !!a[3], alpha: a[4] }));
    state.slashes = snap.sl.map(a => ({ x: a[0], y: a[1], angle: a[2], radius: a[3], evolved: !!a[4], life: a[5], maxLife: 1 }));
    state.beams = snap.bm.map(a => ({ x: a[0], y: a[1], radius: a[2], evolved: !!a[3], life: a[4], maxLife: 1 }));
    state.novas = snap.nv.map(a => ({ x: a[0], y: a[1], radius: a[2], evolved: !!a[3], isBlast: !!a[4], life: a[5], maxLife: 1, isRoar: !!a[6] }));
    state.chains = (snap.ch || []).map(a => ({ pts: a[0], evolved: !!a[1], life: a[2], maxLife: 1 }));
    state.pickups = snap.pk.map(a => ({ kind: a[0], x: a[1], y: a[2], tier: a[3] }));
  }

  function updateGuest(dt) {
    if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 28);

    // Send input to Host at 30Hz
    inputSendAccum += dt;
    if (inputSendAccum >= 0.033) {
      inputSendAccum = 0;
      Net.send('inp', {
        dx: Math.round(localInput.dx * 100) / 100,
        dy: Math.round(localInput.dy * 100) / 100,
        dash: localInput.dash
      });
      localInput.dash = false;
    }

    // Smooth interpolation for players & enemies
    const lerp = Math.min(1, dt * 18);
    for (const p of state.players) {
      if (typeof p.targetX === 'number') {
        p.x += (p.targetX - p.x) * lerp;
        p.y += (p.targetY - p.y) * lerp;
      }
      if (p.emoteTimer > 0) p.emoteTimer -= dt;
    }
    for (const e of state.enemies) {
      if (typeof e.targetX === 'number') {
        e.x += (e.targetX - e.x) * lerp;
        e.y += (e.targetY - e.y) * lerp;
      }
      if (e.speechTimer > 0) {
        e.speechTimer -= dt;
        if (e.speechTimer <= 0) e.speech = null;
      }
    }
    updateEnemySpeech(dt);

    const me = getPlayerByPid(state.myPid) || state.players[0];
    if (me) {
      state.camera.x += (me.x - state.camera.x) * Math.min(1, dt * 10);
      state.camera.y += (me.y - state.camera.y) * Math.min(1, dt * 10);
    }

    // Local cosmetic particles/texts
    for (let i = state.particles.length - 1; i >= 0; i--) {
      const pt = state.particles[i];
      pt.life -= dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      if (pt.life <= 0) state.particles.splice(i, 1);
    }
    for (let i = state.texts.length - 1; i >= 0; i--) {
      const t = state.texts[i];
      t.life -= dt;
      t.y -= 34 * dt;
      if (t.life <= 0) state.texts.splice(i, 1);
    }
  }

  // === HELPERS ===
  function spawnBurst(x, y, color, count = 8) {
    const room = MAX_PARTICLES - state.particles.length;
    if (room <= 0) return;
    const n = Math.min(count, room);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 60 + Math.random() * 170;
      state.particles.push({
        x, y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        r: 2.5 + Math.random() * 3.5,
        color,
        life: 0.35 + Math.random() * 0.25,
        maxLife: 0.6
      });
    }
  }

  function addFloatingText(x, y, text, color = '#ffffff', big = false) {
    if (!big && state.texts.length >= MAX_TEXTS) return;
    if (state.texts.length >= MAX_TEXTS + 8) state.texts.shift();
    state.texts.push({ x, y, text, color, life: big ? 1.05 : 0.62, maxLife: big ? 1.05 : 0.62, big });
  }

  function emitHud() {
    if (!state) return;
    const boss = state.enemies.find(e => e.isBoss);
    callbacks.onHudUpdate({
      time: state.time,
      level: state.level,
      xp: state.xp,
      xpNeed: state.xpNeed,
      kills: state.kills,
      coins: state.coinsEarned,
      mode: state.mode,
      myPid: state.myPid,
      players: state.players.map(p => ({
        pid: p.pid,
        charId: p.charId,
        name: p.name,
        hp: Math.ceil(p.hp),
        maxHp: p.maxHp,
        downed: p.downed,
        disconnected: !!p.disconnected,
        dashCd: p.dashCd,
        synergy: p.synergyActive,
        weapons: p.weapons,
        passives: p.passives
      })),
      boss: boss ? { name: Data.ENEMIES[boss.type]?.name || boss.name, hp: Math.ceil(boss.hp), maxHp: boss.maxHp } : null
    });
  }

  // === RENDERER ===
  function hashTile(tx, ty) {
    let n = (tx * 374761393 + ty * 668265263) ^ 0x5bf03635;
    n = (n ^ (n >>> 13)) * 1274126177;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  }

  function renderBackground(w, h, cx, cy) {
    const stage = state.stage;
    if (stage.propType === 'space') {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#090d1a');
      g.addColorStop(0.75, '#111b36');
      g.addColorStop(1, '#1d3557');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);

      // Curved Earth glow along the bottom horizon
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.beginPath();
      ctx.arc(w * 0.5, h * 2.15, h * 1.32, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.45)';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.restore();
    } else if (stage.propType === 'sky') {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#38bdf8');
      g.addColorStop(1, '#bae6fd');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    } else if (stage.propType === 'desert') {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#f3ca7d');
      g.addColorStop(1, '#e2ae55');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    } else if (stage.propType === 'inferno') {
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#18090e');
      g.addColorStop(0.55, '#2b0f16');
      g.addColorStop(1, '#45121d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      // Deep molten horizon glow
      const pulse = 0.5 + 0.5 * Math.sin(state.time * 2.2);
      ctx.fillStyle = `rgba(239, 68, 68, ${0.08 + pulse * 0.05})`;
      ctx.fillRect(0, h * 0.65, w, h * 0.35);
    } else if (stage.propType === 'moon') {
      // Silvery-slate lunar regolith surface
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#475569');
      g.addColorStop(0.55, '#526072');
      g.addColorStop(1, '#3b4656');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      // Soft bluish Earthshine ambient glow from upper corner
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.08)';
      ctx.beginPath();
      ctx.arc(w * 0.86, h * 0.14, Math.min(w, h) * 0.42, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else {
      ctx.fillStyle = '#74b855';
      ctx.fillRect(0, 0, w, h);
    }

    // Deterministic world-space decorative landmarks (organic, NOT harsh grids!)
    const tile = 160;
    const minTx = Math.floor((cx - w / 2) / tile) - 1;
    const maxTx = Math.floor((cx + w / 2) / tile) + 1;
    const minTy = Math.floor((cy - h / 2) / tile) - 1;
    const maxTy = Math.floor((cy + h / 2) / tile) + 1;

    ctx.save();
    ctx.translate(w / 2 - cx, h / 2 - cy);

    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        const r1 = hashTile(tx, ty);
        const r2 = hashTile(tx + 91, ty - 47);
        const px = tx * tile + r1 * (tile * 0.72);
        const py = ty * tile + r2 * (tile * 0.72);

        if (stage.propType === 'meadow') {
          // Soft organic meadow patches
          if (r1 < 0.48) {
            ctx.fillStyle = '#68ab4a';
            ctx.beginPath();
            ctx.ellipse(px, py, 32 + r2 * 24, 18 + r1 * 12, r1 * 2, 0, Math.PI * 2);
            ctx.fill();
          }
          // Cute grass blades & wildflowers
          if (r2 > 0.35) {
            ctx.strokeStyle = '#4d8b35';
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(px - 6, py + 4); ctx.lineTo(px - 9, py - 5);
            ctx.moveTo(px, py + 4); ctx.lineTo(px, py - 7);
            ctx.moveTo(px + 6, py + 4); ctx.lineTo(px + 9, py - 4);
            ctx.stroke();
          }
          if (r1 > 0.78) {
            // Tiny wildflower
            ctx.fillStyle = r2 > 0.5 ? '#fef08a' : '#fbcfe8';
            ctx.beginPath();
            ctx.arc(px + 14, py - 8, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#f59e0b';
            ctx.beginPath();
            ctx.arc(px + 14, py - 8, 2, 0, Math.PI * 2);
            ctx.fill();
          } else if (r1 < 0.14) {
            // Smooth cobblestone pebble
            ctx.fillStyle = '#cbd5e1';
            ctx.strokeStyle = '#64748b';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.ellipse(px, py, 14, 9, 0.2, 0, Math.PI * 2);
            ctx.fill(); ctx.stroke();
          }
        } else if (stage.propType === 'sky') {
          if (r1 < 0.55) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.beginPath();
            ctx.arc(px, py, 26 + r2 * 20, 0, Math.PI * 2);
            ctx.arc(px + 26, py + 6, 20 + r1 * 14, 0, Math.PI * 2);
            ctx.arc(px - 22, py + 8, 18 + r2 * 10, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (stage.propType === 'desert') {
          // Sweeping soft sand dunes
          if (r1 < 0.52) {
            ctx.fillStyle = 'rgba(202, 138, 4, 0.22)';
            ctx.beginPath();
            ctx.ellipse(px, py, 44 + r2 * 30, 15 + r1 * 10, (r1 - 0.25) * 0.6, 0, Math.PI * 2);
            ctx.fill();
          }
          if (r1 > 0.86) {
            // Ancient sunlit mini-pyramid landmark
            const ps = 20 + r2 * 12;
            ctx.fillStyle = '#f59e0b';
            ctx.beginPath();
            ctx.moveTo(px, py - ps);
            ctx.lineTo(px - ps * 0.95, py + ps * 0.55);
            ctx.lineTo(px, py + ps * 0.55);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = '#b45309';
            ctx.beginPath();
            ctx.moveTo(px, py - ps);
            ctx.lineTo(px + ps * 0.95, py + ps * 0.55);
            ctx.lineTo(px, py + ps * 0.55);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = 'rgba(120, 53, 15, 0.55)';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(px, py - ps);
            ctx.lineTo(px + ps * 0.95, py + ps * 0.55);
            ctx.lineTo(px - ps * 0.95, py + ps * 0.55);
            ctx.closePath();
            ctx.stroke();
          } else if (r1 < 0.08) {
            // Sparkling turquoise desert oasis pool + palm tuft
            ctx.fillStyle = '#38bdf8';
            ctx.strokeStyle = '#ca8a04';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.ellipse(px, py, 26, 15, 0.15, 0, Math.PI * 2);
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = 'rgba(224, 242, 254, 0.6)';
            ctx.beginPath();
            ctx.ellipse(px - 6, py - 4, 10, 4, 0.15, 0, Math.PI * 2);
            ctx.fill();
            // Tiny green palm frond cluster next to oasis
            ctx.fillStyle = '#15803d';
            ctx.beginPath();
            ctx.arc(px + 22, py - 10, 7, 0, Math.PI * 2);
            ctx.arc(px + 28, py - 6, 5, 0, Math.PI * 2);
            ctx.fill();
          } else if (r2 > 0.78 && r1 > 0.25 && r1 < 0.7) {
            // Cute desert cactus silhouette
            ctx.fillStyle = '#15803d';
            ctx.beginPath();
            ctx.roundRect(px - 3.5, py - 14, 7, 18, 3);
            ctx.roundRect(px - 10, py - 9, 7, 4, 2);
            ctx.roundRect(px - 10, py - 13, 4, 7, 2);
            ctx.roundRect(px + 3, py - 7, 7, 4, 2);
            ctx.roundRect(px + 6, py - 11, 4, 7, 2);
            ctx.fill();
          } else if (r1 > 0.14 && r1 < 0.24) {
            // Weathered sandstone boulder
            ctx.fillStyle = '#d97706';
            ctx.strokeStyle = '#92400e';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.ellipse(px, py, 12, 8, -0.2, 0, Math.PI * 2);
            ctx.fill(); ctx.stroke();
          }
        } else if (stage.propType === 'inferno') {
          const glow = 0.5 + 0.5 * Math.sin(state.time * 3.2 + r1 * 18);
          // Charred obsidian basalt patches
          if (r1 < 0.45) {
            ctx.fillStyle = 'rgba(15, 5, 10, 0.45)';
            ctx.beginPath();
            ctx.ellipse(px, py, 36 + r2 * 24, 20 + r1 * 12, r2 * 2, 0, Math.PI * 2);
            ctx.fill();
          }
          if (r1 < 0.14) {
            // Glowing molten magma pool
            ctx.fillStyle = `rgba(239, 68, 68, ${0.42 + glow * 0.22})`;
            ctx.beginPath();
            ctx.ellipse(px, py, 28 + r2 * 12, 16 + r1 * 10, r1 * 1.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = `rgba(253, 224, 71, ${0.48 + glow * 0.3})`;
            ctx.beginPath();
            ctx.ellipse(px - 3, py - 2, 13 + r2 * 6, 7 + r1 * 4, r1 * 1.5, 0, Math.PI * 2);
            ctx.fill();
          } else if (r1 > 0.82) {
            // Jagged obsidian volcanic crystal spire
            const cs = 16 + r2 * 12;
            ctx.fillStyle = '#1e1b2e';
            ctx.strokeStyle = '#f97316';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(px, py - cs);
            ctx.lineTo(px + cs * 0.52, py + cs * 0.35);
            ctx.lineTo(px - cs * 0.52, py + cs * 0.35);
            ctx.closePath();
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = '#4c1d95';
            ctx.beginPath();
            ctx.moveTo(px, py - cs);
            ctx.lineTo(px + cs * 0.52, py + cs * 0.35);
            ctx.lineTo(px, py + cs * 0.35);
            ctx.closePath();
            ctx.fill();
          } else if (r2 > 0.62) {
            // Glowing lava fissure crack in obsidian floor
            ctx.strokeStyle = `rgba(249, 115, 22, ${0.35 + glow * 0.35})`;
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(px - 18, py - 6);
            ctx.lineTo(px - 4, py + 4);
            ctx.lineTo(px + 10, py - 5);
            ctx.lineTo(px + 22, py + 6);
            ctx.stroke();
          }
          // Drifting glowing embers
          if (r2 > 0.35) {
            const emberY = py - ((state.time * 24 + r1 * 80) % 55);
            const emberX = px + Math.sin(state.time * 2.5 + r2 * 12) * 10;
            ctx.fillStyle = r1 > 0.5 ? `rgba(253, 224, 71, ${0.5 + glow * 0.45})` : `rgba(251, 146, 60, ${0.5 + glow * 0.45})`;
            ctx.beginPath();
            ctx.arc(emberX, emberY, 1.8 + r1 * 1.8, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (stage.propType === 'moon') {
          const glow = 0.5 + 0.5 * Math.sin(state.time * 2.8 + r1 * 16);
          // Classic lunar impact craters with shaded bowls & sunlit rims
          if (r1 < 0.44) {
            const cr = 18 + r2 * 24;
            ctx.fillStyle = 'rgba(30, 41, 59, 0.42)';
            ctx.beginPath();
            ctx.ellipse(px, py, cr, cr * 0.68, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(203, 213, 225, 0.35)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.ellipse(px, py, cr, cr * 0.68, 0, Math.PI * 0.9, Math.PI * 1.9);
            ctx.stroke();
          }
          if (r1 > 0.85) {
            // Glowing cyan lunar Helium-3 crystal cluster!
            const cs = 13 + r2 * 10;
            ctx.fillStyle = `rgba(56, 189, 248, ${0.55 + glow * 0.35})`;
            ctx.strokeStyle = '#e0f2fe';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(px, py - cs);
            ctx.lineTo(px + cs * 0.45, py + cs * 0.3);
            ctx.lineTo(px - cs * 0.45, py + cs * 0.3);
            ctx.closePath();
            ctx.fill(); ctx.stroke();
          } else if (r1 < 0.08) {
            // Lunar base glowing radar beacon / mini Poland flag!
            ctx.strokeStyle = '#e2e8f0';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(px, py + 8); ctx.lineTo(px, py - 18);
            ctx.stroke();
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(px, py - 18, 14, 5);
            ctx.fillStyle = '#dc143c';
            ctx.fillRect(px, py - 13, 14, 5);
            ctx.fillStyle = `rgba(56, 189, 248, ${0.4 + glow * 0.5})`;
            ctx.beginPath();
            ctx.arc(px, py - 19, 3, 0, Math.PI * 2);
            ctx.fill();
          } else if (r2 > 0.72 && r1 > 0.44 && r1 <= 0.85) {
            // Moon basalt boulder
            ctx.fillStyle = '#64748b';
            ctx.strokeStyle = '#334155';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.ellipse(px, py, 11 + r1 * 5, 7 + r2 * 4, r1, 0, Math.PI * 2);
            ctx.fill(); ctx.stroke();
          }
          // Subtle sparkling moon dust motes
          if (r2 < 0.25) {
            ctx.fillStyle = `rgba(224, 242, 254, ${0.3 + glow * 0.45})`;
            ctx.beginPath();
            ctx.arc(px + 12, py - 10, 1.5 + r1 * 1.4, 0, Math.PI * 2);
            ctx.fill();
          }
        } else {
          // Twinkling stars & mini asteroids
          const tw = 0.5 + 0.5 * Math.sin(state.time * 3 + r1 * 20);
          ctx.fillStyle = r2 > 0.85 ? `rgba(253, 224, 71, ${0.4 + tw * 0.6})` : `rgba(248, 250, 252, ${0.35 + tw * 0.65})`;
          ctx.beginPath();
          ctx.arc(px, py, 1.4 + r1 * 2.1, 0, Math.PI * 2);
          ctx.fill();
          if (r1 > 0.88) {
            ctx.fillStyle = 'rgba(100, 116, 139, 0.35)';
            ctx.beginPath();
            ctx.arc(px + 20, py + 20, 12 + r2 * 10, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }
    ctx.restore();
  }

  function render() {
    if (!state || !ctx) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const sx = state.shake > 0 ? (Math.random() - 0.5) * state.shake : 0;
    const sy = state.shake > 0 ? (Math.random() - 0.5) * state.shake : 0;
    const cx = state.camera.x + sx;
    const cy = state.camera.y + sy;

    renderBackground(w, h, cx, cy);

    ctx.save();
    ctx.translate(w / 2 - cx, h / 2 - cy);

    const cullX = w * 0.62;
    const cullY = h * 0.62;

    // 1. Ground burning zones (pre-rendered radial sprite -> ZERO createRadialGradient per frame!)
    for (const z of state.zones) {
      if (Math.abs(z.x - cx) > cullX + z.radius || Math.abs(z.y - cy) > cullY + z.radius) continue;
      const alpha = typeof z.alpha === 'number' ? z.alpha : Math.min(1, z.life / 0.8);
      ctx.globalAlpha = Math.max(0.15, alpha * 0.68);
      const sp = getZoneSprite(z.evolved);
      ctx.drawImage(sp, z.x - z.radius, z.y - z.radius, z.radius * 2, z.radius * 2);
    }
    ctx.globalAlpha = 1;

    // 2. Co-op Friendship Synergy Tethers (2P line or 3P golden triangle!)
    if (state.players.length >= 2) {
      ctx.save();
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.72)';
      ctx.lineWidth = 4;
      ctx.setLineDash([10, 8]);
      ctx.lineDashOffset = -state.time * 40;
      for (let i = 0; i < state.players.length; i++) {
        const a = state.players[i];
        if (a.downed || a.disconnected) continue;
        for (let j = i + 1; j < state.players.length; j++) {
          const b = state.players[j];
          if (b.downed || b.disconnected) continue;
          if (Math.hypot(a.x - b.x, a.y - b.y) < 240) {
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    }

    // 3. Pickups (XP gems, coins, pierogi, magnet, chest)
    ctx.strokeStyle = '#1a1d26';
    ctx.lineWidth = 1.6;
    for (const pk of state.pickups) {
      if (Math.abs(pk.x - cx) > cullX || Math.abs(pk.y - cy) > cullY) continue;
      if (pk.kind === 'xp') {
        const col = pk.tier === 2 ? '#f43f5e' : (pk.tier === 1 ? '#22c55e' : '#38bdf8');
        const sz = pk.tier === 2 ? 9 : (pk.tier === 1 ? 7.5 : 6);
        const px = pk.x;
        const py = pk.y + Math.sin(state.time * 5 + px) * 2;
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.moveTo(px, py - sz);
        ctx.lineTo(px + sz * 0.78, py);
        ctx.lineTo(px, py + sz);
        ctx.lineTo(px - sz * 0.78, py);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (pk.kind === 'coin') {
        ctx.fillStyle = '#facc15';
        ctx.strokeStyle = '#854d0e';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(pk.x, pk.y, 8, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
        ctx.strokeStyle = '#1a1d26';
        ctx.lineWidth = 1.6;
      } else if (pk.kind === 'heal' || pk.kind === 'magnet' || pk.kind === 'chest') {
        const bob = Math.sin(state.time * 5) * 4;
        if (pk.kind === 'chest') {
          ctx.fillStyle = 'rgba(250, 204, 21, 0.32)';
          ctx.beginPath();
          ctx.arc(pk.x, pk.y, 28 + Math.sin(state.time * 7) * 4, 0, Math.PI * 2);
          ctx.fill();
        } else if (pk.kind === 'heal') {
          const tier = pk.tier || 0;
          if (tier === 3) {
            // Sachertorte: Rainbow / Gold shimmering aura
            ctx.save();
            ctx.fillStyle = `hsla(${(state.time * 120) % 360}, 100%, 70%, 0.35)`;
            ctx.beginPath();
            ctx.arc(pk.x, pk.y + bob, 20 + Math.sin(state.time * 8) * 3, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#facc15';
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.restore();
          } else if (tier === 2) {
            // Roast Chicken: Golden aura
            ctx.save();
            ctx.fillStyle = 'rgba(251, 191, 36, 0.30)';
            ctx.beginPath();
            ctx.arc(pk.x, pk.y + bob, 17 + Math.sin(state.time * 6) * 2.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          } else if (tier === 4) {
            // Vodka: Cyan speed aura
            ctx.save();
            ctx.fillStyle = 'rgba(56, 189, 248, 0.30)';
            ctx.beginPath();
            ctx.arc(pk.x, pk.y + bob, 16 + Math.sin(state.time * 6) * 2.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
        let emoji = '🧲';
        let sz = 24;
        if (pk.kind === 'chest') {
          emoji = '🎁';
          sz = 32;
        } else if (pk.kind === 'heal') {
          const hDef = (Data.HEAL_ITEMS && Data.HEAL_ITEMS[pk.tier || 0]) || { icon: '🥟' };
          emoji = hDef.icon;
          sz = (pk.tier === 2 || pk.tier === 3 || pk.tier === 4) ? 27 : 24;
        }
        const sp = Renderer.getEmojiSprite(emoji, sz);
        ctx.drawImage(sp, pk.x - sp.width / 2, pk.y + bob - sp.height / 2);
      }
    }

    // 4. Enemies (cached offscreen sprites for regular swarm -> 10x faster!)
    for (const e of state.enemies) {
      if (Math.abs(e.x - cx) > cullX + e.radius || Math.abs(e.y - cy) > cullY + e.radius) continue;
      Renderer.drawBall(ctx, e.x, e.y, e.radius, e.type, {
        mood: 'angry',
        lookX: e.lookX || 0,
        lookY: e.lookY || 0,
        time: state.time + e.id * 0.3,
        moving: true,
        hitFlash: e.hitFlash,
        hopFreq: e.isBoss ? 6 : 10,
        cached: !e.isBoss
      });
      // Frozen tint
      if (e.slowTimer > 0) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.35)';
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.radius * 1.05, 0, Math.PI * 2);
        ctx.fill();
      }
      // Boss HP mini-bar above head
      if (e.isBoss) {
        const bw = e.radius * 2.2;
        const pct = Math.max(0, e.hp / e.maxHp);
        ctx.fillStyle = '#1a1d26';
        ctx.fillRect(e.x - bw / 2 - 2, e.y - e.radius * 1.48 - 2, bw + 4, 10);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(e.x - bw / 2, e.y - e.radius * 1.48, bw * pct, 6);
      }
    }

    // 4.5. Enemy Polandball Speech Bubbles (Max 3〜4 visible on screen)
    for (const e of state.enemies) {
      if (!e.speech || e.speechTimer <= 0) continue;
      if (Math.abs(e.x - cx) > cullX + 50 || Math.abs(e.y - cy) > cullY + 50) continue;

      ctx.save();
      const alpha = Math.max(0, Math.min(1, e.speechTimer * 5, (2.4 - e.speechTimer) * 5));
      ctx.globalAlpha = alpha;

      const isBoss = !!e.isBoss;
      ctx.font = isBoss ? '900 12px "M PLUS Rounded 1c", sans-serif' : '800 11px "M PLUS Rounded 1c", sans-serif';
      const text = e.speech;
      const tw = Math.max(38, ctx.measureText(text).width + 16);
      const bh = isBoss ? 23 : 21;
      const bx = e.x - tw / 2;
      const topOffset = isBoss ? (e.radius * 1.48 + bh + 10) : (e.radius + bh + 7);
      const by = e.y - topOffset;

      // Speech bubble body
      ctx.fillStyle = '#fffdf7';
      ctx.strokeStyle = isBoss ? '#b91c1c' : '#1e293b';
      ctx.lineWidth = isBoss ? 2.5 : 2.0;

      ctx.beginPath();
      ctx.roundRect(bx, by, tw, bh, 7);
      ctx.fill();
      ctx.stroke();

      // Tail pointing to ball top
      const tailTop = by + bh - 0.5;
      const tailTipX = e.x;
      const tailTipY = isBoss ? (e.y - e.radius * 1.48 - 4) : (e.y - e.radius - 2);
      ctx.beginPath();
      ctx.moveTo(e.x - 4, tailTop);
      ctx.lineTo(tailTipX, tailTipY);
      ctx.lineTo(e.x + 4, tailTop);
      ctx.closePath();
      ctx.fillStyle = '#fffdf7';
      ctx.fill();
      ctx.stroke();

      // Overwrite tail seam
      ctx.fillStyle = '#fffdf7';
      ctx.fillRect(e.x - 3.5, tailTop - 1.5, 7, 2.5);

      // Text inside bubble
      ctx.fillStyle = isBoss ? '#991b1b' : '#0f172a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, e.x, by + bh / 2 + 0.5);

      ctx.restore();
    }

    // === Vampire Series Special Animations (Cape, Wings, Barrier) ===
    function drawVampireCape(ctx, p, time) {
      if (!p.vampireSet || p.downed) return;
      ctx.save();
      ctx.translate(p.x, p.y);
      const lookAngle = Math.atan2(p.lookY, p.lookX);
      const capeAngle = lookAngle + Math.PI;
      ctx.rotate(capeAngle);

      const flap = Math.sin(time * 7 + p.pid) * 5;
      const flap2 = Math.cos(time * 5 + p.pid) * 4;
      const r = p.radius;

      // 外側の漆黒マント
      ctx.fillStyle = '#0f051d';
      ctx.strokeStyle = '#3b0764';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, -r * 0.55);
      ctx.bezierCurveTo(r * 1.2, -r * 0.9 + flap2, r * 1.6, -r * 0.7 + flap, r * 2.1, -r * 0.4 + flap);
      ctx.lineTo(r * 1.8, 0 + flap);
      ctx.lineTo(r * 2.1, r * 0.4 - flap);
      ctx.bezierCurveTo(r * 1.6, r * 0.7 - flap, r * 1.2, r * 0.9 - flap2, 0, r * 0.55);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // 内側の深紅裏地
      ctx.fillStyle = '#991b1b';
      ctx.beginPath();
      ctx.moveTo(r * 0.2, -r * 0.35);
      ctx.lineTo(r * 1.7, -r * 0.25 + flap);
      ctx.lineTo(r * 1.5, 0 + flap);
      ctx.lineTo(r * 1.7, r * 0.25 - flap);
      ctx.lineTo(r * 0.2, r * 0.35);
      ctx.closePath();
      ctx.fill();

      // ドラキュラの立ち襟
      ctx.fillStyle = '#7f1d1d';
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-r * 0.3, -r * 0.7);
      ctx.lineTo(r * 0.3, -r * 0.5);
      ctx.lineTo(r * 0.3, r * 0.5);
      ctx.lineTo(-r * 0.3, r * 0.7);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.restore();
    }

    function drawSingleBatWing(ctx, dir) {
      ctx.save();
      ctx.scale(dir, 1);
      ctx.fillStyle = 'rgba(74, 4, 78, 0.92)';
      ctx.strokeStyle = '#2e1065';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.quadraticCurveTo(12, -14, 22, -18);
      ctx.quadraticCurveTo(18, -6, 20, 2);
      ctx.quadraticCurveTo(14, 4, 15, 10);
      ctx.quadraticCurveTo(8, 7, 0, 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = 'rgba(217, 70, 239, 0.7)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(20, -17);
      ctx.moveTo(0, 0);
      ctx.lineTo(19, 1);
      ctx.stroke();
      ctx.restore();
    }

    function drawVampireWings(ctx, p, time) {
      if (!p.vampireHelm || p.downed) return;
      const flap = Math.sin(time * 8.5 + p.pid) * 0.35;
      const r = p.radius;

      ctx.save();
      ctx.translate(p.x, p.y - r * 0.3);

      // 左翼
      ctx.save();
      ctx.translate(-r * 0.85, 0);
      ctx.rotate(-0.35 + flap);
      drawSingleBatWing(ctx, -1);
      ctx.restore();

      // 右翼
      ctx.save();
      ctx.translate(r * 0.85, 0);
      ctx.rotate(0.35 - flap);
      drawSingleBatWing(ctx, 1);
      ctx.restore();

      ctx.restore();
    }

    function drawVampireBarrier(ctx, p, time) {
      if (p.vampireBarrierTimer <= 0 || p.downed) return;
      ctx.save();
      const barR = p.radius + 8 + Math.sin(time * 8) * 2;

      const grad = ctx.createRadialGradient(p.x, p.y, p.radius * 0.5, p.x, p.y, barR + 4);
      grad.addColorStop(0, 'rgba(217, 70, 239, 0.08)');
      grad.addColorStop(0.7, 'rgba(192, 38, 211, 0.28)');
      grad.addColorStop(1, 'rgba(162, 28, 175, 0.65)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, barR, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = '#f472b6';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([8, 5]);
      ctx.lineDashOffset = -time * 28;
      ctx.stroke();

      const batSp = Renderer.getEmojiSprite('🦇', 18);
      const hw = batSp.width / 2;
      const hh = batSp.height / 2;
      for (let i = 0; i < 3; i++) {
        const a = time * 3.8 + (i * Math.PI * 2) / 3;
        const bx = p.x + Math.cos(a) * (barR + 3);
        const by = p.y + Math.sin(a) * (barR + 3);
        ctx.drawImage(batSp, bx - hw, by - hh);
      }

      ctx.restore();
    }

    // 5. Players + Orbital Teacups + Revival Rings + Emotes
    for (const p of state.players) {
      if (p.disconnected) continue;
      // Revival ring if downed!
      if (p.downed) {
        ctx.save();
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.45)';
        ctx.lineWidth = 4;
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, 76, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        if (p.reviveProgress > 0) {
          ctx.strokeStyle = '#4ade80';
          ctx.lineWidth = 7;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 76, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p.reviveProgress);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Draw Swiss Cross Holy Aura (med_cross)
      const auraW = p.weapons.find(w => w.id === 'med_cross');
      if (auraW && !p.downed) {
        const stats = getComputedStats(p);
        const ws = getWeaponStats(auraW, stats);
        const auraR = (auraW.evolved ? 116 : 92) * ws.area;
        const pulse = 0.5 + 0.5 * Math.sin(state.time * 5);
        ctx.save();
        ctx.fillStyle = auraW.evolved
          ? `rgba(250, 204, 21, ${0.14 + pulse * 0.08})`
          : `rgba(220, 38, 38, ${0.12 + pulse * 0.07})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, auraR, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = auraW.evolved ? 'rgba(250, 204, 21, 0.78)' : 'rgba(239, 68, 68, 0.65)';
        ctx.lineWidth = auraW.evolved ? 4.5 : 3;
        ctx.setLineDash([12, 8]);
        ctx.lineDashOffset = -state.time * 28;
        ctx.stroke();
        ctx.restore();
      }

      // Draw Legend Ranged-Immunity Shield Barrier Ring!
      if (!p.downed && (p.shop?.rangedCut || 0) >= 1.0) {
        ctx.save();
        const shR = p.radius + 9 + Math.sin(state.time * 5) * 2;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
        ctx.lineWidth = 3;
        ctx.setLineDash([10, 6]);
        ctx.lineDashOffset = state.time * 24;
        ctx.beginPath();
        ctx.arc(p.x, p.y, shR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Draw Orbital Teacups (cached emoji sprites!)
      const teaW = p.weapons.find(w => w.id === 'teacup');
      if (teaW && !p.downed && (teaW.evolved || p.orbitActiveTimer > 0)) {
        const stats = getComputedStats(p);
        const ws = getWeaponStats(teaW, stats);
        // Keep orbit distance close to player so enemies cannot enter inside!
        const orbitR = teaW.evolved ? 78 : 70;
        ctx.strokeStyle = teaW.evolved ? 'rgba(251, 191, 36, 0.48)' : 'rgba(217, 119, 6, 0.28)';
        ctx.lineWidth = Math.round((teaW.evolved ? 9 : 5) * Math.min(2.0, ws.area));
        ctx.beginPath();
        ctx.arc(p.x, p.y, orbitR, 0, Math.PI * 2);
        ctx.stroke();
        if (teaW.evolved) {
          ctx.strokeStyle = 'rgba(254, 240, 138, 0.6)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(p.x, p.y, orbitR * 0.88, 0, Math.PI * 2);
          ctx.stroke();
        }
        // Area scales the cup size itself!
        const cupSize = Math.round((teaW.evolved ? 38 : 30) * Math.min(2.5, Math.max(0.85, ws.area)));
        const teaSp = Renderer.getEmojiSprite(teaW.evolved ? '🫖' : '☕', cupSize);
        const hw = teaSp.width / 2;
        const hh = teaSp.height / 2;
        for (let i = 0; i < ws.count; i++) {
          const a = p.orbitAngle + (i * Math.PI * 2) / ws.count;
          ctx.drawImage(teaSp, p.x + Math.cos(a) * orbitR - hw, p.y + Math.sin(a) * orbitR - hh);
        }
      }

      // Draw Vampire Cape (Behind body)
      drawVampireCape(ctx, p, state.time);

      const moving = state.mode === 'coop_guest' ? p.moving : Math.hypot(p.vx, p.vy) > 10;
      const mood = p.downed ? 'dead' : (p.hitFlash > 0.2 ? 'hurt' : (p.dashTime > 0 ? 'dash' : 'normal'));
      Renderer.drawBall(ctx, p.x, p.y, p.radius, p.charId, {
        mood,
        lookX: p.lookX,
        lookY: p.lookY,
        time: state.time + p.pid * 1.1,
        moving,
        hitFlash: p.hitFlash,
        ghost: p.downed,
        label: state.players.length >= 2 ? `${p.pid + 1}P` : null,
        labelColor: PLAYER_COLORS[p.pid] || '#fde047'
      });

      // Draw Vampire Bat Wings (Head sides) & Bat Invulnerability Barrier
      drawVampireWings(ctx, p, state.time);
      drawVampireBarrier(ctx, p, state.time);

      // Special visual effects: Speed Boost (Vodka) & Invulnerability Barrier (Sachertorte)
      if ((p.speedBoostTimer > 0 || p.speedBoostActive) && !p.downed) {
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.5;
        ctx.setLineDash([7, 4]);
        ctx.lineDashOffset = -state.time * 24;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius + 6 + Math.sin(state.time * 10) * 1.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if ((p.invuln > 0.3 || p.invulnActive) && !p.downed) {
        ctx.save();
        ctx.strokeStyle = (p.invuln > 1.2 || p.invulnActive) ? '#facc15' : 'rgba(255, 255, 255, 0.75)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius + 5 + Math.sin(state.time * 9) * 2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Under-ball mini HP bar
      if (!p.downed) {
        const bw = 42;
        const pct = Math.max(0, Math.min(1, p.hp / p.maxHp));
        ctx.fillStyle = '#1a1d26';
        ctx.fillRect(p.x - bw / 2 - 1, p.y + p.radius + 7, bw + 2, 7);
        ctx.fillStyle = pct > 0.4 ? '#22c55e' : (pct > 0.2 ? '#facc15' : '#ef4444');
        ctx.fillRect(p.x - bw / 2, p.y + p.radius + 8, bw * pct, 5);
      }

      // Speech Bubble Emote!
      if (p.emote) {
        ctx.save();
        ctx.font = '900 13px "M PLUS Rounded 1c", sans-serif';
        const tw = Math.max(48, ctx.measureText(p.emote).width + 18);
        const bh = 25;
        const bx = p.x - tw / 2;
        const by = p.y - p.radius - bh - 10;
        ctx.fillStyle = '#fffdf7';
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw, bh, 8);
        ctx.fill(); ctx.stroke();

        // Down-pointing comic tail
        const tailTop = by + bh - 0.5;
        const tailTipX = p.x;
        const tailTipY = p.y - p.radius - 2;
        ctx.beginPath();
        ctx.moveTo(p.x - 5, tailTop);
        ctx.lineTo(tailTipX, tailTipY);
        ctx.lineTo(p.x + 5, tailTop);
        ctx.closePath();
        ctx.fillStyle = '#fffdf7';
        ctx.fill(); ctx.stroke();
        ctx.fillRect(p.x - 4, tailTop - 1.5, 8, 2.5);

        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(p.emote, p.x, by + bh / 2 + 0.5);
        ctx.restore();
      }
    }

    // 6. Slashes, Novas, Beams, Chain Lightning
    for (const sl of state.slashes) {
      if (Math.abs(sl.x - cx) > cullX + sl.radius || Math.abs(sl.y - cy) > cullY + sl.radius) continue;
      const a = Math.max(0, sl.life / sl.maxLife);
      ctx.save();
      ctx.translate(sl.x, sl.y);
      ctx.rotate(sl.angle);
      ctx.globalAlpha = a;
      ctx.strokeStyle = sl.evolved ? '#f472b6' : '#f8fafc';
      ctx.lineWidth = sl.evolved ? 14 : 9;
      ctx.beginPath();
      ctx.arc(-sl.radius * 0.25, 0, sl.radius * 0.8, -1.1, 1.1);
      ctx.stroke();
      ctx.strokeStyle = sl.evolved ? '#fde047' : '#ef4444';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.restore();
    }

    for (const n of state.novas) {
      if (Math.abs(n.x - cx) > cullX + n.radius + 20 || Math.abs(n.y - cy) > cullY + n.radius + 20) continue;
      const a = Math.max(0, n.life / n.maxLife);
      if (n.isRoar) {
        // EPIC Himalayan Roar / Everest Avalanche multi-layered sonic & ice shockwave!
        ctx.save();
        ctx.translate(n.x, n.y);
        const r = n.radius;
        // 1. Translucent sonic dome fill
        ctx.globalAlpha = a * (n.evolved ? 0.30 : 0.22);
        ctx.fillStyle = n.evolved ? '#38bdf8' : '#7dd3fc';
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();

        // 2. Jagged radial sonic blast spikes (12 rays!)
        const spikes = n.evolved ? 12 : 10;
        const spinOff = (1 - a) * (n.evolved ? 0.9 : 0.45);
        ctx.globalAlpha = a * 0.92;
        ctx.strokeStyle = n.evolved ? '#e0f2fe' : '#fef08a';
        ctx.lineWidth = n.evolved ? 4.5 : 3.5;
        ctx.beginPath();
        for (let k = 0; k < spikes; k++) {
          const ang = (k * Math.PI * 2) / spikes + spinOff;
          const rIn = r * 0.52;
          const rOut = r * (k % 2 === 0 ? 1.12 : 0.96);
          ctx.moveTo(Math.cos(ang) * rIn, Math.sin(ang) * rIn);
          ctx.lineTo(Math.cos(ang) * rOut, Math.sin(ang) * rOut);
        }
        ctx.stroke();

        // 3. Triple concentric shockwave rings (outer crisp edge + main glow + inner echo)
        ctx.strokeStyle = n.evolved ? '#0284c7' : '#0ea5e9';
        ctx.lineWidth = n.evolved ? 12 : 8;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = n.evolved ? 4.5 : 3;
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.97, 0, Math.PI * 2);
        ctx.stroke();

        ctx.globalAlpha = a * 0.65;
        ctx.strokeStyle = n.evolved ? '#67e8f9' : '#bae6fd';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
        ctx.stroke();

        // 4. Evolved Everest Avalanche: Rotating 6-point Frost Star & Diamond Ice Shards!
        if (n.evolved) {
          ctx.globalAlpha = a * 0.9;
          ctx.strokeStyle = '#bae6fd';
          ctx.lineWidth = 3;
          ctx.beginPath();
          for (let k = 0; k < 6; k++) {
            const ang = (k * Math.PI) / 3 - spinOff * 1.3;
            const angNext = ((k + 2) * Math.PI) / 3 - spinOff * 1.3;
            ctx.moveTo(Math.cos(ang) * r * 0.86, Math.sin(ang) * r * 0.86);
            ctx.lineTo(Math.cos(angNext) * r * 0.86, Math.sin(angNext) * r * 0.86);
          }
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          for (let k = 0; k < 8; k++) {
            const ang = (k * Math.PI) / 4 + spinOff * 1.6;
            const sx = Math.cos(ang) * r * 1.02;
            const sy = Math.sin(ang) * r * 1.02;
            ctx.beginPath();
            ctx.moveTo(sx, sy - 7);
            ctx.lineTo(sx + 5, sy);
            ctx.lineTo(sx, sy + 7);
            ctx.lineTo(sx - 5, sy);
            ctx.closePath();
            ctx.fill();
          }
        }
        ctx.restore();
      } else {
        ctx.globalAlpha = a * 0.85;
        ctx.strokeStyle = n.isBlast ? (n.evolved ? '#fb923c' : '#facc15') : (n.evolved ? '#38bdf8' : '#e0f2fe');
        ctx.lineWidth = n.evolved ? 10 : 6;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.stroke();
        if (n.isBlast) {
          ctx.fillStyle = 'rgba(251, 146, 60, 0.28)';
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;

    for (const b of state.beams) {
      if (Math.abs(b.x - cx) > cullX + b.radius || Math.abs(b.y - cy) > cullY + 200) continue;
      const a = Math.max(0, b.life / b.maxLife);
      ctx.globalAlpha = a;
      const bw = b.evolved ? 38 : 18;
      ctx.fillStyle = b.evolved ? '#38bdf8' : '#67e8f9';
      ctx.fillRect(b.x - bw / 2, b.y - 600, bw, 600);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(b.x - bw * 0.22, b.y - 600, bw * 0.44, 600);
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * a, 0, Math.PI * 2);
      ctx.fillStyle = b.evolved ? 'rgba(56,189,248,0.4)' : 'rgba(165,243,252,0.45)';
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Mjolnir Chain Lightning Arcs!
    for (const ch of state.chains) {
      if (!ch.pts || ch.pts.length < 2) continue;
      const a = Math.max(0, ch.life / ch.maxLife);
      ctx.globalAlpha = a;
      ctx.strokeStyle = ch.evolved ? '#facc15' : '#38bdf8';
      ctx.lineWidth = ch.evolved ? 7 : 5;
      ctx.beginPath();
      ctx.moveTo(ch.pts[0][0], ch.pts[0][1]);
      for (let i = 1; i < ch.pts.length; i++) {
        const mx = (ch.pts[i - 1][0] + ch.pts[i][0]) * 0.5 + (Math.random() - 0.5) * 18;
        const my = (ch.pts[i - 1][1] + ch.pts[i][1]) * 0.5 + (Math.random() - 0.5) * 18;
        ctx.lineTo(mx, my);
        ctx.lineTo(ch.pts[i][0], ch.pts[i][1]);
      }
      ctx.stroke();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 7. Player Projectiles (cached emoji drawImage -> ZERO text rasterization per frame!)
    for (const pr of state.projectiles) {
      if (pr.kind === 'hoe_fissure') {
        const minX = Math.min(pr.startX, pr.x);
        const maxX = Math.max(pr.startX, pr.x);
        const minY = Math.min(pr.startY, pr.y);
        const maxY = Math.max(pr.startY, pr.y);
        if (maxX < cx - cullX - 60 || minX > cx + cullX + 60 || maxY < cy - cullY - 60 || minY > cy + cullY + 60) continue;

        ctx.save();
        const alpha = Math.max(0, Math.min(1, pr.life / (pr.maxLife * 0.28)));
        ctx.globalAlpha = alpha;

        // 1. Outer cracked fissure glow / ground shadow
        ctx.strokeStyle = pr.evolved ? 'rgba(234, 179, 8, 0.85)' : '#451a03';
        ctx.lineWidth = pr.evolved ? 12 : 9;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(pr.nodes[0].x, pr.nodes[0].y);
        for (let k = 1; k < pr.nodes.length; k++) {
          ctx.lineTo(pr.nodes[k].x, pr.nodes[k].y);
        }
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        // 2. Inner deep earth fissure
        ctx.strokeStyle = pr.evolved ? '#fef08a' : '#1c1917';
        ctx.lineWidth = pr.evolved ? 5.5 : 4;
        ctx.beginPath();
        ctx.moveTo(pr.nodes[0].x, pr.nodes[0].y);
        for (let k = 1; k < pr.nodes.length; k++) {
          ctx.lineTo(pr.nodes[k].x, pr.nodes[k].y);
        }
        ctx.lineTo(pr.x, pr.y);
        ctx.stroke();

        // 3. Erupting rock shards / golden crystals along crack nodes
        for (let k = 1; k < pr.nodes.length; k++) {
          const nd = pr.nodes[k];
          const spikeH = (k % 2 === 0 ? 12 : 9) * (pr.evolved ? 1.4 : 1.0);
          ctx.fillStyle = pr.evolved ? '#facc15' : '#78350f';
          ctx.strokeStyle = '#1a1d26';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(nd.x - 6, nd.y);
          ctx.lineTo(nd.x, nd.y - spikeH);
          ctx.lineTo(nd.x + 6, nd.y);
          ctx.closePath();
          ctx.fill(); ctx.stroke();

          if (pr.evolved && k % 2 === 1) {
            ctx.fillStyle = '#fef08a';
            ctx.beginPath();
            ctx.arc(nd.x, nd.y - spikeH - 3, 3.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // 4. Hoe strike animation at start point during first 0.22s
        if (pr.maxLife - pr.life < 0.22) {
          const hoeProgress = (pr.maxLife - pr.life) / 0.22;
          const swingAngle = pr.angle - 0.95 + hoeProgress * 0.95;
          const sx = pr.nodes[0].x;
          const sy = pr.nodes[0].y;
          ctx.save();
          ctx.translate(sx, sy);
          ctx.rotate(swingAngle);
          // Wooden handle
          ctx.strokeStyle = '#92400e';
          ctx.lineWidth = 4;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(-20, 0);
          ctx.lineTo(16, 0);
          ctx.stroke();
          // Hoe blade
          ctx.fillStyle = pr.evolved ? '#fde047' : '#94a3b8';
          ctx.strokeStyle = '#1a1d26';
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.moveTo(14, -9);
          ctx.lineTo(21, -9);
          ctx.lineTo(23, 11);
          ctx.lineTo(13, 11);
          ctx.closePath();
          ctx.fill(); ctx.stroke();
          ctx.restore();
        }

        ctx.restore();
        continue;
      }

      if (Math.abs(pr.x - cx) > cullX + 40 || Math.abs(pr.y - cy) > cullY + 40) continue;
      ctx.save();
      ctx.translate(pr.x, pr.y);
      if (pr.kind === 'plunger') {
        if (pr.evolved) {
          ctx.strokeStyle = 'rgba(192, 132, 252, 0.65)';
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.arc(0, 0, pr.radius * 1.4, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.rotate(pr.spin || 0);
        const sp = Renderer.getEmojiSprite(pr.evolved ? '🌌' : '🪠', 36);
        const d = pr.radius * 2.25;
        ctx.drawImage(sp, -d / 2, -d / 2, d, d);
      } else if (pr.kind === 'baguette') {
        ctx.rotate(pr.spin || 0);
        const sp = Renderer.getEmojiSprite('🥖', 36);
        const d = pr.radius * 2.3;
        ctx.drawImage(sp, -d / 2, -d / 2, d, d);
      } else if (pr.kind === 'pizza') {
        if (pr.evolved) {
          ctx.strokeStyle = 'rgba(249, 115, 22, 0.8)';
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.arc(0, 0, pr.radius * 1.25, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.rotate(pr.spin || 0);
        const sp = Renderer.getEmojiSprite('🍕', 38);
        const d = pr.radius * 2.3;
        ctx.drawImage(sp, -d / 2, -d / 2, d, d);
      } else if (pr.kind === 'merlion') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        ctx.strokeStyle = pr.evolved ? '#0284c7' : '#06b6d4';
        ctx.lineWidth = pr.evolved ? 12 : 9;
        ctx.beginPath();
        ctx.arc(-pr.radius * 0.35, 0, pr.radius * 1.1, -1.05, 1.05);
        ctx.stroke();
        ctx.strokeStyle = '#e0f2fe';
        ctx.lineWidth = 4;
        ctx.stroke();
      } else if (pr.kind === 'missile') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a + Math.PI / 4);
        const sp = Renderer.getEmojiSprite(pr.evolved ? '🔥' : '🚀', 34);
        const d = pr.radius * 2.5;
        ctx.drawImage(sp, -d / 2, -d / 2, d, d);
      } else if (pr.kind === 'bratwurst') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        ctx.fillStyle = pr.evolved ? '#fde047' : '#ea580c';
        ctx.strokeStyle = '#1a1d26';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(-pr.radius * 1.4, -pr.radius * 0.55, pr.radius * 2.8, pr.radius * 1.1, 6);
        ctx.fill(); ctx.stroke();
      } else if (pr.kind === 'pilum') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        if (pr.evolved) {
          ctx.save();
          ctx.shadowColor = '#fde047';
          ctx.shadowBlur = pr.isHeavyPhalanx ? 12 : 8;
          ctx.strokeStyle = '#facc15';
          ctx.lineWidth = pr.isHeavyPhalanx ? 5.5 : 4.2;
          ctx.beginPath();
          ctx.moveTo(pr.isHeavyPhalanx ? -26 : -18, 0);
          ctx.lineTo(pr.isHeavyPhalanx ? 24 : 18, 0);
          ctx.stroke();
          // Roman imperial crimson spearhead with gold highlight
          ctx.fillStyle = '#dc2626';
          ctx.beginPath();
          ctx.moveTo(pr.isHeavyPhalanx ? 32 : 25, 0);
          ctx.lineTo(pr.isHeavyPhalanx ? 18 : 14, pr.isHeavyPhalanx ? -7 : -5);
          ctx.lineTo(pr.isHeavyPhalanx ? 18 : 14, pr.isHeavyPhalanx ? 7 : 5);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = '#fef08a';
          ctx.beginPath();
          ctx.moveTo(pr.isHeavyPhalanx ? 32 : 25, 0);
          ctx.lineTo(pr.isHeavyPhalanx ? 22 : 17, pr.isHeavyPhalanx ? -3 : -2.5);
          ctx.lineTo(pr.isHeavyPhalanx ? 22 : 17, pr.isHeavyPhalanx ? 3 : 2.5);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        } else {
          ctx.strokeStyle = '#b91c1c';
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.moveTo(-16, 0); ctx.lineTo(16, 0);
          ctx.stroke();
          ctx.fillStyle = '#f1f5f9';
          ctx.strokeStyle = '#1e293b';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(22, 0); ctx.lineTo(12, -5); ctx.lineTo(12, 5);
          ctx.closePath();
          ctx.fill(); ctx.stroke();
        }
      } else if (pr.kind === 'matador') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        // Crimson muleta cape arc ribbon
        ctx.strokeStyle = pr.evolved ? 'rgba(250, 204, 21, 0.85)' : 'rgba(225, 29, 72, 0.78)';
        ctx.lineWidth = pr.evolved ? 7 : 5;
        ctx.beginPath();
        ctx.arc(-pr.radius * 0.25, 0, pr.radius * 1.05, -0.95, 0.95);
        ctx.stroke();
        // Sleek silver/gold matador saber blade
        ctx.fillStyle = pr.evolved ? '#fde047' : '#f8fafc';
        ctx.strokeStyle = '#1a1d26';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pr.radius * 1.45, 0);
        ctx.lineTo(-pr.radius * 0.55, -pr.radius * 0.28);
        ctx.lineTo(-pr.radius * 0.85, 0);
        ctx.lineTo(-pr.radius * 0.55, pr.radius * 0.28);
        ctx.closePath();
        ctx.fill(); ctx.stroke();
        // Crimson rose guard at hilt
        ctx.fillStyle = '#e11d48';
        ctx.beginPath();
        ctx.arc(-pr.radius * 0.45, 0, pr.radius * 0.34, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
      } else if (pr.kind === 'caravel') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        // Fiery cannonball wake / golden sea ring when evolved
        ctx.fillStyle = pr.evolved ? 'rgba(56, 189, 248, 0.55)' : 'rgba(249, 115, 22, 0.55)';
        ctx.beginPath();
        ctx.moveTo(-pr.radius * 1.9, 0);
        ctx.lineTo(-pr.radius * 0.3, -pr.radius * 0.75);
        ctx.lineTo(-pr.radius * 0.3, pr.radius * 0.75);
        ctx.closePath();
        ctx.fill();
        // Heavy cannonball (dark iron -> golden armada ball when evolved)
        ctx.fillStyle = pr.evolved ? '#facc15' : '#1e293b';
        ctx.strokeStyle = '#1a1d26';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(0, 0, pr.radius * 0.92, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
        // Specular highlight
        ctx.fillStyle = pr.evolved ? '#fef9c3' : '#94a3b8';
        ctx.beginPath();
        ctx.arc(-pr.radius * 0.28, -pr.radius * 0.28, pr.radius * 0.25, 0, Math.PI * 2);
        ctx.fill();
      } else if (pr.kind === 'puukko') {
        const a = typeof pr.angle === 'number' ? pr.angle : Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        // Frost glow trail
        ctx.fillStyle = pr.evolved ? 'rgba(56, 189, 248, 0.6)' : 'rgba(224, 242, 254, 0.45)';
        ctx.beginPath();
        ctx.moveTo(-pr.radius * 2.2, 0);
        ctx.lineTo(-pr.radius * 0.4, -pr.radius * 0.5);
        ctx.lineTo(-pr.radius * 0.4, pr.radius * 0.5);
        ctx.closePath();
        ctx.fill();

        // Puukko steel knife blade
        ctx.fillStyle = pr.evolved ? '#bae6fd' : '#f1f5f9';
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(pr.radius * 1.5, 0);
        ctx.lineTo(-pr.radius * 0.2, -pr.radius * 0.4);
        ctx.lineTo(-pr.radius * 0.2, pr.radius * 0.25);
        ctx.closePath();
        ctx.fill(); ctx.stroke();

        // Birch wooden handle
        ctx.fillStyle = '#b45309';
        ctx.beginPath();
        ctx.roundRect(-pr.radius * 1.2, -pr.radius * 0.32, pr.radius * 1.0, pr.radius * 0.64, 2);
        ctx.fill(); ctx.stroke();

      } else if (pr.kind === 'maracas_pulse') {
        const a = Math.atan2(pr.vy, pr.vx);
        ctx.rotate(a);
        // Festive soundwave / fiery spark
        ctx.fillStyle = pr.evolved ? 'rgba(250, 204, 21, 0.5)' : 'rgba(249, 115, 22, 0.4)';
        ctx.beginPath();
        ctx.arc(0, 0, pr.radius * 1.35, 0, Math.PI * 2);
        ctx.fill();

        // Maraca oval head (red/green festive stripes)
        ctx.fillStyle = pr.evolved ? '#facc15' : '#ef4444';
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.ellipse(pr.radius * 0.35, 0, pr.radius * 0.75, pr.radius * 0.55, 0, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();

        // Handle
        ctx.fillStyle = '#78350f';
        ctx.beginPath();
        ctx.roundRect(-pr.radius * 1.1, -pr.radius * 0.2, pr.radius * 0.85, pr.radius * 0.4, 2);
        ctx.fill(); ctx.stroke();

        // Musical note / star spark
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(pr.radius * 0.35, 0, pr.radius * 0.22, 0, Math.PI * 2);
        ctx.fill();

      } else if (pr.kind === 'hockey_puck') {
        ctx.rotate(pr.spin || 0);
        // Frost fire trail
        ctx.fillStyle = pr.evolved ? 'rgba(250, 204, 21, 0.4)' : 'rgba(148, 163, 184, 0.3)';
        ctx.beginPath();
        ctx.arc(0, 0, pr.radius * 1.25, 0, Math.PI * 2);
        ctx.fill();

        // Thick vulcanized rubber hockey puck
        ctx.fillStyle = pr.evolved ? '#f59e0b' : '#0f172a';
        ctx.strokeStyle = pr.evolved ? '#fde047' : '#334155';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(0, 0, pr.radius * 0.9, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();

        // Canadian red maple leaf or white ring in center
        ctx.fillStyle = pr.evolved ? '#ffffff' : '#d80027';
        ctx.beginPath();
        ctx.arc(0, 0, pr.radius * 0.35, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 8. Enemy Bullets
    ctx.strokeStyle = '#1a1d26';
    ctx.lineWidth = 2;
    for (const b of state.enemyBullets) {
      if (Math.abs(b.x - cx) > cullX || Math.abs(b.y - cy) > cullY) continue;
      ctx.fillStyle = b.color || '#ef4444';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    }

    // 9. Particles (no per-particle save/restore!)
    for (const pt of state.particles) {
      if (Math.abs(pt.x - cx) > cullX || Math.abs(pt.y - cy) > cullY) continue;
      ctx.globalAlpha = Math.max(0, pt.life / pt.maxLife);
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // 10. Floating Damage / Status Texts
    ctx.textAlign = 'center';
    ctx.strokeStyle = '#1a1d26';
    ctx.lineWidth = 3;
    for (const t of state.texts) {
      if (Math.abs(t.x - cx) > cullX || Math.abs(t.y - cy) > cullY) continue;
      ctx.globalAlpha = Math.max(0, Math.min(1, t.life / (t.maxLife * 0.6)));
      ctx.font = t.big ? '900 18px "M PLUS Rounded 1c", sans-serif' : '800 14px "M PLUS Rounded 1c", sans-serif';
      ctx.strokeText(t.text, t.x, t.y);
      ctx.fillStyle = t.color;
      ctx.fillText(t.text, t.x, t.y);
    }
    ctx.globalAlpha = 1;

    ctx.restore();

    // 11. Off-screen Indicators (Teammates in 2P/3P Co-op + Boss Chest!)
    renderOffscreenIndicators(w, h, cx, cy);
  }

  function renderOffscreenIndicators(w, h, cx, cy) {
    const pad = 42;
    const targets = [];

    if (state.players.length >= 2) {
      for (const partner of state.players) {
        if (partner.pid === state.myPid || partner.disconnected) continue;
        targets.push({
          x: partner.x, y: partner.y,
          color: partner.downed ? '#ef4444' : (PLAYER_COLORS[partner.pid] || '#38bdf8'),
          label: partner.downed ? '🆘 蘇生!' : `${partner.pid + 1}P`
        });
      }
    }
    for (const pk of state.pickups) {
      if (pk.kind === 'chest') {
        targets.push({ x: pk.x, y: pk.y, color: '#facc15', label: '🎁' });
      }
    }

    for (const t of targets) {
      const sx = w / 2 + (t.x - cx);
      const sy = h / 2 + (t.y - cy);
      if (sx > 24 && sx < w - 24 && sy > 24 && sy < h - 24) continue;
      const a = Math.atan2(sy - h / 2, sx - w / 2);
      const ex = Math.max(pad, Math.min(w - pad, w / 2 + Math.cos(a) * (w / 2 - pad)));
      const ey = Math.max(pad + 45, Math.min(h - pad, h / 2 + Math.sin(a) * (h / 2 - pad)));

      ctx.save();
      ctx.translate(ex, ey);
      ctx.fillStyle = t.color;
      ctx.strokeStyle = '#1a1d26';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, 18, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#1a1d26';
      ctx.font = '900 11px "M PLUS Rounded 1c", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(t.label, 0, 1);
      ctx.restore();
    }
  }

  return {
    init,
    start,
    stop,
    setPaused,
    setLocalInput,
    triggerDash,
    sendEmote,
    triggerPlayerAutoSpeech,
    getMyCharId,
    pickLocalUpgrade,
    closeBossChest,
    continueEndless,
    handleNetMessage,
    handlePeerDisconnected,
    getMyPid: () => (state ? (state.myPid || 0) : 0),
    isRunning: () => !!(state && state.running)
  };
})();
