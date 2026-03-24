/*:
 * @target MZ
 * @plugindesc v1.0 Tactical combat pivot for current-map encounters in Wia.
 * @author Codex
 *
 * @command RegisterUnit
 * @text Register Unit
 *
 * @arg eventId
 * @type number
 * @min 1
 * @default 1
 * @text Event ID
 *
 * @arg battlerType
 * @type select
 * @option actor
 * @option enemy
 * @default actor
 * @text Battler Type
 *
 * @arg battlerId
 * @type number
 * @min 1
 * @default 1
 * @text Battler ID
 *
 * @arg team
 * @type select
 * @option ally
 * @option enemy
 * @default ally
 * @text Team
 *
 * @arg control
 * @type select
 * @option player
 * @option ai
 * @default player
 * @text Control
 *
 * @arg moveRange
 * @type number
 * @min 1
 * @default 4
 * @text Move Range
 *
 * @arg attackSkillId
 * @type skill
 * @default 1
 * @text Attack Skill
 *
 * @command StartTacticalCombat
 * @text Start Tactical Combat
 *
 * @arg objective
 * @type select
 * @option defeatAll
 * @option survive
 * @default defeatAll
 * @text Objective
 *
 * @command EndTacticalCombat
 * @text End Tactical Combat
 *
 * @arg result
 * @type select
 * @option victory
 * @option defeat
 * @option aborted
 * @default victory
 * @text Result
 *
 * @command ClearTacticalUnits
 * @text Clear Tactical Units
 *
 * @help
 * Wia_TacticalCombat
 * ------------------
 * Starts a tactical encounter on the current map when called from an event.
 *
 * Plugin commands:
 * - RegisterUnit
 * - StartTacticalCombat
 * - EndTacticalCombat
 * - ClearTacticalUnits
 *
 * Optional event note tags:
 * <tacticalTeam:ally>
 * <tacticalTeam:enemy>
 * <tacticalBattler:actor:1>
 * <tacticalBattler:enemy:1>
 * <tacticalControl:player>
 * <tacticalControl:ai>
 * <tacticalMove:4>
 * <tacticalSkill:1>
 *
 * Trigger combat from a map event:
 * 1. Register units with plugin commands, or configure note tags on the events.
 * 2. Call StartTacticalCombat from the event that starts the encounter.
 * 3. Tactical combat runs on the same map until victory, defeat, or EndTacticalCombat.
 */

