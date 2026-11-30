// Persistent Meta-Progression Storage (localStorage with safe fallback)
window.PBStorage = (() => {
  const KEY = 'polandball_survivors_save_v1';

  const DEFAULT_SAVE = {
    coins: 0,
    totalKills: 0,
    totalRuns: 0,
    unlockedChars: ['poland', 'japan', 'usa', 'uk', 'france', 'germany', 'italy', 'russia', 'spain'],
    shop: {
      might: 0,
      maxHp: 0,
      speed: 0,
      cooldown: 0,
      magnet: 0,
      armor: 0,
      greed: 0,
      revive: 0
    },
    gearOwned: [],
    gearPlus: {},
    equipped: {
      head: null,
      body: null,
      shield: null,
      weapon: null
    },
    gachaPulls: 0,
    gachaPity: 0,
    achievements: {},
    codex: {
      weapons: {},
      evolved: {},
      enemies: {}
    },
    redeemedCodes: [],
    bestTime: {},
    settings: {
      muted: false,
      bgm: true
    },
    daily: {
      lastLoginDate: '',
      loginStreak: 0,
      loginClaimedDate: '',
      missionDate: '',
      missions: {
        play: { progress: 0, target: 1, claimed: false, reward: 1500, title: 'ゲームを1回プレイする', icon: '🎮' },
        kill: { progress: 0, target: 250, claimed: false, reward: 1500, title: '敵を合計250体撃破する', icon: '👾' },
        evolve: { progress: 0, target: 1, claimed: false, reward: 1500, title: '武器を1回進化させる', icon: '⭐' }
      }
    }
  };

  let state = null;

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) {
        state = JSON.parse(JSON.stringify(DEFAULT_SAVE));
      } else {
        const parsed = JSON.parse(raw);
        state = {
          ...JSON.parse(JSON.stringify(DEFAULT_SAVE)),
          ...parsed,
          shop: { ...DEFAULT_SAVE.shop, ...(parsed.shop || {}) },
          gearOwned: Array.isArray(parsed.gearOwned) ? [...parsed.gearOwned] : [],
          gearPlus: { ...(parsed.gearPlus || {}) },
          equipped: { ...DEFAULT_SAVE.equipped, ...(parsed.equipped || {}) },
          gachaPulls: Number(parsed.gachaPulls || 0),
          gachaPity: Number(parsed.gachaPity || 0),
          achievements: { ...(parsed.achievements || {}) },
          codex: {
            weapons: { ...(parsed.codex?.weapons || {}) },
            evolved: { ...(parsed.codex?.evolved || {}) },
            enemies: { ...(parsed.codex?.enemies || {}) }
          },
          redeemedCodes: Array.isArray(parsed.redeemedCodes) ? [...parsed.redeemedCodes] : [],
          bestTime: { ...(parsed.bestTime || {}) },
          settings: { ...DEFAULT_SAVE.settings, ...(parsed.settings || {}) },
          daily: {
            ...JSON.parse(JSON.stringify(DEFAULT_SAVE.daily)),
            ...(parsed.daily || {}),
            missions: {
              ...JSON.parse(JSON.stringify(DEFAULT_SAVE.daily.missions)),
              ...(parsed.daily?.missions || {})
            }
          }
        };
      }
    } catch {
      state = JSON.parse(JSON.stringify(DEFAULT_SAVE));
    }
    // Automatically ensure all free starter characters (including newly added ones!) are unlocked
    if (window.PBData && Array.isArray(window.PBData.CHARACTERS)) {
      for (const ch of window.PBData.CHARACTERS) {
        if (ch.unlockCost === 0 && !state.unlockedChars.includes(ch.id)) {
          state.unlockedChars.push(ch.id);
        }
      }
    }
    return state;
  }

  function save() {
    if (!state) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota / sandbox errors
    }
  }

  function get() {
    if (!state) load();
    return state;
  }

  function addCoins(amount) {
    const s = get();
    s.coins = Math.max(0, Math.floor(s.coins + amount));
    save();
    return s.coins;
  }

  function buyUpgrade(id) {
    const s = get();
    const def = window.PBData.SHOP_UPGRADES.find(u => u.id === id);
    if (!def) return false;
    const cur = s.shop[id] || 0;
    if (cur >= def.maxLevel) return false;
    const cost = def.baseCost + cur * def.costStep;
    if (s.coins < cost) return false;
    s.coins -= cost;
    s.shop[id] = cur + 1;
    save();
    return true;
  }

  function unlockCharacter(charId) {
    const s = get();
    if (s.unlockedChars.includes(charId)) return true;
    const def = window.PBData.CHARACTERS.find(c => c.id === charId);
    if (!def) return false;
    if (s.coins < def.unlockCost) return false;
    s.coins -= def.unlockCost;
    s.unlockedChars.push(charId);
    unlockAchievement('unlock_char');
    save();
    return true;
  }

  function unlockAchievement(id) {
    const s = get();
    if (s.achievements[id]) return null;
    const def = window.PBData.ACHIEVEMENTS.find(a => a.id === id);
    if (!def) return null;
    s.achievements[id] = Date.now();
    s.coins += def.reward;
    save();
    return def;
  }

  function recordEnemyKill(enemyId) {
    const s = get();
    s.codex.enemies[enemyId] = (s.codex.enemies[enemyId] || 0) + 1;
  }

  function recordWeaponSeen(weaponId, evolved = false) {
    const s = get();
    s.codex.weapons[weaponId] = true;
    if (evolved) s.codex.evolved[weaponId] = true;
  }

  function getEffectiveGearStats(def, plus = 0) {
    const p = Math.max(0, Math.floor(plus || 0));
    const base = def?.stats || {};
    const out = {};
    const mult = 1 + p * 0.12; // +12% stat boost per +1 duplicate!
    for (const [k, v] of Object.entries(base)) {
      if (p === 0) {
        out[k] = v;
      } else if (k === 'maxHpFlat') {
        out[k] = Math.max(v + p * 2, Math.round(v * mult));
      } else if (k === 'rangedCut') {
        out[k] = v >= 1.0 ? 1.0 : Math.min(0.95, Number((v + p * 0.03).toFixed(2)));
      } else if (k === 'armorFlat') {
        out[k] = v + Math.floor(p / 2);
      } else if (k === 'amountFlat') {
        out[k] = v + Math.floor(p / 5);
      } else if (k === 'revives') {
        out[k] = v;
      } else if (k === 'cooldownMult') {
        out[k] = Math.max(-0.35, Number((v * mult).toFixed(3)));
      } else {
        out[k] = Number((v * mult).toFixed(3));
      }
    }
    return out;
  }

  function getGearBonuses() {
    const s = get();
    const items = window.PBData?.GEAR_ITEMS || [];
    const out = {
      mightMult: 0,
      maxHpFlat: 0,
      speedMult: 0,
      cooldownMult: 0,
      magnetMult: 0,
      armorFlat: 0,
      areaBonus: 0,
      amountFlat: 0,
      regenFlat: 0,
      critBonus: 0,
      xpBonus: 0,
      rangedCut: 0,
      revives: 0,
      projSpeedMult: 0,
      knockbackBonus: 0
    };
    for (const slot of ['head', 'body', 'shield', 'weapon']) {
      const gid = s.equipped?.[slot];
      if (!gid) continue;
      const def = items.find(it => it.id === gid);
      if (!def) continue;
      const eff = getEffectiveGearStats(def, s.gearPlus?.[gid] || 0);
      for (const [k, v] of Object.entries(eff)) {
        if (typeof out[k] === 'number') out[k] += v;
      }
    }
    out.rangedCut = Math.min(1.0, out.rangedCut);

    // ヴァンパイアシリーズ特殊効果フラグ＆セット効果
    out.vampireSword = s.equipped?.weapon === 'weapon_special_vampire_sword';
    out.vampireHelm = s.equipped?.head === 'head_special_vampire_helm';
    out.vampireArmor = s.equipped?.body === 'body_special_vampire_armor';
    out.vampireShield = s.equipped?.shield === 'shield_special_vampire_shield';
    out.vampireSet = !!(out.vampireSword && out.vampireHelm && out.vampireArmor && out.vampireShield);

    return out;
  }

  function equipGear(gearId) {
    const s = get();
    const def = (window.PBData?.GEAR_ITEMS || []).find(it => it.id === gearId);
    if (!def || !s.gearOwned.includes(gearId)) return false;
    s.equipped[def.slot] = gearId;
    save();
    return true;
  }

  function unequipSlot(slot) {
    const s = get();
    if (!s.equipped || !(slot in s.equipped)) return false;
    s.equipped[slot] = null;
    save();
    return true;
  }

  function autoEquipBest() {
    const s = get();
    const items = window.PBData?.GEAR_ITEMS || [];
    const rarities = window.PBData?.GEAR_RARITIES || {};
    let changed = false;
    for (const slot of ['head', 'body', 'shield', 'weapon']) {
      const ownedForSlot = items.filter(it => it.slot === slot && s.gearOwned.includes(it.id));
      if (ownedForSlot.length === 0) continue;
      ownedForSlot.sort((a, b) => {
        const rankDiff = (rarities[b.rarity]?.rank || 0) - (rarities[a.rarity]?.rank || 0);
        if (rankDiff !== 0) return rankDiff;
        return (s.gearPlus?.[b.id] || 0) - (s.gearPlus?.[a.id] || 0);
      });
      if (s.equipped[slot] !== ownedForSlot[0].id) {
        s.equipped[slot] = ownedForSlot[0].id;
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function pickRarity(mode = 'normal') {
    // mode: 'normal' | 'guarantee' (10-pull 10th slot) | 'pity' (30-pull super pity: Rare 50% / Epic 35% / Legend 15%)
    const rarities = Object.values(window.PBData?.GEAR_RARITIES || {});
    const field = mode === 'pity' ? 'pityWeight' : (mode === 'guarantee' ? 'guaranteeWeight' : 'weight');
    const total = rarities.reduce((acc, r) => acc + (r[field] || 0), 0);
    let roll = Math.random() * total;
    for (const r of rarities) {
      const w = r[field] || 0;
      if (w <= 0) continue;
      roll -= w;
      if (roll <= 0) return r.id;
    }
    return mode === 'normal' ? 'common' : 'rare';
  }

  function rollGacha(times = 1) {
    const s = get();
    const cfg = window.PBData?.GACHA_CONFIG || { singleCost: 500, tenCost: 4500, pityLimit: 30 };
    const items = window.PBData?.GEAR_ITEMS || [];
    const count = times === 10 ? 10 : 1;
    const cost = count === 10 ? cfg.tenCost : cfg.singleCost;
    if (s.coins < cost) return { ok: false, reason: 'coins', cost };

    s.coins -= cost;
    if (!s.gearPlus) s.gearPlus = {};
    const pulls = [];

    for (let i = 0; i < count; i++) {
      s.gachaPulls = (s.gachaPulls || 0) + 1;
      s.gachaPity = (s.gachaPity || 0) + 1;
      const isPity = s.gachaPity >= cfg.pityLimit;
      const isTenBonus = !isPity && (count === 10 && i === count - 1);

      let rarityId;
      if (isPity) {
        rarityId = pickRarity('pity');
        s.gachaPity = 0;
      } else if (isTenBonus) {
        rarityId = pickRarity('guarantee');
      } else {
        rarityId = pickRarity('normal');
      }

      const pool = items.filter(it => it.rarity === rarityId);
      const picked = pool[Math.floor(Math.random() * pool.length)] || items[0];
      const isNew = !s.gearOwned.includes(picked.id);
      let newPlus = 0;
      if (isNew) {
        s.gearOwned.push(picked.id);
        s.gearPlus[picked.id] = 0;
        if (!s.equipped[picked.slot]) {
          s.equipped[picked.slot] = picked.id;
        }
      } else {
        newPlus = (s.gearPlus[picked.id] || 0) + 1;
        s.gearPlus[picked.id] = newPlus;
      }
      pulls.push({ item: picked, isNew, newPlus, isPity, isTenBonus });
    }

    const firstAch = unlockAchievement('first_gacha');
    save();
    return { ok: true, cost, pulls, firstAch };
  }

  function resetAll() {
    try {
      localStorage.removeItem(KEY);
    } catch {
      // Ignore storage errors
    }
    state = null;
    load();
    save();
    return state;
  }

  function getShopBonuses() {
    const shop = get().shop;
    const g = getGearBonuses();
    return {
      mightMult: 1 + (shop.might || 0) * 0.08 + g.mightMult,
      maxHpFlat: (shop.maxHp || 0) * 18 + g.maxHpFlat,
      speedMult: 1 + (shop.speed || 0) * 0.06 + g.speedMult,
      cooldownMult: Math.max(0.45, 1 - (shop.cooldown || 0) * 0.05 + g.cooldownMult),
      magnetMult: 1 + (shop.magnet || 0) * 0.2 + g.magnetMult,
      armorFlat: (shop.armor || 0) + g.armorFlat,
      greedMult: 1 + (shop.greed || 0) * 0.15,
      revives: (shop.revive || 0) + g.revives,
      areaBonus: g.areaBonus,
      amountFlat: g.amountFlat,
      regenFlat: g.regenFlat,
      critBonus: g.critBonus,
      xpBonus: g.xpBonus,
      rangedCut: g.rangedCut,
      projSpeedMult: g.projSpeedMult || 0,
      knockbackBonus: g.knockbackBonus || 0,
      vampireSword: g.vampireSword,
      vampireHelm: g.vampireHelm,
      vampireArmor: g.vampireArmor,
      vampireShield: g.vampireShield,
      vampireSet: g.vampireSet
    };
  }

  function isCodeRedeemed(rawCode) {
    const s = get();
    const code = String(rawCode || '').trim();
    return Array.isArray(s.redeemedCodes) && s.redeemedCodes.includes(code);
  }

  function getRedeemedCodes() {
    const s = get();
    return [...(s.redeemedCodes || [])];
  }

  function redeemCode(rawCode) {
    const s = get();
    const clean = String(rawCode || '').trim();
    if (!clean) {
      return { success: false, reason: 'EMPTY', message: 'コードを入力してください。' };
    }
    const code = clean.toLowerCase();
    const def = window.PBData?.PRESENT_CODES?.[code] || window.PBData?.PRESENT_CODES?.[clean];
    if (!def) {
      return { success: false, reason: 'INVALID', message: '❌ 無効なプレゼントコードです。' };
    }
    if (!Array.isArray(s.redeemedCodes)) {
      s.redeemedCodes = [];
    }
    if (s.redeemedCodes.includes(code)) {
      return { success: false, reason: 'ALREADY_REDEEMED', message: `⚠️ このコード「${clean}」は既に使用済みです！` };
    }
    s.redeemedCodes.push(code);
    const addedCoins = Number(def.coins || 0);
    if (addedCoins > 0) {
      addCoins(addedCoins);
    }
    // 装備アイテムプレゼント＆自動装備
    if (Array.isArray(def.gearItems)) {
      if (!Array.isArray(s.gearOwned)) s.gearOwned = [];
      if (!s.gearPlus) s.gearPlus = {};
      const allGear = window.PBData?.GEAR_ITEMS || [];
      for (const gid of def.gearItems) {
        if (!s.gearOwned.includes(gid)) {
          s.gearOwned.push(gid);
          s.gearPlus[gid] = 0;
        }
        const gDef = allGear.find(it => it.id === gid);
        if (gDef && s.equipped) {
          s.equipped[gDef.slot] = gid;
        }
      }
    }
    save();
    let msg = `🎉 コード「${clean}」を適用しました！`;
    if (addedCoins > 0) msg += ` 🪙 +${addedCoins.toLocaleString()} コイン獲得！`;
    if (Array.isArray(def.gearItems)) msg += ` 🧛 ヴァンパイア装備一式を獲得＆装備しました！`;
    return {
      success: true,
      code,
      coins: addedCoins,
      name: def.name,
      message: msg
    };
  }

  function removeGearItems(itemIds = []) {
    const s = get();
    if (!Array.isArray(itemIds) || itemIds.length === 0) return false;
    let changed = false;
    if (Array.isArray(s.gearOwned)) {
      s.gearOwned = s.gearOwned.filter(id => !itemIds.includes(id));
      changed = true;
    }
    if (s.equipped) {
      for (const slot of Object.keys(s.equipped)) {
        if (itemIds.includes(s.equipped[slot])) {
          s.equipped[slot] = null;
          changed = true;
        }
      }
    }
    if (s.gearPlus) {
      for (const id of itemIds) {
        delete s.gearPlus[id];
      }
    }
    // vampire コードを再利用できるように使用済みリストから除外
    if (Array.isArray(s.redeemedCodes)) {
      s.redeemedCodes = s.redeemedCodes.filter(c => c !== 'vampire');
    }
    if (changed) save();
    return true;
  }

  // === 📅 毎日1回 ログインボーナス ＆ デイリーミッション機能 ===
  function getTodayString(offsetDays = 0) {
    const d = new Date();
    if (offsetDays !== 0) {
      d.setDate(d.getDate() + offsetDays);
    }
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function syncDailyState(forcedToday = null) {
    const s = get();
    const today = forcedToday || getTodayString();
    if (!s.daily || typeof s.daily !== 'object') {
      s.daily = JSON.parse(JSON.stringify(DEFAULT_SAVE.daily));
    }
    const d = s.daily;

    // ログインボーナスの日付判定＆連続ログインカウント
    if (d.lastLoginDate !== today) {
      if (d.lastLoginDate) {
        const prev = new Date(d.lastLoginDate);
        const curr = new Date(today);
        const diffDays = Math.round((curr - prev) / (1000 * 60 * 60 * 24));
        if (diffDays === 1) {
          d.loginStreak = (d.loginStreak || 0) + 1;
        } else if (diffDays > 1) {
          d.loginStreak = 1;
        }
      } else {
        d.loginStreak = 1;
      }
      d.lastLoginDate = today;
      save();
    }

    // デイリーミッションの日付判定＆0時リセット
    if (d.missionDate !== today) {
      d.missionDate = today;
      d.missions = {
        play: { progress: 0, target: 1, claimed: false, reward: 1500, title: 'ゲームを1回プレイする', icon: '🎮' },
        kill: { progress: 0, target: 250, claimed: false, reward: 1500, title: '敵を合計250体撃破する', icon: '👾' },
        evolve: { progress: 0, target: 1, claimed: false, reward: 1500, title: '武器を1回進化させる', icon: '⭐' }
      };
      save();
    } else {
      if (!d.missions) d.missions = {};
      const defs = DEFAULT_SAVE.daily.missions;
      for (const k of Object.keys(defs)) {
        if (!d.missions[k]) {
          d.missions[k] = { ...defs[k] };
        }
      }
    }
    return { today, daily: d };
  }

  function getDailyState() {
    const { today, daily } = syncDailyState();
    const isLoginClaimed = daily.loginClaimedDate === today;
    const missions = daily.missions || {};
    let unclaimedMissionsCount = 0;
    for (const k of Object.keys(missions)) {
      const m = missions[k];
      if (m && m.progress >= m.target && !m.claimed) {
        unclaimedMissionsCount++;
      }
    }
    const hasUnclaimed = !isLoginClaimed || unclaimedMissionsCount > 0;
    return {
      today,
      loginStreak: daily.loginStreak || 1,
      loginClaimed: isLoginClaimed,
      loginReward: 4500,
      missions,
      unclaimedMissionsCount,
      hasUnclaimed
    };
  }

  function claimDailyLogin() {
    const { today, daily } = syncDailyState();
    if (daily.loginClaimedDate === today) {
      return { success: false, message: '本日のログインボーナスは既に受取済みです！' };
    }
    daily.loginClaimedDate = today;
    addCoins(4500);
    save();
    return {
      success: true,
      reward: 4500,
      streak: daily.loginStreak || 1,
      newCoins: state.coins,
      message: `🎉 ログインボーナス獲得！ 🪙 +4,500 G （連続 ${daily.loginStreak || 1} 日目！）`
    };
  }

  function updateDailyMission(type, count = 1) {
    if (!type) return;
    const { daily } = syncDailyState();
    const m = daily.missions?.[type];
    if (!m) return;
    if (m.claimed) return;
    const oldProg = m.progress || 0;
    m.progress = Math.min(m.target, oldProg + count);
    if (m.progress !== oldProg) {
      save();
    }
  }

  function claimDailyMission(type) {
    const { daily } = syncDailyState();
    const m = daily.missions?.[type];
    if (!m) return { success: false, message: 'ミッションが存在しません' };
    if (m.claimed) return { success: false, message: '既に受け取り済みです' };
    if (m.progress < m.target) return { success: false, message: 'まだミッション条件を達成していません' };
    m.claimed = true;
    addCoins(m.reward);
    save();
    return {
      success: true,
      type,
      reward: m.reward,
      newCoins: state.coins,
      message: `🎯 ミッション達成！ 🪙 +${m.reward.toLocaleString()} G`
    };
  }

  function claimAllDailyMissions() {
    const { daily } = syncDailyState();
    let total = 0;
    let claimedCount = 0;
    const missions = daily.missions || {};
    for (const k of Object.keys(missions)) {
      const m = missions[k];
      if (m && m.progress >= m.target && !m.claimed) {
        m.claimed = true;
        total += m.reward;
        claimedCount++;
      }
    }
    if (claimedCount > 0) {
      addCoins(total);
      save();
      return {
        success: true,
        count: claimedCount,
        reward: total,
        newCoins: state.coins,
        message: `🎯 ${claimedCount}個のミッションを一括受取！ 🪙 +${total.toLocaleString()} G`
      };
    }
    return { success: false, message: '受け取り可能なミッションがありません' };
  }

  function debugResetDaily(offsetDays = 0) {
    const s = get();
    if (!s.daily) s.daily = JSON.parse(JSON.stringify(DEFAULT_SAVE.daily));
    if (offsetDays === 0) {
      // 本日の受取状態のみリセット（再度ボタンを押してテストできるようにする）
      s.daily.loginClaimedDate = '';
      if (s.daily.missions) {
        for (const k of Object.keys(s.daily.missions)) {
          s.daily.missions[k].claimed = false;
        }
      }
    } else {
      // 翌日などのシミュレーション
      const fakeToday = getTodayString(offsetDays);
      s.daily.lastLoginDate = '';
      s.daily.loginClaimedDate = '';
      s.daily.missionDate = '';
      syncDailyState(fakeToday);
    }
    save();
    return getDailyState();
  }

  load();
  return {
    get,
    save,
    resetAll,
    addCoins,
    buyUpgrade,
    unlockCharacter,
    unlockAchievement,
    recordEnemyKill,
    recordWeaponSeen,
    getEffectiveGearStats,
    getGearBonuses,
    equipGear,
    unequipSlot,
    autoEquipBest,
    rollGacha,
    getShopBonuses,
    isCodeRedeemed,
    getRedeemedCodes,
    redeemCode,
    removeGearItems,
    getDailyState,
    claimDailyLogin,
    updateDailyMission,
    claimDailyMission,
    claimAllDailyMissions,
    debugResetDaily
  };
})();
