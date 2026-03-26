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
    const COLOR_MOVE   = "rgba(80, 140, 255, 0.4)";
    const COLOR_ATTACK = "rgba(255, 80, 80, 0.45)";
    const COLOR_ACTIVE = "rgba(110, 255, 140, 0.5)";
    const COLOR_MOVED  = "rgba(80, 80, 80, 0.45)";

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
            moveTiles:   [],    // [{ x, y }]
            moveParents: {},    // "x,y" -> { x, y, dir }
            attackTiles: [],    // [{ x, y, unit }]
            enemyQueue:  [],    // enemies still to act this phase
            enemyTimer:  0,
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
            return { team: "ally", partyIndex: parseInt(am[1]), move: m ? parseInt(m[1]) : 4 };
        }
        const em = note.match(/<unit:enemy:(\d+)>/i);
        if (em) {
            const m = note.match(/<move:(\d+)>/i);
            return { team: "enemy", enemyId: parseInt(em[1]), move: m ? parseInt(m[1]) : 4 };
        }
        return null;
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

                // Opposing units block movement; friendly units can be passed through
                const occ = occupantAt(nx, ny, unit);
                if (occ && occ.team !== unit.team) continue;

                // Non-through map events that aren't tactical units block movement
                const blocked = $gameMap.eventsXyNt(nx, ny).some(e => !tacticalIds.has(e.eventId()));
                if (blocked) continue;

                dist[key]    = cur.d + 1;
                parents[key] = { x: cur.x, y: cur.y, dir };
                tiles.push({ x: nx, y: ny });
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
    // Attack tiles: adjacent tiles containing a live opposing unit
    // =========================================================================

    function buildAttackTiles(unit) {
        const s  = getState();
        const ev = $gameMap.event(unit.eventId);
        if (!ev) return [];
        const tiles = [];
        for (const dir of DIRS) {
            const tx = ev.x + DIR_DX[dir];
            const ty = ev.y + DIR_DY[dir];
            const target = s.units.find(u => {
                if (!u.alive || u.team === unit.team) return false;
                const tev = $gameMap.event(u.eventId);
                return tev && tev.x === tx && tev.y === ty;
            });
            if (target) tiles.push({ x: tx, y: ty, unit: target });
        }
        return tiles;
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
            const tags = parseUnitNote(ev.event().note || "");
            if (!tags) continue;
            if (tags.team === "ally") {
                const battler = members[tags.partyIndex];
                if (!battler) {
                    console.warn(`Wia_Tactical: no party member at index ${tags.partyIndex} for event ${ev.eventId()} — is the party set up?`);
                    continue;
                }
                s.units.push({ eventId: ev.eventId(), team: "ally",
                               move: tags.move, moved: false, alive: true, battler });
            } else {
                s.units.push({ eventId: ev.eventId(), team: "enemy",
                               move: tags.move, moved: false, alive: true,
                               battler: new Game_Enemy(tags.enemyId, 0, 0) });
            }
        }

        // Hide player and followers during combat
        s._savedTransparent = $gamePlayer.isTransparent();
        $gamePlayer.setTransparent(true);
        const followers = $gamePlayer.followers().data();
        s._savedFollowerOpacities = followers.map(f => f.opacity());
        followers.forEach(f => f.setOpacity(0));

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
        Object.assign(s, newState());
        bump();
    }

    // =========================================================================
    // Combat: player unit actions
    // =========================================================================

    function selectUnit(unit) {
        const s = getState();
        s.activeUnit  = unit;
        const { tiles, parents } = buildReachable(unit);
        s.moveTiles   = tiles;
        s.moveParents = parents;
        s.phase = "selectMove";
        bump();
    }

    function cancelSelect() {
        const s = getState();
        s.activeUnit  = null;
        s.moveTiles   = [];
        s.moveParents = {};
        s.phase = "selectUnit";
        bump();
    }

    function moveUnit(unit, destX, destY) {
        const s  = getState();
        const ev = $gameMap.event(unit.eventId);
        const dirs = buildPath(s.moveParents, ev.x, ev.y, destX, destY);
        const list = dirs.map(d => ({ code: DIR_TO_ROUTE[d] }));
        list.push({ code: ROUTE_END });
        ev.forceMoveRoute({ list, repeat: false, skippable: false, wait: true });
        s.phase = "moving";
        bump();
    }

    // Called when player unit finishes moving (or stays in place)
    function beginSelectAction() {
        const s = getState();
        s.moveTiles   = [];
        s.moveParents = {};
        s.attackTiles = buildAttackTiles(s.activeUnit);
        s.phase = "selectAction";
        bump();
    }

    function finishUnitTurn() {
        const s = getState();
        if (s.activeUnit) s.activeUnit.moved = true;
        s.activeUnit  = null;
        s.moveTiles   = [];
        s.moveParents = {};
        s.attackTiles = [];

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

    function executeAttack(attacker, defender) {
        const s = getState();
        const action = new Game_Action(attacker.battler);
        action.setAttack();
        action.apply(defender.battler);

        const dmg   = defender.battler.result().hpDamage;
        const alive = defender.battler.isAlive();

        if (!alive) {
            defender.alive = false;
            const ev = $gameMap.event(defender.eventId);
            if (ev) { ev.setOpacity(0); ev.setThrough(true); }
        }

        s.lastMessage  = `${attacker.battler.name()} → ${defender.battler.name()}: ${dmg} dmg${alive ? "" : "  (KO!)"}`;
        s.messageTimer = 180;  // show result for 3 seconds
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
        const adjTargets = buildAttackTiles(enemy);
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

    // Returns the reachable tile closest to (targetX, targetY),
    // only if it is strictly closer than the unit's current position.
    function findBestTileToward(reachableTiles, targetX, targetY, movingUnit) {
        const ev      = $gameMap.event(movingUnit.eventId);
        const curDist = Math.abs(ev.x - targetX) + Math.abs(ev.y - targetY);
        let best = null, bestDist = curDist;

        for (const tile of reachableTiles) {
            if (occupantAt(tile.x, tile.y, movingUnit)) continue;  // can't land on occupied tile
            const dist = Math.abs(tile.x - targetX) + Math.abs(tile.y - targetY);
            if (dist < bestDist) { bestDist = dist; best = tile; }
        }
        return best;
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
            if (unit) selectUnit(unit);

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
            if (other) selectUnit(other);
            else cancelSelect();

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

        for (const t of s.moveTiles)   this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_MOVE);
        for (const t of s.attackTiles) this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_ATTACK);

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
    // Scene_Map: windows
    // =========================================================================

    const _Scene_Map_createAllWindows = Scene_Map.prototype.createAllWindows;
    Scene_Map.prototype.createAllWindows = function() {
        _Scene_Map_createAllWindows.call(this);

        // HUD banner at top
        const hudH = this.calcWindowHeight(1, false);
        this._wiaHUD = new Window_TacticalHUD(new Rectangle(0, 0, Graphics.boxWidth, hudH));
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

    const _Scene_Map_update = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function() {
        _Scene_Map_update.call(this);
        if (this._wiaHUD) this._wiaHUD.setText(getHudText());
        const s = getState();
        if (s.active) {
            if (s.messageTimer > 0) s.messageTimer--;
            this._updateTactical();
        }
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
                    const adj = buildAttackTiles(s.activeUnit);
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