(() => {
    "use strict";

    const pluginName = "Wia_TacticalCombat";
    const DIRECTIONS = [2, 4, 6, 8];
    const DIRECTION_STEPS = {
        2: { x: 0, y: 1, route: Game_Character.ROUTE_MOVE_DOWN },
        4: { x: -1, y: 0, route: Game_Character.ROUTE_MOVE_LEFT },
        6: { x: 1, y: 0, route: Game_Character.ROUTE_MOVE_RIGHT },
        8: { x: 0, y: -1, route: Game_Character.ROUTE_MOVE_UP }
    };
    const TEAM_COLORS = {
        ally: [64, 160, 255, 64],
        enemy: [255, 80, 80, 64],
        active: [120, 255, 120, 96],
        exhausted: [96, 96, 96, 96]
    };
    const OVERLAY_COLORS = {
        move: "rgba(80, 140, 255, 0.35)",
        attack: "rgba(255, 90, 90, 0.35)",
        active: "rgba(110, 255, 140, 0.45)"
    };

    const emptyCombatState = () => ({
        active: false,
        mapId: 0,
        objective: "defeatAll",
        result: null,
        units: [],
        unitOrder: [],
        activeEventId: "",
        round: 0,
        phase: "idle",
        moveTiles: [],
        moveParents: {},
        attackTiles: [],
        pendingAction: null,
        lastActionSummary: "",
        playerTransparent: false,
        followerVisibilities: [],
        version: 0
    });

    const numberArg = (value, fallback = 0) => {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    };

    const stringArg = (value, fallback = "") => {
        return value ? String(value).trim() : fallback;
    };

    const tacticalState = () => ($gameSystem ? $gameSystem.tacticalCombatState() : null);

    function Window_TacticalHelp() {
        this.initialize(...arguments);
    }

    Window_TacticalHelp.prototype = Object.create(Window_Base.prototype);
    Window_TacticalHelp.prototype.constructor = Window_TacticalHelp;

    Window_TacticalHelp.prototype.initialize = function(rect) {
        Window_Base.prototype.initialize.call(this, rect);
        this._text = "";
        this.hide();
    };

    Window_TacticalHelp.prototype.setText = function(text) {
        const value = text || "";
        if (this._text !== value) {
            this._text = value;
            this.refresh();
        }
        if (value) {
            this.show();
        } else {
            this.hide();
        }
    };

    Window_TacticalHelp.prototype.refresh = function() {
        this.contents.clear();
        this.drawText(this._text, 0, 0, this.innerWidth);
    };

    function Window_TacticalStatus() {
        this.initialize(...arguments);
    }

    Window_TacticalStatus.prototype = Object.create(Window_Base.prototype);
    Window_TacticalStatus.prototype.constructor = Window_TacticalStatus;

    Window_TacticalStatus.prototype.initialize = function(rect) {
        Window_Base.prototype.initialize.call(this, rect);
        this._payload = "";
        this.hide();
    };

    Window_TacticalStatus.prototype.setPayload = function(text) {
        const value = text || "";
        if (this._payload !== value) {
            this._payload = value;
            this.refresh();
        }
        if (value) {
            this.show();
        } else {
            this.hide();
        }
    };

    Window_TacticalStatus.prototype.refresh = function() {
        this.contents.clear();
        if (!this._payload) {
            return;
        }
        const lines = this._payload.split("\n");
        for (let index = 0; index < lines.length; index++) {
            this.drawText(lines[index], 0, this.lineHeight() * index, this.innerWidth);
        }
    };

    function Sprite_TacticalOverlay() {
        this.initialize(...arguments);
    }

    Sprite_TacticalOverlay.prototype = Object.create(Sprite.prototype);
    Sprite_TacticalOverlay.prototype.constructor = Sprite_TacticalOverlay;

    Sprite_TacticalOverlay.prototype.initialize = function() {
        Sprite.prototype.initialize.call(this);
        this._version = -1;
        this.z = 7;
        this.refreshBitmap();
    };

    Sprite_TacticalOverlay.prototype.refreshBitmap = function() {
        const width = Math.max(1, $gameMap.width() * $gameMap.tileWidth());
        const height = Math.max(1, $gameMap.height() * $gameMap.tileHeight());
        this.bitmap = new Bitmap(width, height);
    };

    Sprite_TacticalOverlay.prototype.update = function() {
        Sprite.prototype.update.call(this);
        if (!this.bitmap) {
            this.refreshBitmap();
        }
        const state = tacticalState();
        const version = state ? state.version : -1;
        if (version !== this._version || this.needsBitmapResize()) {
            this._version = version;
            this.redraw();
        }
    };

    Sprite_TacticalOverlay.prototype.needsBitmapResize = function() {
        return (
            !this.bitmap ||
            this.bitmap.width !== $gameMap.width() * $gameMap.tileWidth() ||
            this.bitmap.height !== $gameMap.height() * $gameMap.tileHeight()
        );
    };

    Sprite_TacticalOverlay.prototype.redraw = function() {
        this.refreshBitmap();
        const state = tacticalState();
        if (!state || !state.active) {
            return;
        }
        const tileWidth = $gameMap.tileWidth();
        const tileHeight = $gameMap.tileHeight();
        for (const tile of state.moveTiles) {
            this.bitmap.fillRect(tile.x * tileWidth, tile.y * tileHeight, tileWidth, tileHeight, OVERLAY_COLORS.move);
        }
        for (const tile of state.attackTiles) {
            this.bitmap.fillRect(tile.x * tileWidth, tile.y * tileHeight, tileWidth, tileHeight, OVERLAY_COLORS.attack);
        }
        const activeUnit = $gameSystem.activeTacticalUnit();
        if (activeUnit && activeUnit.alive) {
            const event = $gameSystem.tacticalCharacter(activeUnit);
            if (event) {
                this.bitmap.fillRect(
                    event.x * tileWidth,
                    event.y * tileHeight,
                    tileWidth,
                    tileHeight,
                    OVERLAY_COLORS.active
                );
            }
        }
    };

    PluginManager.registerCommand(pluginName, "RegisterUnit", args => {
        const mapId = $gameMap.mapId();
        const registration = {
            eventId: numberArg(args.eventId, 0),
            battlerType: stringArg(args.battlerType, "actor").toLowerCase(),
            battlerId: numberArg(args.battlerId, 1),
            team: stringArg(args.team, "ally").toLowerCase(),
            control: stringArg(args.control, "player").toLowerCase(),
            moveRange: Math.max(1, numberArg(args.moveRange, 4)),
            attackSkillId: numberArg(args.attackSkillId, 1)
        };
        $gameSystem.registerTacticalUnit(mapId, registration);
    });

    PluginManager.registerCommand(pluginName, "StartTacticalCombat", args => {
        $gameSystem.startTacticalCombat({
            mapId: $gameMap.mapId(),
            objective: stringArg(args.objective, "defeatAll")
        });
    });

    PluginManager.registerCommand(pluginName, "EndTacticalCombat", args => {
        $gameSystem.endTacticalCombat(stringArg(args.result, "aborted"));
    });

    PluginManager.registerCommand(pluginName, "ClearTacticalUnits", () => {
        $gameSystem.clearTacticalUnits($gameMap.mapId());
    });

    const _Game_System_initialize = Game_System.prototype.initialize;
    Game_System.prototype.initialize = function() {
        _Game_System_initialize.call(this);
        this.initTacticalCombatSystem();
    };

    Game_System.prototype.initTacticalCombatSystem = function() {
        this._wiaTacticalRegistrations = {};
        this._wiaTacticalCombat = emptyCombatState();
    };

    Game_System.prototype.tacticalCombatState = function() {
        if (!this._wiaTacticalCombat) {
            this.initTacticalCombatSystem();
        }
        return this._wiaTacticalCombat;
    };

    Game_System.prototype.isTacticalMode = function() {
        return this.tacticalCombatState().active;
    };

    Game_System.prototype.bumpTacticalVersion = function() {
        const state = this.tacticalCombatState();
        state.version += 1;
    };

    Game_System.prototype.registerTacticalUnit = function(mapId, registration) {
        if (!this._wiaTacticalRegistrations) {
            this.initTacticalCombatSystem();
        }
        if (!this._wiaTacticalRegistrations[mapId]) {
            this._wiaTacticalRegistrations[mapId] = {};
        }
        this._wiaTacticalRegistrations[mapId][registration.eventId] = registration;
    };

    Game_System.prototype.clearTacticalUnits = function(mapId) {
        if (!this._wiaTacticalRegistrations) {
            this.initTacticalCombatSystem();
        }
        this._wiaTacticalRegistrations[mapId] = {};
    };

    Game_System.prototype.currentTacticalRegistrations = function(mapId) {
        const manual = this._wiaTacticalRegistrations?.[mapId] || {};
        const merged = {};
        for (const key of Object.keys(manual)) {
            merged[key] = Object.assign({}, manual[key]);
        }
        for (const event of $gameMap.events()) {
            const tagged = parseTacticalEventTags(event.event());
            if (tagged) {
                tagged.eventId = event.eventId();
                merged[event.eventId()] = Object.assign({}, merged[event.eventId()] || {}, tagged);
            }
        }
        return Object.values(merged).sort((left, right) => left.eventId - right.eventId);
    };

    Game_System.prototype.startTacticalCombat = function(config) {
        const state = this.tacticalCombatState();
        if (state.active) {
            return false;
        }
        const units = this.buildTacticalUnits(config.mapId);
        if (!units.length) {
            state.lastActionSummary = "Tactical combat could not start: no units were registered.";
            return false;
        }
        const teams = [...new Set(units.filter(unit => unit.alive).map(unit => unit.team))];
        if (teams.length < 2) {
            state.lastActionSummary = "Tactical combat needs at least one ally and one enemy.";
            return false;
        }
        this._wiaTacticalCombat = emptyCombatState();
        const nextState = this.tacticalCombatState();
        nextState.active = true;
        nextState.mapId = config.mapId;
        nextState.objective = config.objective || "defeatAll";
        nextState.units = units;
        nextState.unitOrder = units.map(unit => unit.key);
        nextState.playerTransparent = $gamePlayer.isTransparent();
        nextState.followerVisibilities = $gamePlayer.followers().data().map(follower => follower.isTransparent());
        if (!units.some(unit => unit.characterType === "player")) {
            $gamePlayer.setTransparent(true);
        }
        for (const follower of $gamePlayer.followers().data()) {
            follower.setTransparent(true);
        }
        $gameTemp.clearDestination();
        this.beginNextTacticalTurn(true);
        return true;
    };

    Game_System.prototype.buildTacticalUnits = function(mapId) {
        const registrations = this.currentTacticalRegistrations(mapId);
        const units = [];
        for (const registration of registrations) {
            const normalized = normalizeRegistration(registration);
            const character = tacticalCharacterFromRegistration(normalized);
            if (!character) {
                continue;
            }
            const battler = createBattler(normalized);
            if (!battler) {
                continue;
            }
            battler.recoverAll();
            units.push({
                key: tacticalUnitKey(normalized),
                eventId: normalized.eventId,
                characterType: normalized.eventId === 0 ? "player" : "event",
                team: normalized.team,
                control: normalized.control,
                battlerType: normalized.battlerType,
                battlerId: normalized.battlerId,
                moveRange: normalized.moveRange,
                attackSkillId: normalized.attackSkillId,
                battler: battler,
                originalOpacity: character.opacity(),
                originalThrough: character.isThrough(),
                moved: false,
                acted: false,
                turnDone: false,
                alive: battler.isAlive()
            });
            character.setOpacity(255);
            character.setThrough(false);
        }
        return units;
    };

    Game_System.prototype.endTacticalCombat = function(result) {
        const state = this.tacticalCombatState();
        if (!state.active) {
            return;
        }
        state.result = result || "aborted";
        state.active = false;
        state.phase = "idle";
        state.moveTiles = [];
        state.moveParents = {};
        state.attackTiles = [];
        state.pendingAction = null;
        for (const unit of state.units) {
            const character = this.tacticalCharacter(unit);
            if (character) {
                character.setOpacity(unit.originalOpacity);
                character.setThrough(unit.originalThrough);
            }
        }
        $gamePlayer.setTransparent(state.playerTransparent);
        const followers = $gamePlayer.followers().data();
        for (let index = 0; index < followers.length; index++) {
            const visible = state.followerVisibilities[index];
            followers[index].setTransparent(visible === undefined ? false : visible);
        }
        this.bumpTacticalVersion();
    };

    Game_System.prototype.tacticalUnits = function() {
        return this.tacticalCombatState().units || [];
    };

    Game_System.prototype.activeTacticalUnit = function() {
        const activeEventId = this.tacticalCombatState().activeEventId;
        return this.tacticalUnitByKey(activeEventId);
    };

    Game_System.prototype.tacticalUnitByEventId = function(eventId) {
        return this.tacticalUnits().find(unit => unit.eventId === eventId) || null;
    };

    Game_System.prototype.tacticalUnitByKey = function(key) {
        return this.tacticalUnits().find(unit => unit.key === key) || null;
    };

    Game_System.prototype.tacticalCharacter = function(unit) {
        if (!unit) {
            return null;
        }
        return unit.characterType === "player" ? $gamePlayer : $gameMap.event(unit.eventId);
    };

    Game_System.prototype.tacticalUnitForCharacter = function(character) {
        if (!character) {
            return null;
        }
        if (character === $gamePlayer) {
            return this.tacticalUnits().find(unit => unit.characterType === "player") || null;
        }
        if (typeof character.eventId === "function") {
            return this.tacticalUnitByEventId(character.eventId());
        }
        return null;
    };

    Game_System.prototype.tacticalUnitAt = function(x, y) {
        return (
            this.tacticalUnits().find(unit => {
                if (!unit.alive) {
                    return false;
                }
                const character = this.tacticalCharacter(unit);
                return character && character.x === x && character.y === y;
            }) || null
        );
    };

    Game_System.prototype.beginNextTacticalTurn = function(newRoundAllowed) {
        const state = this.tacticalCombatState();
        if (!state.active) {
            return;
        }
        if (this.checkTacticalEndConditions()) {
            return;
        }
        const available = state.unitOrder
            .map(eventId => this.tacticalUnitByKey(eventId))
            .filter(unit => unit && unit.alive && !unit.turnDone);
        if (!available.length) {
            if (!newRoundAllowed) {
                return;
            }
            for (const unit of state.units) {
                unit.turnDone = !unit.alive;
                unit.moved = false;
                unit.acted = false;
            }
            state.round += 1;
            this.beginNextTacticalTurn(false);
            return;
        }
        const nextUnit = available[0];
        nextUnit.moved = false;
        nextUnit.acted = false;
        state.activeEventId = nextUnit.key;
        state.pendingAction = null;
        state.lastActionSummary = `${battlerName(nextUnit)} is acting.`;
        if (nextUnit.control === "player") {
            this.preparePlayerTurn();
        } else {
            state.phase = "enemy";
            state.moveTiles = [];
            state.moveParents = {};
            state.attackTiles = [];
            this.bumpTacticalVersion();
        }
    };

    Game_System.prototype.preparePlayerTurn = function() {
        const state = this.tacticalCombatState();
        const unit = this.activeTacticalUnit();
        if (!unit) {
            return;
        }
        const movement = buildReachableTiles(unit);
        state.phase = "move";
        state.moveTiles = movement.tiles;
        state.moveParents = movement.parents;
        state.attackTiles = [];
        this.bumpTacticalVersion();
    };

    Game_System.prototype.beginAttackPhase = function() {
        const state = this.tacticalCombatState();
        const unit = this.activeTacticalUnit();
        if (!unit) {
            return;
        }
        state.phase = "attack";
        state.moveTiles = [];
        state.moveParents = {};
        state.attackTiles = this.attackTilesForUnit(unit);
        if (!state.attackTiles.length) {
            this.finishActiveUnitTurn();
            return;
        }
        this.bumpTacticalVersion();
    };

    Game_System.prototype.attackTilesForUnit = function(unit) {
        const event = this.tacticalCharacter(unit);
        if (!event) {
            return [];
        }
        const tiles = [];
        for (const direction of DIRECTIONS) {
            const step = DIRECTION_STEPS[direction];
            const x = $gameMap.roundX(event.x + step.x);
            const y = $gameMap.roundY(event.y + step.y);
            const target = this.tacticalUnitAt(x, y);
            if (target && target.team !== unit.team && target.alive) {
                tiles.push({ x, y });
            }
        }
        return tiles;
    };

    Game_System.prototype.finishActiveUnitTurn = function() {
        const unit = this.activeTacticalUnit();
        if (!unit) {
            return;
        }
        unit.turnDone = true;
        unit.moved = true;
        unit.acted = true;
        const state = this.tacticalCombatState();
        state.phase = "idle";
        state.moveTiles = [];
        state.moveParents = {};
        state.attackTiles = [];
        state.pendingAction = null;
        this.bumpTacticalVersion();
        if (!this.checkTacticalEndConditions()) {
            this.beginNextTacticalTurn(true);
        }
    };

    Game_System.prototype.checkTacticalEndConditions = function() {
        const units = this.tacticalUnits().filter(unit => unit.alive);
        const allies = units.filter(unit => unit.team === "ally");
        const enemies = units.filter(unit => unit.team === "enemy");
        if (!allies.length) {
            this.endTacticalCombat("defeat");
            return true;
        }
        if (!enemies.length) {
            this.endTacticalCombat("victory");
            return true;
        }
        return false;
    };

    Game_System.prototype.performPlayerTileSelection = function(x, y) {
        const state = this.tacticalCombatState();
        const unit = this.activeTacticalUnit();
        if (!state.active || !unit || unit.control !== "player") {
            return;
        }
        if (state.phase === "move") {
            const event = this.tacticalCharacter(unit);
            if (!event) {
                return;
            }
            if (x === event.x && y === event.y) {
                this.beginAttackPhase();
                return;
            }
            if (state.moveTiles.some(tile => tile.x === x && tile.y === y)) {
                const path = reconstructPath(state.moveParents, event.x, event.y, x, y);
                if (path.length) {
                    moveEventAlongPath(event, path);
                    unit.moved = true;
                    state.phase = "moving";
                    state.pendingAction = { type: "playerMove" };
                    state.moveTiles = [];
                    state.moveParents = {};
                    this.bumpTacticalVersion();
                }
            }
        } else if (state.phase === "attack") {
            const target = this.tacticalUnitAt(x, y);
            if (target && target.team !== unit.team) {
                this.executeAttack(unit, target);
            } else {
                this.finishActiveUnitTurn();
            }
        }
    };

    Game_System.prototype.cancelPlayerAction = function() {
        const state = this.tacticalCombatState();
        if (!state.active) {
            return;
        }
        if (state.phase === "move" || state.phase === "attack") {
            this.finishActiveUnitTurn();
        }
    };

    Game_System.prototype.updateTacticalFlow = function() {
        const state = this.tacticalCombatState();
        if (!state.active) {
            return;
        }
        const activeUnit = this.activeTacticalUnit();
        const activeEvent = activeUnit ? this.tacticalCharacter(activeUnit) : null;
        if (state.phase === "moving" && activeEvent && !activeEvent.isMoving()) {
            state.pendingAction = null;
            this.beginAttackPhase();
            return;
        }
        if (state.phase === "enemy") {
            this.runEnemyTurn();
            return;
        }
        if (state.phase === "enemyMoving" && activeEvent && !activeEvent.isMoving()) {
            const target = state.pendingAction?.targetEventId
                ? this.tacticalUnitByKey(state.pendingAction.targetEventId)
                : null;
            state.pendingAction = null;
            if (target && target.alive && this.areUnitsAdjacent(activeUnit, target)) {
                this.executeAttack(activeUnit, target);
            } else {
                this.finishActiveUnitTurn();
            }
        }
    };

    Game_System.prototype.runEnemyTurn = function() {
        const state = this.tacticalCombatState();
        const unit = this.activeTacticalUnit();
        if (!unit || unit.control !== "ai") {
            return;
        }
        const target = this.closestOpponent(unit);
        if (!target) {
            this.finishActiveUnitTurn();
            return;
        }
        if (this.areUnitsAdjacent(unit, target)) {
            this.executeAttack(unit, target);
            return;
        }
        const movement = buildReachableTiles(unit);
        const choice = chooseBestEnemyTile(unit, target, movement.tiles);
        const event = this.tacticalCharacter(unit);
        if (choice && event && (choice.x !== event.x || choice.y !== event.y)) {
            const path = reconstructPath(movement.parents, event.x, event.y, choice.x, choice.y);
            if (path.length) {
                moveEventAlongPath(event, path);
                state.phase = "enemyMoving";
                state.pendingAction = { type: "enemyMove", targetEventId: target.key };
                state.moveTiles = [];
                state.moveParents = {};
                state.attackTiles = [];
                this.bumpTacticalVersion();
                return;
            }
        }
        if (this.areUnitsAdjacent(unit, target)) {
            this.executeAttack(unit, target);
        } else {
            this.finishActiveUnitTurn();
        }
    };

    Game_System.prototype.closestOpponent = function(unit) {
        const opponents = this.tacticalUnits().filter(candidate => candidate.alive && candidate.team !== unit.team);
        if (!opponents.length) {
            return null;
        }
        const event = this.tacticalCharacter(unit);
        return opponents
            .map(candidate => ({
                unit: candidate,
                distance: tacticalDistance(event, this.tacticalCharacter(candidate))
            }))
            .sort((left, right) => left.distance - right.distance)[0].unit;
    };

    Game_System.prototype.areUnitsAdjacent = function(leftUnit, rightUnit) {
        const leftEvent = this.tacticalCharacter(leftUnit);
        const rightEvent = this.tacticalCharacter(rightUnit);
        return tacticalDistance(leftEvent, rightEvent) === 1;
    };

    Game_System.prototype.executeAttack = function(subjectUnit, targetUnit) {
        const state = this.tacticalCombatState();
        const subject = subjectUnit?.battler;
        const target = targetUnit?.battler;
        if (!subject || !target || !subject.isAlive() || !target.isAlive()) {
            this.finishActiveUnitTurn();
            return;
        }
        const action = new Game_Action(subject, false);
        const skillId = subjectUnit.attackSkillId || 1;
        action.setSkill(skillId);
        action.apply(target);
        subject.onAllActionsEnd();
        target.onAllActionsEnd();
        targetUnit.alive = target.isAlive();
        const damage = target.result().hpDamage || 0;
        state.lastActionSummary = `${battlerName(subjectUnit)} used ${skillName(skillId)} on ${battlerName(targetUnit)} (${damage} HP).`;
        if (!target.isAlive()) {
            const targetEvent = this.tacticalCharacter(targetUnit);
            if (targetEvent) {
                targetEvent.setOpacity(160);
                targetEvent.setThrough(true);
            }
            state.lastActionSummary = `${battlerName(subjectUnit)} defeated ${battlerName(targetUnit)}.`;
        }
        state.attackTiles = [];
        this.bumpTacticalVersion();
        if (!this.checkTacticalEndConditions()) {
            this.finishActiveUnitTurn();
        }
    };

    const _Game_Player_canMove = Game_Player.prototype.canMove;
    Game_Player.prototype.canMove = function() {
        if ($gameSystem?.isTacticalMode()) {
            return false;
        }
        return _Game_Player_canMove.call(this);
    };

    const _Game_Event_updateSelfMovement = Game_Event.prototype.updateSelfMovement;
    Game_Event.prototype.updateSelfMovement = function() {
        if ($gameSystem?.isTacticalMode()) {
            return;
        }
        _Game_Event_updateSelfMovement.call(this);
    };

    const _Scene_Map_isMenuEnabled = Scene_Map.prototype.isMenuEnabled;
    Scene_Map.prototype.isMenuEnabled = function() {
        if ($gameSystem?.isTacticalMode()) {
            return false;
        }
        return _Scene_Map_isMenuEnabled.call(this);
    };

    const _Scene_Map_updateEncounter = Scene_Map.prototype.updateEncounter;
    Scene_Map.prototype.updateEncounter = function() {
        if ($gameSystem?.isTacticalMode()) {
            return;
        }
        _Scene_Map_updateEncounter.call(this);
    };

    const _Scene_Map_createAllWindows = Scene_Map.prototype.createAllWindows;
    Scene_Map.prototype.createAllWindows = function() {
        _Scene_Map_createAllWindows.call(this);
        this.createTacticalWindows();
    };

    Scene_Map.prototype.createTacticalWindows = function() {
        const helpRect = new Rectangle(0, 0, Graphics.boxWidth, this.calcWindowHeight(1, false));
        const statusHeight = this.calcWindowHeight(2, false);
        const statusRect = new Rectangle(0, Graphics.boxHeight - statusHeight, Graphics.boxWidth, statusHeight);
        this._tacticalHelpWindow = new Window_TacticalHelp(helpRect);
        this._tacticalStatusWindow = new Window_TacticalStatus(statusRect);
        this.addWindow(this._tacticalHelpWindow);
        this.addWindow(this._tacticalStatusWindow);
    };

    const _Scene_Map_update = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function() {
        _Scene_Map_update.call(this);
        this.updateTacticalScene();
    };

    Scene_Map.prototype.updateTacticalScene = function() {
        const state = tacticalState();
        if (!state || !state.active) {
            if (this._tacticalHelpWindow) {
                this._tacticalHelpWindow.setText("");
            }
            if (this._tacticalStatusWindow) {
                this._tacticalStatusWindow.setPayload("");
            }
            return;
        }
        $gameSystem.updateTacticalFlow();
        this.updateTacticalWindows();
        if (Input.isTriggered("cancel")) {
            $gameSystem.cancelPlayerAction();
        }
        if (TouchInput.isTriggered() && !this.isAnyButtonPressed()) {
            const x = $gameMap.canvasToMapX(TouchInput.x);
            const y = $gameMap.canvasToMapY(TouchInput.y);
            $gameSystem.performPlayerTileSelection(x, y);
        }
    };

    Scene_Map.prototype.updateTacticalWindows = function() {
        const state = tacticalState();
        const unit = $gameSystem.activeTacticalUnit();
        const phaseText = tacticalPhaseText(state.phase);
        const summary = state.lastActionSummary || "";
        this._tacticalHelpWindow.setText(summary ? `${phaseText} ${summary}` : phaseText);
        if (!unit) {
            this._tacticalStatusWindow.setPayload("");
            return;
        }
        const battler = unit.battler;
        const payload = [
            `${battlerName(unit)}  Team: ${unit.team}  Control: ${unit.control}`,
            `HP ${battler.hp}/${battler.mhp}  Move ${unit.moveRange}  Skill ${skillName(unit.attackSkillId)}`
        ].join("\n");
        this._tacticalStatusWindow.setPayload(payload);
    };

    const _Spriteset_Map_createLowerLayer = Spriteset_Map.prototype.createLowerLayer;
    Spriteset_Map.prototype.createLowerLayer = function() {
        _Spriteset_Map_createLowerLayer.call(this);
        this.createTacticalOverlay();
    };

    Spriteset_Map.prototype.createTacticalOverlay = function() {
        this._tacticalOverlaySprite = new Sprite_TacticalOverlay();
        this._tilemap.addChild(this._tacticalOverlaySprite);
    };

    const _Sprite_Character_updateOther = Sprite_Character.prototype.updateOther;
    Sprite_Character.prototype.updateOther = function() {
        _Sprite_Character_updateOther.call(this);
        if (!$gameSystem?.isTacticalMode() || !this._character) {
            this.setBlendColor([0, 0, 0, 0]);
            return;
        }
        const unit = $gameSystem.tacticalUnitForCharacter(this._character);
        if (!unit) {
            this.setBlendColor([0, 0, 0, 0]);
            return;
        }
        if (!unit.alive) {
            this.setBlendColor(TEAM_COLORS.exhausted);
        } else if ($gameSystem.activeTacticalUnit()?.eventId === unit.eventId) {
            this.setBlendColor(TEAM_COLORS.active);
        } else {
            this.setBlendColor(TEAM_COLORS[unit.team] || [0, 0, 0, 0]);
        }
    };

    function parseTacticalEventTags(eventData) {
        const note = eventData?.note || "";
        if (!note.includes("<tactical")) {
            return null;
        }
        const registration = {};
        const battlerMatch = note.match(/<tacticalBattler:(actor|enemy):(\d+)>/i);
        if (battlerMatch) {
            registration.battlerType = battlerMatch[1].toLowerCase();
            registration.battlerId = numberArg(battlerMatch[2], 1);
        }
        const teamMatch = note.match(/<tacticalTeam:(ally|enemy)>/i);
        if (teamMatch) {
            registration.team = teamMatch[1].toLowerCase();
        }
        const controlMatch = note.match(/<tacticalControl:(player|ai)>/i);
        if (controlMatch) {
            registration.control = controlMatch[1].toLowerCase();
        }
        const moveMatch = note.match(/<tacticalMove:(\d+)>/i);
        if (moveMatch) {
            registration.moveRange = numberArg(moveMatch[1], 4);
        }
        const skillMatch = note.match(/<tacticalSkill:(\d+)>/i);
        if (skillMatch) {
            registration.attackSkillId = numberArg(skillMatch[1], 1);
        }
        return registration.battlerType && registration.battlerId ? registration : null;
    }

    function normalizeRegistration(registration) {
        const team = registration.team === "enemy" ? "enemy" : "ally";
        const battlerType = registration.battlerType === "enemy" ? "enemy" : "actor";
        const controlDefault = team === "enemy" ? "ai" : "player";
        const control = registration.control === "ai" || registration.control === "player"
            ? registration.control
            : controlDefault;
        return {
            eventId: numberArg(registration.eventId, 0),
            battlerType: battlerType,
            battlerId: Math.max(1, numberArg(registration.battlerId, 1)),
            team: team,
            control: control,
            moveRange: Math.max(1, numberArg(registration.moveRange, 4)),
            attackSkillId: Math.max(1, numberArg(registration.attackSkillId, 1))
        };
    }

    function createBattler(registration) {
        if (registration.battlerType === "enemy") {
            return new Game_Enemy(registration.battlerId, 0, 0);
        }
        return $gameActors.actor(registration.battlerId);
    }

    function tacticalUnitKey(registration) {
        return registration.eventId === 0 ? "player" : `event:${registration.eventId}`;
    }

    function tacticalCharacterFromRegistration(registration) {
        return registration.eventId === 0 ? $gamePlayer : $gameMap.event(registration.eventId);
    }

    function battlerName(unit) {
        return unit?.battler?.name ? unit.battler.name() : "Unknown";
    }

    function skillName(skillId) {
        return $dataSkills[skillId]?.name || "Attack";
    }

    function tacticalPhaseText(phase) {
        switch (phase) {
            case "move":
                return "Select a tile or click the active unit to skip movement.";
            case "moving":
                return "Unit is moving.";
            case "attack":
                return "Select an adjacent enemy or press cancel to end the turn.";
            case "enemy":
            case "enemyMoving":
                return "Enemy phase.";
            default:
                return "Tactical combat.";
        }
    }

    function tacticalDistance(leftEvent, rightEvent) {
        if (!leftEvent || !rightEvent) {
            return Number.MAX_SAFE_INTEGER;
        }
        return Math.abs(leftEvent.x - rightEvent.x) + Math.abs(leftEvent.y - rightEvent.y);
    }

    function buildReachableTiles(unit) {
        const event = $gameSystem.tacticalCharacter(unit);
        const result = {
            tiles: [],
            parents: {}
        };
        if (!event) {
            return result;
        }
        const startKey = `${event.x},${event.y}`;
        const distances = { [startKey]: 0 };
        const queue = [{ x: event.x, y: event.y }];
        while (queue.length) {
            const current = queue.shift();
            const currentKey = `${current.x},${current.y}`;
            const distance = distances[currentKey];
            if (distance >= unit.moveRange) {
                continue;
            }
            for (const direction of DIRECTIONS) {
                const next = nextTile(current.x, current.y, direction);
                const key = `${next.x},${next.y}`;
                if (distances[key] !== undefined) {
                    continue;
                }
                if (!canUnitOccupy(unit, next.x, next.y, current.x, current.y, direction)) {
                    continue;
                }
                distances[key] = distance + 1;
                result.parents[key] = { x: current.x, y: current.y, direction: direction };
                result.tiles.push({ x: next.x, y: next.y });
                queue.push(next);
            }
        }
        return result;
    }

    function nextTile(x, y, direction) {
        const step = DIRECTION_STEPS[direction];
        return {
            x: $gameMap.roundX(x + step.x),
            y: $gameMap.roundY(y + step.y)
        };
    }

    function canUnitOccupy(unit, x, y, fromX, fromY, direction) {
        if (!$gameMap.isValid(x, y)) {
            return false;
        }
        if (!$gameMap.isPassable(fromX, fromY, direction)) {
            return false;
        }
        const reverse = Game_Character.prototype.reverseDir(direction);
        if (!$gameMap.isPassable(x, y, reverse)) {
            return false;
        }
        const occupant = $gameSystem.tacticalUnitAt(x, y);
        if (occupant && occupant.eventId !== unit.eventId && occupant.alive) {
            return false;
        }
        const blockingEvents = $gameMap.eventsXyNt(x, y).filter(event => {
            if (unit.characterType === "event" && event.eventId() === unit.eventId) {
                return false;
            }
            const tacticalUnit = $gameSystem.tacticalUnitByEventId(event.eventId());
            if (tacticalUnit && !tacticalUnit.alive) {
                return false;
            }
            return !event.isThrough();
        });
        return blockingEvents.length === 0;
    }

    function reconstructPath(parents, startX, startY, targetX, targetY) {
        const path = [];
        let key = `${targetX},${targetY}`;
        while (parents[key]) {
            path.unshift(parents[key].direction);
            const parent = parents[key];
            key = `${parent.x},${parent.y}`;
        }
        if (!path.length && (startX !== targetX || startY !== targetY)) {
            return [];
        }
        return path;
    }

    function moveEventAlongPath(event, path) {
        const list = path.map(direction => ({
            code: DIRECTION_STEPS[direction].route,
            parameters: []
        }));
        list.push({ code: 0, parameters: [] });
        event.forceMoveRoute({
            list: list,
            repeat: false,
            skippable: false,
            wait: false
        });
    }

    function chooseBestEnemyTile(unit, target, tiles) {
        const unitEvent = $gameSystem.tacticalCharacter(unit);
        const targetEvent = $gameSystem.tacticalCharacter(target);
        const candidates = [{ x: unitEvent.x, y: unitEvent.y }].concat(tiles);
        return candidates.sort((left, right) => {
            const leftDistance = Math.abs(left.x - targetEvent.x) + Math.abs(left.y - targetEvent.y);
            const rightDistance = Math.abs(right.x - targetEvent.x) + Math.abs(right.y - targetEvent.y);
            return leftDistance - rightDistance;
        })[0];
    }
})();
