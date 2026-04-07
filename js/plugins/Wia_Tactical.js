/*:
 * @target MZ
 * @plugindesc v0.2 Tactical combat — Phase 2: Combat
 * @author Wia
 *
 * @command StartCombat
 * @text Start Combat
 * @desc Enter tactical combat mode on the current map.
 *
 * @command EndCombat
 * @text End Combat
 * @desc Exit tactical combat mode.
 *
 * @arg result
 * @type select
 * @option victory
 * @option defeat
 * @option abort
 * @default victory
 * @text Result
 *
 * @help
 * Wia_Tactical v0.2 — Phase 2: Combat
 * =====================================
 * Ally events (linked to party member by index):
 *   <unit:ally:0>    starting position for party member #0 (leader)
 *   <unit:ally:1>    starting position for party member #1
 *   <move:4>         movement range in tiles (default: 4)
 *
 * Enemy events:
 *   <unit:enemy:2>   Enemy #2 from the database
 *   <move:3>         movement range
 *
 * Plugin Commands:
 *   StartCombat   — enter tactical mode (call from a map event)
 *   EndCombat     — exit tactical mode
 *
 * Player Phase:
 *   Click an ally to select it. Blue = move range. Red = attackable enemies.
 *   Click a blue tile to move. Click own tile to stay. Esc to cancel.
 *   After positioning: Attack (if enemies adjacent) or Wait.
 */

