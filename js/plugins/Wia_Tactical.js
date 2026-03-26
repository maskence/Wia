/*:
 * @target MZ
 * @plugindesc v0.1 Tactical combat — Phase 1: Movement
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
 * Wia_Tactical v0.1 — Phase 1: Movement
 * =======================================
 * Mark map events as combat units using note tags:
 *
 *   <unit:ally>     unit belongs to the player team
 *   <unit:enemy>    unit belongs to the enemy team
 *   <move:4>        movement range in tiles (default: 4)
 *
 * Plugin Commands:
 *   StartCombat   — enter tactical mode (call from a map event)
 *   EndCombat     — exit tactical mode
 *
 * Player Phase:
 *   Click an ally unit to select it.
 *   Blue tiles show where it can move.
 *   Click a blue tile to move there (unit walks).
 *   Click the unit's own tile to wait in place.
 *   Press Escape / right-click to cancel selection.
 *   Once all allies have moved, Enemy Phase begins automatically.
 *   (Phase 1: enemies do nothing and turn passes back immediately.)
 */

(() => {
    "use strict";

    const PLUGIN_NAME = "Wia_Tactical";

    // RPG Maker directions: 2=down  4=left  6=right  8=up
    const DIRS    = [2, 4, 6, 8];
    const DIR_DX  = { 2: 0, 4: -1, 6: 1, 8:  0 };
    const DIR_DY  = { 2: 1, 4:  0, 6: 0, 8: -1 };
    const DIR_REV = { 2: 8, 4:  6, 6: 4, 8:  2 };  // opposite direction

    // Move-route command codes (Game_Character constants)
    const ROUTE_END        = 0;
    const ROUTE_MOVE_DOWN  = 1;
    const ROUTE_MOVE_LEFT  = 2;
    const ROUTE_MOVE_RIGHT = 3;
    const ROUTE_MOVE_UP    = 4;
    const DIR_TO_ROUTE = { 2: ROUTE_MOVE_DOWN, 4: ROUTE_MOVE_LEFT,
                           6: ROUTE_MOVE_RIGHT, 8: ROUTE_MOVE_UP };

    // Overlay colors
    const COLOR_MOVE   = "rgba(80, 140, 255, 0.4)";
    const COLOR_ACTIVE = "rgba(110, 255, 140, 0.5)";
    const COLOR_MOVED  = "rgba(80, 80, 80, 0.45)";

    // How many frames to show "Enemy Phase" banner before returning control
    const ENEMY_PHASE_DELAY = 60;

    // =========================================================================
    // State
    // =========================================================================

    function newState() {
        return {
            active:   false,
            phase:    "idle",   // idle | selectUnit | selectMove | moving | enemyPhase
            units:    [],       // { eventId, team, move, moved, alive }
            activeUnit:   null,
            moveTiles:    [],   // [{ x, y }]
            moveParents:  {},   // "x,y" -> { x, y, dir }
            enemyTimer:   0,    // countdown for enemy phase pause
            version:      0,    // bumped to trigger overlay redraw
            _savedTransparent:        false,
            _savedFollowerOpacities:  []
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
        const teamMatch = note.match(/<unit:(ally|enemy)>/i);
        if (!teamMatch) return null;
        const moveMatch = note.match(/<move:(\d+)>/i);
        return {
            team: teamMatch[1].toLowerCase(),
            move: moveMatch ? parseInt(moveMatch[1]) : 4
        };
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

                if (dist[key] !== undefined)                        continue;
                if (!$gameMap.isValid(nx, ny))                      continue;
                if (!$gameMap.isPassable(cur.x, cur.y, dir))        continue;  // can exit cur tile
                if (!$gameMap.isPassable(nx, ny, DIR_REV[dir]))     continue;  // can enter dest tile

                // Enemies block movement; allies can pass through allies
                const occ = occupantAt(nx, ny, unit);
                if (occ && occ.team !== unit.team) continue;

                // Regular (non-tactical) map events that aren't through also block movement
                const tacticalIds = new Set(getState().units.map(u => u.eventId));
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
    // Combat actions
    // =========================================================================

    function startCombat() {
        const s = getState();
        Object.assign(s, newState());
        s.active = true;
        s.units  = [];

        for (const ev of $gameMap.events()) {
            const tags = parseUnitNote(ev.event().note || "");
            if (!tags) continue;
            s.units.push({
                eventId: ev.eventId(),
                team:    tags.team,
                move:    tags.move,
                moved:   false,
                alive:   true
            });
        }

        s._savedTransparent = $gamePlayer.isTransparent();
        $gamePlayer.setTransparent(true);
        const followers = $gamePlayer.followers().data();
        s._savedFollowerOpacities = followers.map(f => f.opacity());
        followers.forEach(f => f.setOpacity(0));

        s.phase = "selectUnit";
        bump();
    }

    function endCombat() {
        const s = getState();
        $gamePlayer.setTransparent(s._savedTransparent);
        const followers = $gamePlayer.followers().data();
        s._savedFollowerOpacities.forEach((op, i) => {
            if (followers[i]) followers[i].setOpacity(op);
        });
        Object.assign(s, newState());
        bump();
    }

    function selectUnit(unit) {
        const s = getState();
        s.activeUnit = unit;
        const { tiles, parents } = buildReachable(unit);
        s.moveTiles  = tiles;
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

    function finishUnitTurn() {
        const s = getState();
        s.activeUnit.moved = true;
        s.activeUnit  = null;
        s.moveTiles   = [];
        s.moveParents = {};

        const allyUnits = s.units.filter(u => u.team === "ally" && u.alive);
        const allMoved  = allyUnits.every(u => u.moved);

        if (allMoved) {
            s.phase       = "enemyPhase";
            s.enemyTimer  = ENEMY_PHASE_DELAY;
        } else {
            s.phase = "selectUnit";
        }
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

            // Click own tile → wait (unit stays, turn ends)
            if (ev && ev.x === x && ev.y === y) {
                finishUnitTurn();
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
        }
    }

    // =========================================================================
    // Plugin commands
    // =========================================================================

    PluginManager.registerCommand(PLUGIN_NAME, "StartCombat", () => startCombat());
    PluginManager.registerCommand(PLUGIN_NAME, "EndCombat",   () => endCombat());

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
    // Draws colored rectangles on the tilemap to show move range and unit state.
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
        // Keep overlay aligned with the camera scroll.
        // Character sprites correct for displayX/Y themselves; we must do the same.
        this.x = -$gameMap.displayX() * $gameMap.tileWidth();
        this.y = -$gameMap.displayY() * $gameMap.tileHeight();
        const v = getState().version;
        if (v !== this._version) { this._version = v; this._redraw(); }
    };

    Sprite_TacticalOverlay.prototype._redraw = function() {
        const tw = $gameMap.tileWidth();
        const th = $gameMap.tileHeight();
        const bw = $gameMap.width()  * tw;
        const bh = $gameMap.height() * th;

        if (!this.bitmap || this.bitmap.width !== bw || this.bitmap.height !== bh) {
            this._makeBitmap();
        }
        this.bitmap.clear();

        const s = getState();
        if (!s.active) return;

        // Blue: reachable tiles
        for (const t of s.moveTiles) {
            this.bitmap.fillRect(t.x * tw, t.y * th, tw, th, COLOR_MOVE);
        }

        // Green: active (selected) unit
        if (s.activeUnit) {
            const ev = $gameMap.event(s.activeUnit.eventId);
            if (ev) this.bitmap.fillRect(ev.x * tw, ev.y * th, tw, th, COLOR_ACTIVE);
        }

        // Grey: units that have already moved this round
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
    // Single-line banner at the top of the screen showing the current phase.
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
        if (text) {
            this.drawText(text, 0, 0, this.innerWidth, "center");
            this.show();
        } else {
            this.hide();
        }
    };

    function getHudText() {
        const s = getState();
        if (!s.active) return "";
        switch (s.phase) {
            case "selectUnit":  return "Player Phase  —  Click a unit to select it";
            case "selectMove":  return "Select destination  (click unit's tile to wait  |  Esc to cancel)";
            case "moving":      return "Moving…";
            case "enemyPhase":  return "Enemy Phase";
            default: return "";
        }
    }

    const _Scene_Map_createAllWindows = Scene_Map.prototype.createAllWindows;
    Scene_Map.prototype.createAllWindows = function() {
        _Scene_Map_createAllWindows.call(this);
        const h = this.calcWindowHeight(1, false);
        this._wiaHUD = new Window_TacticalHUD(new Rectangle(0, 0, Graphics.boxWidth, h));
        this.addWindow(this._wiaHUD);
    };

    // =========================================================================
    // Scene_Map hooks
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
        if (getState().active) this._updateTactical();
    };

    Scene_Map.prototype._updateTactical = function() {
        const s = getState();

        // --- Moving phase: wait for the walking animation to finish ---
        if (s.phase === "moving") {
            if (s.activeUnit) {
                const ev = $gameMap.event(s.activeUnit.eventId);
                // _moveRouteForcing stays true while route is executing;
                // once both flags are clear the unit has fully arrived.
                if (ev && !ev._moveRouteForcing && !ev.isMoving()) {
                    finishUnitTurn();
                }
            }
            return;
        }

        // --- Enemy phase: show banner, then hand control back ---
        if (s.phase === "enemyPhase") {
            if (s.enemyTimer > 0) {
                s.enemyTimer--;
            } else {
                // Phase 1: enemies do nothing — reset moved flags and start new round
                s.units.forEach(u => u.moved = false);
                s.phase = "selectUnit";
                bump();
            }
            return;
        }

        // --- Player input (selectUnit / selectMove) ---
        if (s.phase === "selectUnit" || s.phase === "selectMove") {
            if (s.phase === "selectMove" && Input.isTriggered("cancel")) {
                cancelSelect();
                return;
            }
            if (TouchInput.isTriggered()) {
                const x = $gameMap.canvasToMapX(TouchInput.x);
                const y = $gameMap.canvasToMapY(TouchInput.y);
                onTileClick(x, y);
            }
        }
    };

})();