(() => {
    "use strict";

    const PLUGIN_NAME = "Wia_Tactical";

    // RPG Maker directions: 2=down  4=left  6=right  8=up
    const DIRS    = [2, 4, 6, 8];
    const DIR_DX  = { 2: 0, 4: -1, 6: 1, 8:  0 };
    const DIR_DY  = { 2: 1, 4:  0, 6: 0, 8: -1 };
    const DIR_REV = { 2: 8, 4:  6, 6: 4, 8:  2 };

    // Move-route command codes
    const ROUTE_END        = 0;
    const ROUTE_MOVE_DOWN  = 1;
    const ROUTE_MOVE_LEFT  = 2;
    const ROUTE_MOVE_RIGHT = 3;
    const ROUTE_MOVE_UP    = 4;
    const DIR_TO_ROUTE = { 2: ROUTE_MOVE_DOWN, 4: ROUTE_MOVE_LEFT,
                           6: ROUTE_MOVE_RIGHT, 8: ROUTE_MOVE_UP };

    // Overlay colors
    const COLOR_MOVE         = "rgba(80, 140, 255, 0.4)";
    const COLOR_ATTACK       = "rgba(255, 80, 80, 0.45)";
    const COLOR_ACTIVE       = "rgba(110, 255, 140, 0.5)";
    const COLOR_MOVED        = "rgba(80, 80, 80, 0.45)";

    // Weapon triangle element IDs (from System.json elements array)
    const ELEM_SLASH  = 1;
    const ELEM_PIERCE = 2;
    const ELEM_BLUNT  = 3;
    // Slash beats Blunt, Pierce beats Slash, Blunt beats Pierce
    const TRIANGLE_BEATS = { [ELEM_SLASH]: ELEM_BLUNT, [ELEM_PIERCE]: ELEM_SLASH, [ELEM_BLUNT]: ELEM_PIERCE };
    const TRIANGLE_DMG_BONUS = 1;
    const TRIANGLE_HIT_BONUS = 15;

    // Frames to display "Enemy Phase" banner before AI starts acting
    const ENEMY_PHASE_DELAY = 60;

    // =========================================================================
    // State
    // =========================================================================

    function newState() {
        return {
            active:      false,
            phase:       "idle",
            // phases: idle | selectUnit | selectMove | moving |
            //         selectAction | selectTarget |
            //         enemyPhase | enemyMoving
            units:       [],    // { eventId, team, move, moved, alive, battler }
            activeUnit:  null,
            moveTiles:        [],   // [{ x, y }]
            moveParents:      {},   // "x,y" -> { x, y, dir }
            attackTiles:      [],   // [{ x, y, unit }] — enemies attackable right now
            attackZoneTiles:  [],   // [{ x, y }] — full red zone (Minkowski sum)
            emptySlotIds: [],   // ally deployment slots with no party member
            previewUnit:             null,
            previewMoveTiles:        [],
            previewMoveParents:      {},
            previewAttackTiles:      [],
            previewAttackZoneTiles:  [],
            enemyQueue:  [],    // enemies still to act this phase
            enemyTimer:  0,
            pendingAttackTarget: null,  // queued auto-attack (Fire Emblem click flow)
            lastMessage:  "",
            messageTimer: 0,
            version:     0,
            _savedTransparent:       false,
            _savedFollowerOpacities: []
        };
    }

    function getState() {
        if (!$gameSystem._wiaState) $gameSystem._wiaState = newState();
        return $gameSystem._wiaState;
    }

    function bump() { getState().version++; }

    // =========================================================================
    // Note tag parsing
    // =========================================================================

    function parseUnitNote(note) {
        const am = note.match(/<unit:ally:(\d+)>/i);
        if (am) {
            const m = note.match(/<move:(\d+)>/i);
            // move may be null here — startCombat will check the actor note first
            return { team: "ally", partyIndex: parseInt(am[1]), move: m ? parseInt(m[1]) : null };
        }
        const em = note.match(/<unit:enemy:(\d+)>/i);
        if (em) {
            const m = note.match(/<move:(\d+)>/i);
            return { team: "enemy", enemyId: parseInt(em[1]), move: m ? parseInt(m[1]) : 4 };
        }
        return null;
    }

    // Match an event by name to an enemy in the database.
    // Returns { team, enemyId, move:null } or null.
    function parseUnitByName(name) {
        for (let i = 1; i < $dataEnemies.length; i++) {
            const e = $dataEnemies[i];
            if (e && e.name === name) return { team: "enemy", enemyId: i, move: null };
        }
        return null;
    }

    function actorMove(battler, fallback) {
        const m = battler.actor().note.match(/<move:(\d+)>/i);
        return m ? parseInt(m[1]) : (fallback ?? 4);
    }

    function enemyMove(battler, fallback) {
        const m = battler.enemy().note.match(/<move:(\d+)>/i);
        return m ? parseInt(m[1]) : (fallback ?? 3);
    }

    // Returns { name, index } from <sprite:FileName:Index> in the enemy DB note, or null.
    function enemySprite(battler) {
        const m = battler.enemy().note.match(/<sprite:([^:>]+):(\d+)>/i);
        return m ? { name: m[1], index: parseInt(m[2]) } : null;
    }


    // =========================================================================
    // BFS: reachable tiles
    // =========================================================================

    function occupantAt(x, y, exclude) {
        return getState().units.find(u => {
            if (u === exclude || !u.alive) return false;
            const ev = $gameMap.event(u.eventId);
            return ev && ev.x === x && ev.y === y;
        });
    }

    function buildReachable(unit) {
        const s = getState();
        const tacticalIds = new Set(s.units.map(u => u.eventId));
        const ev = $gameMap.event(unit.eventId);
        if (!ev) return { tiles: [], parents: {} };

        const sx = ev.x, sy = ev.y;
        const dist    = { [`${sx},${sy}`]: 0 };
        const parents = {};
        const tiles   = [];
        const queue   = [{ x: sx, y: sy, d: 0 }];

        while (queue.length) {
            const cur = queue.shift();
            if (cur.d >= unit.move) continue;

            for (const dir of DIRS) {
                const nx  = cur.x + DIR_DX[dir];
                const ny  = cur.y + DIR_DY[dir];
                const key = `${nx},${ny}`;

                if (dist[key] !== undefined)                    continue;
                if (!$gameMap.isValid(nx, ny))                  continue;
                if (!$gameMap.isPassable(cur.x, cur.y, dir))    continue;
                if (!$gameMap.isPassable(nx, ny, DIR_REV[dir])) continue;

                // Opposing units block movement entirely; friendly units can be passed through
                const occ = occupantAt(nx, ny, unit);
                if (occ && occ.team !== unit.team) continue;

                // Non-through map events that aren't tactical units block movement
                const blocked = $gameMap.eventsXyNt(nx, ny).some(e => !tacticalIds.has(e.eventId()));
                if (blocked) continue;

                dist[key]    = cur.d + 1;
                parents[key] = { x: cur.x, y: cur.y, dir };
                // Friendly-occupied tiles stay in parents (path can route through them)
                // but are not added to tiles — they can't be selected as a destination
                if (!occ) tiles.push({ x: nx, y: ny });
                queue.push({ x: nx, y: ny, d: cur.d + 1 });
            }
        }

        return { tiles, parents };
    }

    function buildPath(parents, x0, y0, x1, y1) {
        const dirs = [];
        let key = `${x1},${y1}`;
        while (key !== `${x0},${y0}`) {
            const p = parents[key];
            if (!p) break;
            dirs.unshift(p.dir);
            key = `${p.x},${p.y}`;
        }
        return dirs;
    }

    // =========================================================================
    // Weapon range
    // =========================================================================

    // Reads <range:X> or <range:X-Y> from a weapon/actor note. Default: {min:1, max:1}
    function getWeaponRange(battler) {
        let note = null;
        if (battler.isActor()) {
            const weapons = battler.weapons();
            if (weapons.length > 0) note = weapons[0].note;
        } else {
            const w = getEnemyWeapon(battler);
            if (w) note = w.note;
        }
        if (note) {
            const m2 = note.match(/<range:(\d+)-(\d+)>/i);
            if (m2) return { min: parseInt(m2[1]), max: parseInt(m2[2]) };
            const m1 = note.match(/<range:(\d+)>/i);
            if (m1) return { min: parseInt(m1[1]), max: parseInt(m1[1]) };
        }
        return { min: 1, max: 1 };
    }

    function inWeaponRange(battler, dx, dy) {
        const dist  = Math.abs(dx) + Math.abs(dy);
        const range = getWeaponRange(battler);
        return dist >= range.min && dist <= range.max;
    }

    // =========================================================================
    // Attack tiles
    // =========================================================================

    // Enemies attackable from the unit's current position.
    function buildAttackTiles(unit) {
        const s  = getState();
        const ev = $gameMap.event(unit.eventId);
        if (!ev || !canAttack(unit)) return [];
        const tiles = [];
        for (const u of s.units) {
            if (!u.alive || u.team === unit.team) continue;
            const uev = $gameMap.event(u.eventId);
            if (!uev) continue;
            if (inWeaponRange(unit.battler, uev.x - ev.x, uev.y - ev.y))
                tiles.push({ x: uev.x, y: uev.y, unit: u });
        }
        return tiles;
    }

    // All opposing units attackable from any tile in the given parents map.
    // Used for the selectMove overlay and enemy previews.
    function buildRangeAttackTilesFrom(unit, parents) {
        const s  = getState();
        const ev = $gameMap.event(unit.eventId);
        if (!ev || !canAttack(unit)) return [];
        const reachableKeys = new Set(Object.keys(parents));
        reachableKeys.add(`${ev.x},${ev.y}`);
        const result = [];
        for (const u of s.units) {
            if (!u.alive || u.team === unit.team) continue;
            const uev = $gameMap.event(u.eventId);
            if (!uev) continue;
            const inRange = [...reachableKeys].some(key => {
                const [kx, ky] = key.split(",").map(Number);
                return inWeaponRange(unit.battler, uev.x - kx, uev.y - ky);
            });
            if (inRange) result.push({ x: uev.x, y: uev.y, unit: u });
        }
        return result;
    }

    // Full attack zone via Minkowski sum: for every reachable tile, expand by
    // weapon range ring [min, max]. Returns all tiles that can be targeted.
    function buildRangeZone(unit, parents) {
        const ev = $gameMap.event(unit.eventId);
        if (!ev || !canAttack(unit)) return [];

        const range = getWeaponRange(unit.battler);
        const reachableKeys = new Set(Object.keys(parents));
        reachableKeys.add(`${ev.x},${ev.y}`);

        const resultSet = new Set();
        for (const key of reachableKeys) {
            const [px, py] = key.split(",").map(Number);
            for (let dist = range.min; dist <= range.max; dist++) {
                for (let dx = -dist; dx <= dist; dx++) {
                    const rem = dist - Math.abs(dx);
                    const candidates = rem === 0
                        ? [[px + dx, py]]
                        : [[px + dx, py + rem], [px + dx, py - rem]];
                    for (const [tx, ty] of candidates) {
                        if ($gameMap.isValid(tx, ty)) resultSet.add(`${tx},${ty}`);
                    }
                }
            }
        }
        return [...resultSet].map(k => {
            const [x, y] = k.split(",").map(Number);
            return { x, y };
        });
    }

    // Returns the best tile adjacent to `enemy` that the unit can reach
    // (using the already-computed s.moveTiles / s.moveParents from selectUnit).
    // Returns { tile, stayInPlace } or null if out of combined range.
    function findBestAttackPosition(unit, enemy) {
        const s   = getState();
        const ev  = $gameMap.event(unit.eventId);
        const tev = $gameMap.event(enemy.eventId);
        if (!ev || !tev) return null;

        const reachableKeys = new Set(Object.keys(s.moveParents));
        reachableKeys.add(`${ev.x},${ev.y}`);

        const candidates = [];
        for (const key of reachableKeys) {
            const [kx, ky] = key.split(",").map(Number);
            if (!inWeaponRange(unit.battler, tev.x - kx, tev.y - ky)) continue;
            const occ = s.units.find(u => {
                if (u === unit || !u.alive) return false;
                const uev = $gameMap.event(u.eventId);
                return uev && uev.x === kx && uev.y === ky;
            });
            if (!occ) candidates.push({ x: kx, y: ky });
        }

        if (!candidates.length) return null;

        const stay = candidates.find(c => c.x === ev.x && c.y === ev.y);
        return { tile: stay || candidates[0], stayInPlace: !!stay };
    }

    // =========================================================================
    // Combat: start / end
    // =========================================================================

    function startCombat() {
        const s = getState();
        Object.assign(s, newState());
        s.active = true;

        // Parse and register all unit events
        const members = $gameParty.members();
        for (const ev of $gameMap.events()) {
            const tags = parseUnitNote(ev.event().note || "") || parseUnitByName(ev.event().name);
            if (!tags) continue;
            if (tags.team === "ally") {
                const battler = members[tags.partyIndex];
                if (!battler) {
                    // No party member for this slot — hide it and make it passable
                    ev.setOpacity(0);
                    ev.setThrough(true);
                    s.emptySlotIds.push(ev.eventId());
                    continue;
                }
                // Override the deployment slot's sprite with the actor's own sprite
                const origImage = { name: ev.characterName(), index: ev.characterIndex() };
                ev.setImage(battler.characterName(), battler.characterIndex());
                s.units.push({ eventId: ev.eventId(), team: "ally",
                               move: actorMove(battler, tags.move),
                               moved: false, alive: true, battler, origImage });
            } else {
                const battler = new Game_Enemy(tags.enemyId, 0, 0);
                // Resolve weapon from event note (not enemy DB) so each event can have its own weapon
                const wm = (ev.event().note || "").match(/<weapon:([^>]+)>/i);
                battler._equippedWeapon = wm
                    ? ($dataWeapons.find(w => w && w.name === wm[1].trim()) || null)
                    : null;
                const origImage = { name: ev.characterName(), index: ev.characterIndex() };
                const sprite = enemySprite(battler);
                if (sprite) ev.setImage(sprite.name, sprite.index);
                s.units.push({ eventId: ev.eventId(), team: "enemy",
                               move: enemyMove(battler, tags.move),
                               moved: false, alive: true, battler, origImage });
            }
        }

        // Hide player and followers during combat
        s._savedTransparent = $gamePlayer.isTransparent();
        $gamePlayer.setTransparent(true);
        const followers = $gamePlayer.followers().data();
        s._savedFollowerOpacities = followers.map(f => f.opacity());
        followers.forEach(f => f.setOpacity(0));

        $gameSwitches.setValue(6, true);
        s.phase = "selectUnit";
        bump();
    }

    function endCombat(result) {
        const s = getState();
        $gamePlayer.setTransparent(s._savedTransparent);
        const followers = $gamePlayer.followers().data();
        s._savedFollowerOpacities.forEach((op, i) => {
            if (followers[i]) followers[i].setOpacity(op);
        });
        // Restore empty deployment slots
        for (const id of s.emptySlotIds) {
            const ev = $gameMap.event(id);
            if (ev) { ev.setOpacity(255); ev.setThrough(false); }
        }
        // Restore deployment slot sprites to their original images
        for (const u of s.units) {
            if (u.origImage) {
                const ev = $gameMap.event(u.eventId);
                if (ev) ev.setImage(u.origImage.name, u.origImage.index);
            }
        }
        $gameSwitches.setValue(6, false);
        Object.assign(s, newState());
        bump();
    }

    // =========================================================================
    // Combat: player unit actions
    // =========================================================================

    function clearPreview() {
        const s = getState();
        s.previewUnit             = null;
        s.previewMoveTiles        = [];
        s.previewMoveParents      = {};
        s.previewAttackTiles      = [];
        s.previewAttackZoneTiles  = [];
    }

    function selectUnit(unit) {
        const s = getState();
        clearPreview();
        s.activeUnit  = unit;
        const { tiles, parents } = buildReachable(unit);
        s.moveTiles        = tiles;
        s.moveParents      = parents;
        s.attackTiles      = buildRangeAttackTilesFrom(unit, parents);
        s.attackZoneTiles  = buildRangeZone(unit, parents);
        s.phase = "selectMove";
        bump();
    }

    function cancelSelect() {
        const s = getState();
        s.activeUnit  = null;
        s.moveTiles       = [];
        s.moveParents     = {};
        s.attackTiles     = [];
        s.attackZoneTiles = [];
        s.pendingAttackTarget = null;
        s.phase = "selectUnit";
        bump();
    }

    function moveUnit(unit, destX, destY) {
        const s  = getState();
        const ev = $gameMap.event(unit.eventId);
        const dirs = buildPath(s.moveParents, ev.x, ev.y, destX, destY);
        const list = dirs.map(d => ({ code: DIR_TO_ROUTE[d] }));
        list.push({ code: ROUTE_END });
        setUnitsThrough(true, "ally");
        ev.forceMoveRoute({ list, repeat: false, skippable: false, wait: true });
        s.phase = "moving";
        bump();
    }

    // Called when player unit finishes moving (or stays in place)
    function beginSelectAction() {
        const s = getState();
        setUnitsThrough(false, "ally");
        s.moveTiles   = [];
        s.moveParents = {};
        s.attackTiles = buildAttackTiles(s.activeUnit);

        // Fire Emblem flow: player clicked an enemy directly → auto-attack on arrival
        if (s.pendingAttackTarget) {
            const target = s.pendingAttackTarget;
            s.pendingAttackTarget = null;
            const isAdj = s.attackTiles.some(t => t.unit === target && target.alive);
            if (isAdj) {
                executeAttack(s.activeUnit, target);
                if (s.active) finishUnitTurn();
                return;
            }
            // Target died or moved out of range — fall through to normal action menu
        }

        s.phase = "selectAction";
        bump();
    }

    function finishUnitTurn() {
        const s = getState();
        if (s.activeUnit) s.activeUnit.moved = true;
        s.activeUnit  = null;
        s.moveTiles       = [];
        s.moveParents     = {};
        s.attackTiles     = [];
        s.attackZoneTiles = [];
        s.pendingAttackTarget = null;

        const allMoved = s.units.filter(u => u.team === "ally" && u.alive).every(u => u.moved);
        if (allMoved) {
            beginEnemyPhase();
        } else {
            s.phase = "selectUnit";
            bump();
        }
    }

    // =========================================================================
    // Combat: damage
    // =========================================================================

    // Returns the weapon triangle category (ELEM_SLASH/PIERCE/BLUNT) or null.
    // For enemies, reads from the DB weapon entry's traits if one is set.
    function getWeaponCategory(battler) {
        let elems;
        if (!battler.isActor()) {
            const w = getEnemyWeapon(battler);
            elems = w ? w.traits.filter(t => t.code === 31).map(t => t.dataId) : battler.attackElements();
        } else {
            elems = battler.attackElements();
        }
        if (elems.includes(ELEM_SLASH))  return ELEM_SLASH;
        if (elems.includes(ELEM_PIERCE)) return ELEM_PIERCE;
        if (elems.includes(ELEM_BLUNT))  return ELEM_BLUNT;
        return null;
    }

    // Returns 1 (attacker advantage), -1 (attacker disadvantage), 0 (neutral)
    function weaponTriangle(atkBattler, defBattler) {
        const atk = getWeaponCategory(atkBattler);
        const def = getWeaponCategory(defBattler);
        if (!atk || !def || atk === def) return 0;
        if (TRIANGLE_BEATS[atk] === def) return  1;
        if (TRIANGLE_BEATS[def] === atk) return -1;
        return 0;
    }

    const CATEGORY_NAME = { [ELEM_SLASH]: "Slash", [ELEM_PIERCE]: "Pierce", [ELEM_BLUNT]: "Blunt" };

    // Returns the $dataWeapons entry assigned to this enemy battler at combat start, or null.
    function getEnemyWeapon(battler) {
        return battler._equippedWeapon || null;
    }

    function getWeaponName(battler) {
        if (battler.isActor()) {
            const weapons = battler.weapons();
            return weapons.length > 0 ? weapons[0].name : "Unarmed";
        }
        const w = getEnemyWeapon(battler);
        return w ? w.name : null;
    }

    function getWeaponHit(battler) {
        if (battler.isActor()) {
            const weapons = battler.weapons();
            if (weapons.length > 0) {
                const m = weapons[0].note.match(/<hit:(\d+)>/i);
                if (m) return parseInt(m[1]);
            }
            return 75;
        }
        const w = getEnemyWeapon(battler);
        if (w) {
            const m = w.note.match(/<hit:(\d+)>/i);
            if (m) return parseInt(m[1]);
        }
        return 0;
    }

    function canAttack(unit) {
        if (unit.battler.isActor()) return true;
        return getEnemyWeapon(unit.battler) !== null;
    }

    // Fire Emblem hit formula:
    //   hit%   = weapon.hit + attacker.luk×2 + attacker.agi/2
    //   avoid% = defender.agi×2 + defender.luk/2
    //   chance = clamp(hit% - avoid%, 0, 100)
    function calcHitChance(attacker, defender) {
        const weaponHit = getWeaponHit(attacker.battler);
        const hit   = weaponHit + attacker.battler.luk * 2 + attacker.battler.agi / 2;
        const avoid = defender.battler.agi * 2 + defender.battler.luk / 2;
        const tri   = weaponTriangle(attacker.battler, defender.battler);
        return Math.min(100, Math.max(0, hit - avoid + tri * TRIANGLE_HIT_BONUS));
    }

    function buildCombatPreview(attacker, defender) {
        const ab  = attacker.battler, db = defender.battler;
        const tri = weaponTriangle(ab, db);  // +1, -1, or 0 from attacker's perspective

        const defCanAttack = canAttack(defender);
        const atkDmg  = Math.max(0, ab.atk - db.def + tri * TRIANGLE_DMG_BONUS);
        const defDmg  = defCanAttack ? Math.max(0, db.atk - ab.def - tri * TRIANGLE_DMG_BONUS) : null;
        const atkHit  = calcHitChance(attacker, defender);
        const defHit  = defCanAttack ? calcHitChance(defender, attacker) : null;

        const makeAction = (b) => {
            const a = new Game_Action(b);
            a.subject = () => b;
            a.setAttack();
            return a;
        };
        const atkCrit = Math.floor(makeAction(ab).itemCri(db) * 100);
        const defCrit = Math.floor(makeAction(db).itemCri(ab) * 100);

        const atkCat = CATEGORY_NAME[getWeaponCategory(ab)] || null;
        const defCat = CATEGORY_NAME[getWeaponCategory(db)] || null;

        return {
            attacker, defender, tri,
            atkDmg, atkHit, atkCrit, atkWeapon: getWeaponName(ab), atkCat,
            defDmg, defHit, defCrit, defWeapon: getWeaponName(db), defCat,
        };
    }

    function applyHit(attacker, defender) {
        const action = new Game_Action(attacker.battler);
        action.subject = () => attacker.battler;
        action.setAttack();

        // Inject our hit chance so RPG Maker's roll uses our formula
        const hitChance = calcHitChance(attacker, defender);
        action.itemHit = () => hitChance / 100;

        action.apply(defender.battler);
        const result = defender.battler.result();
        const missed = result.missed || result.evaded;
        const tri    = weaponTriangle(attacker.battler, defender.battler);
        const dmg    = missed ? 0 : Math.max(0, result.hpDamage + tri * TRIANGLE_DMG_BONUS);
        const alive  = defender.battler.isAlive();
        if (!alive) {
            defender.alive = false;
            const ev = $gameMap.event(defender.eventId);
            if (ev) { ev.setOpacity(0); ev.setThrough(true); }
        }
        return { dmg, alive, missed };
    }

    function hitLabel(name, target, result) {
        if (result.missed) return `${name} → ${target}: Miss!`;
        return `${name} → ${target}: ${result.dmg} dmg${result.alive ? "" : " (KO!)"}`;
    }

    function executeAttack(attacker, defender) {
        const s = getState();

        const hit     = applyHit(attacker, defender);
        let msg       = hitLabel(attacker.battler.name(), defender.battler.name(), hit);

        // Defender counter-attacks if still alive and has a weapon
        if (hit.alive && canAttack(defender)) {
            const counter = applyHit(defender, attacker);
            msg += `  |  ${hitLabel(defender.battler.name(), attacker.battler.name(), counter)}`;
        }

        s.lastMessage  = msg;
        s.messageTimer = 180;
        bump();

        checkVictoryDefeat();
    }

    function checkVictoryDefeat() {
        const s = getState();
        if (!s.active) return;
        const enemiesAlive = s.units.some(u => u.team === "enemy" && u.alive);
        const alliesAlive  = s.units.some(u => u.team === "ally"  && u.alive);
        if (!enemiesAlive) endCombat("victory");
        else if (!alliesAlive) endCombat("defeat");
    }

    // =========================================================================
    // Combat: enemy AI
    // =========================================================================

    function beginEnemyPhase() {
        const s = getState();
        clearPreview();
        s.phase      = "enemyPhase";
        s.enemyQueue = s.units.filter(u => u.team === "enemy" && u.alive).slice();
        s.enemyTimer = ENEMY_PHASE_DELAY;
        bump();
    }

    function processNextEnemy() {
        const s = getState();
        if (!s.active) return;

        // Skip dead enemies
        while (s.enemyQueue.length && !s.enemyQueue[0].alive) s.enemyQueue.shift();

        if (!s.enemyQueue.length) {
            // All enemies acted — start new player round
            s.units.forEach(u => u.moved = false);
            s.phase = "selectUnit";
            bump();
            return;
        }

        const enemy = s.enemyQueue.shift();
        s.activeUnit = enemy;

        // Already adjacent to an ally? Attack immediately without moving.
        const adjTargets = canAttack(enemy) ? buildAttackTiles(enemy) : [];
        if (adjTargets.length > 0) {
            executeAttack(enemy, adjTargets[0].unit);
            enemy.moved  = true;
            s.activeUnit = null;
            if (s.active) processNextEnemy();
            return;
        }

        // Find nearest ally and move toward it
        const target = findNearestOpponent(enemy);
        if (!target) {
            enemy.moved  = true;
            s.activeUnit = null;
            processNextEnemy();
            return;
        }

        const { tiles, parents } = buildReachable(enemy);
        const tev      = $gameMap.event(target.eventId);
        const bestTile = findBestTileToward(tiles, tev.x, tev.y, enemy);

        if (!bestTile) {
            // Already at optimal position or no improvement possible
            enemy.moved  = true;
            s.activeUnit = null;
            processNextEnemy();
            return;
        }

        const ev   = $gameMap.event(enemy.eventId);
        const dirs = buildPath(parents, ev.x, ev.y, bestTile.x, bestTile.y);
        const list = dirs.map(d => ({ code: DIR_TO_ROUTE[d] }));
        list.push({ code: ROUTE_END });
        setUnitsThrough(true, "enemy");
        ev.forceMoveRoute({ list, repeat: false, skippable: false, wait: true });
        s.phase = "enemyMoving";
        bump();
    }

    function findNearestOpponent(unit) {
        const ev = $gameMap.event(unit.eventId);
        if (!ev) return null;
        let nearest = null, nearestDist = Infinity;
        for (const u of getState().units) {
            if (u.team === unit.team || !u.alive) continue;
            const uev = $gameMap.event(u.eventId);
            if (!uev) continue;
            const dist = Math.abs(uev.x - ev.x) + Math.abs(uev.y - ev.y);
            if (dist < nearestDist) { nearestDist = dist; nearest = u; }
        }
        return nearest;
    }

    // Returns the best reachable tile toward (targetX, targetY), respecting weapon range.
    // Enemies with ranged weapons stop when they reach a tile in their range.
    function findBestTileToward(reachableTiles, targetX, targetY, movingUnit) {
        const ev      = $gameMap.event(movingUnit.eventId);
        const curDist = Math.abs(ev.x - targetX) + Math.abs(ev.y - targetY);
        const range   = getWeaponRange(movingUnit.battler);

        // Already in attack range — don't move
        if (curDist >= range.min && curDist <= range.max) return null;

        let best = null, bestScore = Infinity;

        for (const tile of reachableTiles) {
            if (occupantAt(tile.x, tile.y, movingUnit)) continue;
            const dist  = Math.abs(tile.x - targetX) + Math.abs(tile.y - targetY);
            // Score 0 if in range; otherwise distance from the nearest range boundary
            const score = (dist >= range.min && dist <= range.max)
                ? 0
                : Math.min(Math.abs(dist - range.min), Math.abs(dist - range.max));
            if (score < bestScore) { bestScore = score; best = tile; }
        }

        // Only move if it actually improves the situation
        const curScore = (curDist >= range.min && curDist <= range.max)
            ? 0
            : Math.min(Math.abs(curDist - range.min), Math.abs(curDist - range.max));
        return bestScore < curScore ? best : null;
    }

    // =========================================================================
    // Through-flag helpers
    // During movement, all alive units are made passable so the walking unit
    // can route through friendly units. Restored when movement ends.
    // Dead units always stay through=true (set in executeAttack).
    // =========================================================================

    function setUnitsThrough(through, team) {
        for (const u of getState().units) {
            if (!u.alive || u.team !== team) continue;
            const ev = $gameMap.event(u.eventId);
            if (ev) ev.setThrough(through);
        }
    }

    // =========================================================================
    // Tile click dispatch
    // =========================================================================

    function onTileClick(x, y) {
        const s = getState();

        if (s.phase === "selectUnit") {
            const unit = s.units.find(u => {
                if (u.team !== "ally" || u.moved || !u.alive) return false;
                const ev = $gameMap.event(u.eventId);
                return ev && ev.x === x && ev.y === y;
            });
            if (unit) { selectUnit(unit); return; }

            // Click an enemy → preview its range (toggle off if same enemy)
            const enemy = s.units.find(u => {
                if (u.team !== "enemy" || !u.alive) return false;
                const ev = $gameMap.event(u.eventId);
                return ev && ev.x === x && ev.y === y;
            });
            if (enemy) {
                if (s.previewUnit === enemy) {
                    clearPreview();
                } else {
                    const { tiles, parents } = buildReachable(enemy);
                    s.previewUnit            = enemy;
                    s.previewMoveTiles       = tiles;
                    s.previewMoveParents     = parents;
                    s.previewAttackTiles     = buildRangeAttackTilesFrom(enemy, parents);
                    s.previewAttackZoneTiles = buildRangeZone(enemy, parents);
                }
                bump();
                return;
            }

            // Click empty tile → clear preview
            if (s.previewUnit) { clearPreview(); bump(); }

        } else if (s.phase === "selectMove") {
            const ev = $gameMap.event(s.activeUnit.eventId);

            if (ev && ev.x === x && ev.y === y) {
                // Click own tile → stay in place, open action menu
                beginSelectAction();
                return;
            }

            const inRange = s.moveTiles.some(t => t.x === x && t.y === y);
            if (inRange) {
                moveUnit(s.activeUnit, x, y);
                return;
            }

            // Click another unmoved ally → switch selection
            const other = s.units.find(u => {
                if (u.team !== "ally" || u.moved || !u.alive || u === s.activeUnit) return false;
                const ev2 = $gameMap.event(u.eventId);
                return ev2 && ev2.x === x && ev2.y === y;
            });
            if (other) { selectUnit(other); return; }

            // Click an enemy within move+attack range → auto-move and attack
            const clickedEnemy = s.units.find(u => {
                if (!u.alive || u.team === s.activeUnit.team) return false;
                const uev = $gameMap.event(u.eventId);
                return uev && uev.x === x && uev.y === y;
            });
            if (clickedEnemy) {
                const result = findBestAttackPosition(s.activeUnit, clickedEnemy);
                if (result) {
                    s.pendingAttackTarget = clickedEnemy;
                    if (result.stayInPlace) {
                        beginSelectAction();  // already adjacent, attack immediately
                    } else {
                        moveUnit(s.activeUnit, result.tile.x, result.tile.y);
                    }
                    return;
                }
            }

            cancelSelect();

        } else if (s.phase === "selectTarget") {
            const target = s.attackTiles.find(t => t.x === x && t.y === y);
            if (target) {
                executeAttack(s.activeUnit, target.unit);
                if (s.active) finishUnitTurn();
            }
        }
    }

    // =========================================================================
    // Plugin commands
    // =========================================================================

    PluginManager.registerCommand(PLUGIN_NAME, "StartCombat", () => startCombat());
    PluginManager.registerCommand(PLUGIN_NAME, "EndCombat",   () => endCombat("abort"));

    // =========================================================================
    // Game_System: initialize state slot on new game
    // =========================================================================

    const _Game_System_initialize = Game_System.prototype.initialize;
    Game_System.prototype.initialize = function() {
        _Game_System_initialize.call(this);
        this._wiaState = newState();
    };

    // =========================================================================
    // Sprite_TacticalOverlay
    // =========================================================================

    function Sprite_TacticalOverlay() { this.initialize(...arguments); }
    Sprite_TacticalOverlay.prototype = Object.create(Sprite.prototype);
    Sprite_TacticalOverlay.prototype.constructor = Sprite_TacticalOverlay;

    Sprite_TacticalOverlay.prototype.initialize = function() {
        Sprite.prototype.initialize.call(this);
        this._version = -1;
        this.z = 7;
        this._makeBitmap();
    };

    Sprite_TacticalOverlay.prototype._makeBitmap = function() {
        const w = Math.max($gameMap.width()  * $gameMap.tileWidth(),  1);
        const h = Math.max($gameMap.height() * $gameMap.tileHeight(), 1);
        this.bitmap = new Bitmap(w, h);
    };

    Sprite_TacticalOverlay.prototype.update = function() {
        Sprite.prototype.update.call(this);
        this.x = -$gameMap.displayX() * $gameMap.tileWidth();
        this.y = -$gameMap.displayY() * $gameMap.tileHeight();
        const v = getState().version;
        if (v !== this._version) { this._version = v; this._redraw(); }
    };

    Sprite_TacticalOverlay.prototype._redraw = function() {
        const tw = $gameMap.tileWidth(),  th = $gameMap.tileHeight();
        const bw = $gameMap.width() * tw, bh = $gameMap.height() * th;
        if (!this.bitmap || this.bitmap.width !== bw || this.bitmap.height !== bh) this._makeBitmap();
        this.bitmap.clear();

        const s = getState();
        if (!s.active) return;

        for (const t of s.previewAttackZoneTiles) this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_ATTACK);
        for (const t of s.previewMoveTiles)       this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_MOVE);
        if (s.previewUnit) {
            const pev = $gameMap.event(s.previewUnit.eventId);
            if (pev) this.bitmap.fillRect(pev.x * tw, pev.y * th, tw, th, COLOR_ACTIVE);
        }
        for (const t of s.attackZoneTiles) this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_ATTACK);
        for (const t of s.moveTiles)       this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_MOVE);

        if (s.activeUnit) {
            const ev = $gameMap.event(s.activeUnit.eventId);
            if (ev) this.bitmap.fillRect(ev.x * tw, ev.y * th, tw, th, COLOR_ACTIVE);
        }

        for (const u of s.units) {
            if (u.moved && u.alive) {
                const ev = $gameMap.event(u.eventId);
                if (ev) this.bitmap.fillRect(ev.x * tw, ev.y * th, tw, th, COLOR_MOVED);
            }
        }
    };

    const _Spriteset_Map_createLowerLayer = Spriteset_Map.prototype.createLowerLayer;
    Spriteset_Map.prototype.createLowerLayer = function() {
        _Spriteset_Map_createLowerLayer.call(this);
        this._wiaOverlay = new Sprite_TacticalOverlay();
        this._tilemap.addChild(this._wiaOverlay);
    };

    // =========================================================================
    // Window_TacticalHUD
    // =========================================================================

    function Window_TacticalHUD() { this.initialize(...arguments); }
    Window_TacticalHUD.prototype = Object.create(Window_Base.prototype);
    Window_TacticalHUD.prototype.constructor = Window_TacticalHUD;

    Window_TacticalHUD.prototype.initialize = function(rect) {
        Window_Base.prototype.initialize.call(this, rect);
        this._cachedText = null;
        this.hide();
    };

    Window_TacticalHUD.prototype.setText = function(text) {
        if (this._cachedText === text) return;
        this._cachedText = text;
        this.contents.clear();
        if (text) { this.drawText(text, 0, 0, this.innerWidth, "center"); this.show(); }
        else this.hide();
    };

    function getHudText() {
        const s = getState();
        if (!s.active) return "";
        if (s.messageTimer > 0) return s.lastMessage;
        switch (s.phase) {
            case "selectUnit":   return "Player Phase  —  Click a unit";
            case "selectMove":   return "Select destination  (click unit to wait  |  Esc to cancel)";
            case "moving":       return "Moving…";
            case "selectAction": return "Select action";
            case "selectTarget": return "Select target  (Esc to cancel)";
            case "enemyPhase":
            case "enemyMoving":  return "Enemy Phase";
            default: return "";
        }
    }

    // =========================================================================
    // Window_ActionMenu  (Attack / Wait)
    // =========================================================================

    function Window_ActionMenu() { this.initialize(...arguments); }
    Window_ActionMenu.prototype = Object.create(Window_Command.prototype);
    Window_ActionMenu.prototype.constructor = Window_ActionMenu;

    Window_ActionMenu.prototype.initialize = function(rect) {
        Window_Command.prototype.initialize.call(this, rect);
        this.hide();
        this.deactivate();
    };

    Window_ActionMenu.prototype.makeCommandList = function() {
        const hasTargets = getState().attackTiles.length > 0;
        this.addCommand("Attack", "attack", hasTargets);
        this.addCommand("Wait",   "wait",   true);
    };

    // =========================================================================
    // Window_TacticalUnitCard
    // Top-right card: compact by default (portrait + name + HP).
    // Right-clicking a unit expands it downward to show all combat stats.
    // =========================================================================

    function Window_TacticalUnitCard() { this.initialize(...arguments); }
    Window_TacticalUnitCard.prototype = Object.create(Window_Base.prototype);
    Window_TacticalUnitCard.prototype.constructor = Window_TacticalUnitCard;

    Window_TacticalUnitCard.prototype.initialize = function(rect, expandedH) {
        Window_Base.prototype.initialize.call(this, rect);
        this._unit        = null;
        this._cachedHp    = null;
        this._expanded    = false;
        this._compactH    = rect.height;
        this._expandedH   = expandedH;
        this.hide();
    };

    Window_TacticalUnitCard.prototype.setUnit = function(unit) {
        const hp = unit?.battler?.hp ?? null;
        if (this._unit === unit && this._cachedHp === hp) return;
        if (this._unit !== unit && this._expanded) this._setExpanded(false); // collapse on unit switch
        this._unit     = unit;
        this._cachedHp = hp;
        this.refresh();
    };

    Window_TacticalUnitCard.prototype.toggleExpand = function() {
        if (!this._unit?.battler) return;
        this._setExpanded(!this._expanded);
    };

    Window_TacticalUnitCard.prototype.collapse = function() {
        if (this._expanded) this._setExpanded(false);
    };

    Window_TacticalUnitCard.prototype._setExpanded = function(expanded) {
        this._expanded = expanded;
        const h = expanded ? this._expandedH : this._compactH;
        this.move(this.x, this.y, this.width, h);
        this.createContents();
        this.refresh();
    };

    Window_TacticalUnitCard.prototype.refresh = function() {
        this.contents.clear();
        const unit = this._unit;
        if (!unit?.battler) { this.hide(); return; }
        this.show();

        const b    = unit.battler;
        const lh   = this.lineHeight();
        // Portrait fills the compact section height regardless of expansion
        const faceW = 80;
        const faceH = this._compactH - this.padding * 2;
        const textX = faceW + 8;
        const textW = this.innerWidth - textX;

        // Portrait
        if (b.isActor()) {
            const bmp = ImageManager.loadFace(b.faceName());
            if (bmp.isReady()) {
                const pw = ImageManager.faceWidth, ph = ImageManager.faceHeight;
                const sx = (b.faceIndex() % 4) * pw;
                const sy = Math.floor(b.faceIndex() / 4) * ph;
                this.contents.blt(bmp, sx, sy, pw, ph, 0, 0, faceW, faceH);
            }
        } else {
            this.contents.fillRect(0, 0, faceW, faceH, "#333333");
            this.drawText("?", 0, (faceH - lh) / 2, faceW, "center");
        }

        // Name
        this.drawText(b.name(), textX, 0, textW);

        // HP bar
        const barY = lh + 2, barH = 16;
        const ratio    = Math.max(0, Math.min(1, b.hp / b.mhp));
        const barColor = ratio > 0.5 ? "#4caf50" : ratio > 0.25 ? "#ff9800" : "#e53935";
        this.contents.fillRect(textX, barY, textW,                     barH, "#111111");
        this.contents.fillRect(textX, barY, Math.floor(textW * ratio), barH, barColor);

        // HP value
        this.changeTextColor(ColorManager.normalColor());
        this.drawText(`${b.hp} / ${b.mhp}`, textX, barY + barH + 2, textW);
        this.resetTextColor();

        if (!this._expanded) return;

        // Divider
        const divY = faceH + 8;
        this.contents.fillRect(0, divY, this.innerWidth, 1, "#555555");

        // Level (actors only) — shown in expanded section
        if (b.isActor()) {
            this.changeTextColor(ColorManager.systemColor());
            this.drawText("Lv " + b.level, 0, divY + 4, this.innerWidth, "right");
            this.resetTextColor();
        }

        // Stats grid: ATK / DEF / MAT / MDF / AGI / LUK
        const statsY = divY + lh;
        const colW   = Math.floor(this.innerWidth / 2);
        const stats  = [
            ["ATK", b.atk], ["DEF", b.def],
            ["MAT", b.mat], ["MDF", b.mdf],
            ["AGI", b.agi], ["LUK", b.luk],
        ];
        for (let i = 0; i < stats.length; i++) {
            const [label, value] = stats[i];
            const x = (i % 2) * colW;
            const y = statsY + Math.floor(i / 2) * lh;
            this.changeTextColor(ColorManager.systemColor());
            this.drawText(label, x, y, colW * 0.55);
            this.resetTextColor();
            this.drawText(String(value), x + colW * 0.55, y, colW * 0.45, "right");
        }
    };

    // =========================================================================
    // Window_CombatPreview
    // Bottom-center forecast shown when hovering an enemy with a unit selected.
    // =========================================================================

    function Window_CombatPreview() { this.initialize(...arguments); }
    Window_CombatPreview.prototype = Object.create(Window_Base.prototype);
    Window_CombatPreview.prototype.constructor = Window_CombatPreview;

    Window_CombatPreview.prototype.initialize = function(rect) {
        Window_Base.prototype.initialize.call(this, rect);
        this._preview = null;
        this.hide();
    };

    Window_CombatPreview.prototype.setPreview = function(preview) {
        if (this._preview === preview) return;
        this._preview = preview;
        if (preview) { this.refresh(); this.show(); }
        else this.hide();
    };

    Window_CombatPreview.prototype.refresh = function() {
        this.contents.clear();
        const p = this._preview;
        if (!p) return;

        const W   = this.innerWidth;
        const mid = Math.floor(W / 2);
        const lh  = this.lineHeight();
        const ab  = p.attacker.battler;
        const db  = p.defender.battler;

        // Row 0 — names + triangle indicator
        const triLabel = p.tri > 0 ? "▲" : p.tri < 0 ? "▼" : "vs";
        const triColor = p.tri > 0 ? "#4caf50" : p.tri < 0 ? "#e53935" : ColorManager.normalColor();
        this.changeTextColor(ColorManager.systemColor());
        this.drawText(ab.name(), 0, 0, mid - 4, "left");
        this.changeTextColor(triColor);
        this.drawText(triLabel, 0, 0, W, "center");
        this.changeTextColor(ColorManager.systemColor());
        this.drawText(db.name(), mid + 4, 0, mid - 4, "right");
        this.resetTextColor();

        // Row 1 — HP
        this.drawText(`HP  ${ab.hp} / ${ab.mhp}`, 0, lh, mid - 4, "left");
        this.drawText(`${db.hp} / ${db.mhp}  HP`, mid + 4, lh, mid - 4, "right");

        // Row 2 — DMG / HIT
        this.drawText(`DMG  ${p.atkDmg}`, 0, lh * 2, mid * 0.55, "left");
        this.drawText(`HIT  ${p.atkHit}%`, mid * 0.55, lh * 2, mid * 0.45, "left");
        this.drawText(p.defDmg !== null ? `${p.defDmg}  DMG` : "—", mid + 4, lh * 2, mid - 4, "right");

        // Row 3 — CRIT / weapon
        this.drawText(`CRIT  ${p.atkCrit}%`, 0, lh * 3, mid * 0.55, "left");
        this.changeTextColor(ColorManager.systemColor());
        this.drawText(p.atkWeapon || "Unarmed", mid * 0.55, lh * 3, mid * 0.45, "left");
        this.resetTextColor();
        if (p.defDmg !== null) {
            this.drawText(`${p.defCrit}%  CRIT`, mid + 4, lh * 3, mid * 0.55, "right");
            this.changeTextColor(ColorManager.systemColor());
            this.drawText(p.defWeapon || "Unarmed", W - mid * 0.45, lh * 3, mid * 0.45, "right");
            this.resetTextColor();
        }
    };

    // =========================================================================
    // Scene_Map: windows
    // =========================================================================

    const _Scene_Map_createAllWindows = Scene_Map.prototype.createAllWindows;
    Scene_Map.prototype.createAllWindows = function() {
        _Scene_Map_createAllWindows.call(this);

        // HUD banner at the bottom
        const hudH = this.calcWindowHeight(1, false);
        this._wiaHUD = new Window_TacticalHUD(
            new Rectangle(0, Graphics.boxHeight - hudH, Graphics.boxWidth, hudH)
        );
        this.addWindow(this._wiaHUD);

        // Action menu centered on screen
        const menuW = 200;
        const menuH = this.calcWindowHeight(2, true);
        const menuX = Math.floor((Graphics.boxWidth  - menuW) / 2);
        const menuY = Math.floor((Graphics.boxHeight - menuH) / 2);
        this._wiaActionMenu = new Window_ActionMenu(new Rectangle(menuX, menuY, menuW, menuH));
        this._wiaActionMenu.setHandler("attack", this._onTacticalAttack.bind(this));
        this._wiaActionMenu.setHandler("wait",   this._onTacticalWait.bind(this));
        this._wiaActionMenu.setHandler("cancel", this._onTacticalWait.bind(this));
        this.addWindow(this._wiaActionMenu);

        // Combat preview forecast — bottom center
        const previewW = 480;
        const previewH = this.calcWindowHeight(4, false);
        const previewX = Math.floor((Graphics.boxWidth - previewW) / 2);
        const previewY = Graphics.boxHeight - previewH - hudH;
        this._wiaCombatPreview = new Window_CombatPreview(
            new Rectangle(previewX, previewY, previewW, previewH)
        );
        this.addWindow(this._wiaCombatPreview);

        // Unit card — top-right, expands downward on right-click
        const cardW     = 260;
        const compactH  = this.calcWindowHeight(3, false);
        const expandedH = compactH + 8 + this.calcWindowHeight(4, false); // +divider +lv +3 stat rows
        this._wiaUnitCard = new Window_TacticalUnitCard(
            new Rectangle(Graphics.boxWidth - cardW, 0, cardW, compactH),
            expandedH
        );
        this.addWindow(this._wiaUnitCard);
    };

    // Returns the unit to display in the card:
    // active unit takes priority, otherwise whatever the mouse is over.
    Scene_Map.prototype._getDisplayUnit = function() {
        const s = getState();
        if (!s.active) return null;
        if (s.activeUnit)  return s.activeUnit;
        if (s.previewUnit) return s.previewUnit;
        const hx = $gameMap.canvasToMapX(TouchInput.x);
        const hy = $gameMap.canvasToMapY(TouchInput.y);
        return s.units.find(u => {
            if (!u.alive) return false;
            const ev = $gameMap.event(u.eventId);
            return ev && ev.x === hx && ev.y === hy;
        }) || null;
    };

    Scene_Map.prototype._onTacticalAttack = function() {
        const s = getState();
        this._wiaActionMenu.hide();
        this._wiaActionMenu.deactivate();
        if (s.attackTiles.length === 1) {
            // Single target — attack immediately
            executeAttack(s.activeUnit, s.attackTiles[0].unit);
            if (s.active) finishUnitTurn();
        } else {
            // Multiple targets — let player click one
            s.phase = "selectTarget";
            bump();
        }
    };

    Scene_Map.prototype._onTacticalWait = function() {
        this._wiaActionMenu.hide();
        this._wiaActionMenu.deactivate();
        finishUnitTurn();
    };

    // =========================================================================
    // Scene_Map: update hooks
    // =========================================================================

    // Block normal "click to walk" while in combat
    const _Scene_Map_processMapTouch = Scene_Map.prototype.processMapTouch;
    Scene_Map.prototype.processMapTouch = function() {
        if (getState().active) return;
        _Scene_Map_processMapTouch.call(this);
    };

    // Block the default right-click menu while in combat
    const _Scene_Map_isMenuCalled = Scene_Map.prototype.isMenuCalled;
    Scene_Map.prototype.isMenuCalled = function() {
        if (getState().active) return false;
        return _Scene_Map_isMenuCalled.call(this);
    };

    const _Scene_Map_update = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function() {
        _Scene_Map_update.call(this);
        if (this._wiaHUD)      this._wiaHUD.setText(getHudText());
        if (this._wiaUnitCard) this._wiaUnitCard.setUnit(this._getDisplayUnit());
        const s = getState();
        if (!s.active && this._wiaUnitCard?._expanded) this._wiaUnitCard.collapse();
        if (s.active) {
            if (s.messageTimer > 0) s.messageTimer--;
            this._updateTactical();
        }
        if (this._wiaCombatPreview) {
            const preview = this._getCombatPreview();
            if (!preview) this._cachedCombatPreview = null;
            this._wiaCombatPreview.setPreview(preview);
        }
    };

    Scene_Map.prototype._getCombatPreview = function() {
        const s = getState();
        if (!s.active || !s.activeUnit || s.activeUnit.team !== "ally") return null;
        if (s.phase !== "selectMove" && s.phase !== "selectAction") return null;

        const hx = $gameMap.canvasToMapX(TouchInput.x);
        const hy = $gameMap.canvasToMapY(TouchInput.y);
        const enemy = s.units.find(u => {
            if (u.team !== "enemy" || !u.alive) return false;
            const ev = $gameMap.event(u.eventId);
            return ev && ev.x === hx && ev.y === hy;
        });
        if (!enemy) return null;

        // Cache: don't rebuild if attacker+defender haven't changed
        const cached = this._cachedCombatPreview;
        if (cached && cached.attacker === s.activeUnit && cached.defender === enemy) return cached;
        this._cachedCombatPreview = buildCombatPreview(s.activeUnit, enemy);
        return this._cachedCombatPreview;
    };

    Scene_Map.prototype._updateTactical = function() {
        const s = getState();

        // Show / hide the action menu based on phase
        if (this._wiaActionMenu) {
            const inAction = s.phase === "selectAction";
            if (inAction && !this._wiaActionMenu.visible) {
                this._wiaActionMenu.refresh();
                this._wiaActionMenu.show();
                this._wiaActionMenu.activate();
                this._wiaActionMenu.select(0);
            } else if (!inAction && this._wiaActionMenu.visible) {
                this._wiaActionMenu.hide();
                this._wiaActionMenu.deactivate();
            }
        }

        // Player unit walking — wait for animation, then open action menu
        if (s.phase === "moving") {
            if (s.activeUnit) {
                const ev = $gameMap.event(s.activeUnit.eventId);
                if (ev && !ev._moveRouteForcing && !ev.isMoving()) beginSelectAction();
            }
            return;
        }

        // Enemy unit walking — wait for animation, then attack if adjacent
        if (s.phase === "enemyMoving") {
            if (s.activeUnit) {
                const ev = $gameMap.event(s.activeUnit.eventId);
                if (ev && !ev._moveRouteForcing && !ev.isMoving()) {
                    setUnitsThrough(false, "enemy");
                    const adj = canAttack(s.activeUnit) ? buildAttackTiles(s.activeUnit) : [];
                    if (adj.length > 0) executeAttack(s.activeUnit, adj[0].unit);
                    s.activeUnit.moved = true;
                    s.activeUnit = null;
                    if (s.active) processNextEnemy();
                }
            }
            return;
        }

        // Enemy phase banner — wait, then start processing enemies
        if (s.phase === "enemyPhase") {
            if (s.enemyTimer > 0) {
                s.enemyTimer--;
                if (s.enemyTimer === 0) processNextEnemy();
            }
            return;
        }

        // Action menu is open — it handles its own input, don't interfere
        if (s.phase === "selectAction") return;

        // Right-click on a unit: expand/collapse the unit card onto that unit
        if (TouchInput.isCancelled()) {
            const rx = $gameMap.canvasToMapX(TouchInput.x);
            const ry = $gameMap.canvasToMapY(TouchInput.y);
            const hovered = s.units.find(u => {
                if (!u.alive) return false;
                const ev = $gameMap.event(u.eventId);
                return ev && ev.x === rx && ev.y === ry;
            }) || null;
            if (hovered && this._wiaUnitCard) {
                if (this._wiaUnitCard._unit !== hovered) this._wiaUnitCard.setUnit(hovered);
                this._wiaUnitCard.toggleExpand();
            }
        }

        // Left-click: collapse the card, then handle the click normally
        if (TouchInput.isTriggered() && this._wiaUnitCard?._expanded) {
            this._wiaUnitCard.collapse();
        }

        // Player input: selectUnit / selectMove / selectTarget
        if (s.phase === "selectTarget" && Input.isTriggered("cancel")) {
            s.phase = "selectAction";
            bump();
            return;
        }
        if (s.phase === "selectMove" && Input.isTriggered("cancel")) {
            cancelSelect();
            return;
        }
        if (TouchInput.isTriggered()) {
            onTileClick(
                $gameMap.canvasToMapX(TouchInput.x),
                $gameMap.canvasToMapY(TouchInput.y)
            );
        }
    };

})();
