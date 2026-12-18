// Invert the remaining client-memory snapshots produced by CAPTURE_B capture_dll.cpp:
//   sign      GameEventStore            -> state.activities[id] (sign / versionSign / claims)
//   growup    NDaysActivityStore.nday   -> state.activities['70001'] (seven-day target ledger)
//   homeMap   HomeBuildData/HomeBlock   -> state.home (build layout + block list)
//   worldMap  WorldExploreStore/Map     -> state.exploration / worldMarks / discovered / world.points
// The official server pushes 10400 only for active cards and never sends exploration mission
// history at all, so these snapshots are the only source for the missing progress.
import { ensureHome } from '../src/home.js'

const uint = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff
const int = (n) => Number.isSafeInteger(n)
const arr = (v) => (Array.isArray(v) ? v : [])

function activityEntry(state, id, now) {
    return ((state.activities ??= {})[id] ??= {
        opened: now,
        claims: [],
        sign: { count: 0, time: 0, reward_count: 0 },
    })
}

// ---- sign: GameEventStore (events: id/type/start/end/quick/has/rewards[{id,state}]) ----
export function applySignMemory(state, tables, sign, now, report) {
    if (!sign || !Array.isArray(sign.events)) return
    const rewardById = new Map(tables.get('game_events_reward').map((row) => [row.id, row]))
    const out = { events: 0, created: 0, claimed: 0, versionSign: null, skipped: [] }
    for (const event of sign.events) {
        const row = tables.find('game_events', event.id)
        if (!row) {
            out.skipped.push(event.id)
            continue
        }
        out.events++
        const had = state.activities?.[row.id] !== undefined,
            entry = activityEntry(state, row.id, now)
        if (!had) out.created++
        entry.claims ??= []
        // m_rewardStateList: state 2 = rewarded (ARS_REWARDED). Only ids that exist as reward
        // rows of this activity may become claim receipts.
        for (const r of arr(event.rewards)) {
            if (Number(r?.state) !== 2) continue
            const conf = rewardById.get(r.id)
            if (!conf || conf.groupId !== row.id || entry.claims.includes(r.id)) continue
            entry.claims.push(r.id)
            out.claimed++
        }
        if (Number(event.quick) === 1) entry.quick_unlock_status = 1
        // GameEventData_DailySign (type 3): count / rewardCount / lastSignTime
        if (row.type === 3 && uint(event.count)) {
            entry.sign = {
                count: event.count,
                reward_count: Math.min(uint(event.rewardCount) ? event.rewardCount : 0, event.count),
                time: uint(event.lastSignTime) ? event.lastSignTime : event.count > 0 ? now : 0,
                hidden: false,
            }
        }
        // GameEventData_Attendance (type 1): count / time / show
        if (row.type === 1 && uint(event.count)) {
            entry.sign = {
                count: event.count,
                reward_count: Math.min(entry.sign?.reward_count ?? 0, event.count),
                time: uint(event.time) ? event.time : event.count > 0 ? now : 0,
                hidden: !event.show,
            }
        }
        // GameEventData_VersionSign (type 4): CurrMaxSignCount / RewardCount / LastSignTime.
        // src/activity-version-sign.js requires reward_count claims to form a 1..reward_count chain.
        if (row.type === 4 && uint(event.currMaxSignCount)) {
            const days = tables.get('game_events_day_attendance_2d').filter((d) => d.eventId === row.systemId)
            const maximum = days.length,
                count = Math.min(event.currMaxSignCount, maximum),
                reward_count = Math.min(uint(event.rewardCount) ? event.rewardCount : 0, count),
                time = uint(event.lastSignTime) && event.lastSignTime > 0 ? event.lastSignTime : count > 0 ? now : 0
            const claims = reward_count > 0 ? [{ from: 1, to: reward_count, time, key: null }] : []
            entry.versionSign = { version: 1, count, time: count > 0 ? time : 0, reward_count, claims }
            out.versionSign = { count, reward_count, time, maximum }
        }
    }
    report.sign = out
}

// ---- growup.nday: seven-day target ledger for the type-70 activity ----
export function applyNdayMemory(state, tables, nday, now, report) {
    if (!nday || !Array.isArray(nday.target2State)) return
    const row = tables.get('game_events').find((r) => r.type === 70)
    if (!row) return
    const targets = new Map(tables.get('seven_day_target').map((r) => [r.id, r])),
        groups = tables.get('seven_day_target_group').filter((g) => g.event_id === row.id),
        had = state.activities?.[row.id] !== undefined,
        entry = activityEntry(state, row.id, now)
    entry.nday_progress ??= {}
    entry.nday_finished = [...new Set(entry.nday_finished ?? [])]
    entry.nday_claims = [...new Set(entry.nday_claims ?? [])]
    entry.nday_totals = [...new Set(entry.nday_totals ?? [])]
    let finished = 0,
        claimed = 0,
        progress = 0,
        unknown = 0
    for (const t of nday.target2State) {
        const id = Number(t?.targetId)
        if (!targets.has(id)) {
            unknown++
            continue
        }
        const value = Math.max(0, Number(t.progress) | 0, Number(t.serverProgress) | 0),
            clientState = Number.isInteger(t.state) ? t.state : Number.isInteger(t.serverState) ? t.serverState : 0,
            serverState = Number.isInteger(t.serverState) ? t.serverState : clientState,
            state_ = Math.max(clientState, serverState),
            max = Math.max(0, Number(t.maxProgress) || Number(targets.get(id)?.param) || 0),
            bounded = max > 0 ? Math.min(value, max) : value
        if (bounded > (entry.nday_progress[id] ?? 0)) {
            entry.nday_progress[id] = bounded
            progress++
        }
        if (state_ >= 1 && !entry.nday_finished.includes(id)) {
            entry.nday_finished.push(id)
            finished++
        }
        if (state_ === 2 && !entry.nday_claims.includes(id)) {
            entry.nday_claims.push(id)
            claimed++
        }
    }
    for (const [id, state_] of Object.entries(nday.rewardStates ?? {})) {
        if (Number(state_) === 2 && uint(Number(id)) && Number(id) > 0 && !entry.nday_totals.includes(Number(id)))
            entry.nday_totals.push(Number(id))
    }
    // nday() derives unlock_day from day(now) - day(entry.opened) + 1, capped at the last group day.
    const unlockDay = Number(nday.unlockDay) | 0,
        maxDay = Math.max(...groups.map((g) => Number(g.day)), 0)
    if (!had && unlockDay > 1) entry.opened = now - (Math.min(unlockDay, maxDay || unlockDay) - 1) * 86400
    else if (had && unlockDay > 1 && groups.length) {
        const span = Math.min(unlockDay, maxDay) - 1
        if (now - (entry.opened ?? now) < span * 86400) entry.opened = now - span * 86400
    }
    const nonTopFinished = entry.nday_finished.filter((id) => targets.get(id) && !targets.get(id).isTop).length
    report.nday = {
        activity: row.id,
        targets: nday.target2State.length - unknown,
        unknown,
        finished: entry.nday_finished.length,
        claimed: entry.nday_claims.length,
        progress,
        totals: entry.nday_totals,
        unlockDay,
        clientTotalCompleteNum: Number(nday.totalCompleteNum) | 0,
        derivedNonTopFinished: nonTopFinished,
    }
}

// ---- homeMap: HomeBuildData layout + home block list ----
export function applyHomeMapMemory(state, tables, homeMap, now, report) {
    if (!homeMap || !Array.isArray(homeMap.builds)) return
    const home = ensureHome(tables, state),
        blocks = new Map(),
        blockRows = new Map(tables.get('home_block').map((row) => [row.id, row])),
        byGuid = new Map((home.builds ?? []).map((b) => [Number(b.guid), b]))
    let matched = 0,
        patched = 0,
        missing = []
    for (const b of homeMap.builds) {
        const guid = Number(b?.guid),
            build = byGuid.get(guid)
        if (!build) {
            missing.push(guid)
            continue
        }
        matched++
        build.locate ??= {}
        const fixes = []
        if (uint(b.block_id) && build.locate.block_id !== b.block_id) fixes.push(['block_id', b.block_id])
        if (uint(b.grid_id) && build.locate.anchor !== b.grid_id) fixes.push(['anchor', b.grid_id])
        if (Number.isInteger(b.rot) && b.rot >= 0 && b.rot <= 3 && (build.locate.direction ?? 0) !== b.rot)
            fixes.push(['direction', b.rot])
        for (const [key, value] of fixes) build.locate[key] = value
        if (fixes.length) patched++
        if (uint(b.status) && build.status !== undefined && build.status !== b.status) {
            build.status = b.status
            patched++
        }
        // Blocks not listed in the snapshot (the client list only carried the rest block) are
        // derived from the already-imported buildings in that block.
        if (uint(b.block_id) && b.block_id > 0) {
            const cur = blocks.get(b.block_id) ?? {
                block_id: b.block_id,
                group_type: blockRows.get(b.block_id)?.groupType ?? Number(b.group_type) | 0,
                level: 0,
            }
            cur.level = Math.max(cur.level, Number(b.level) | 0)
            blocks.set(b.block_id, cur)
        }
    }
    const listed = []
    for (const blk of arr(homeMap.blocks)) {
        if (!uint(blk?.block_id) || blk.block_id <= 0) continue
        listed.push({
            block_id: blk.block_id,
            group_type: Number(blk.group_type) | 0,
            level: Number(blk.level) | 0,
            ...(blk.rest ? { rest: true } : {}),
        })
        blocks.set(blk.block_id, {
            block_id: blk.block_id,
            group_type: Number(blk.group_type) | 0,
            level: Number(blk.level) | 0,
            ...(blk.rest ? { rest: true } : {}),
        })
    }
    home.blocks = [...blocks.values()].sort((a, b) => a.block_id - b.block_id)
    report.homeMap = {
        builds: homeMap.builds.length,
        matched,
        patched,
        missing,
        blocks: home.blocks,
        listedBlocks: listed.length,
        focusBlock: uint(homeMap.focus_block) ? homeMap.focus_block : 0,
    }
}

// ---- worldMap: WorldExploreStore (map levels + missions), marks, discoveries, waypoints ----
export function applyWorldMapMemory(state, tables, worldMap, now, report) {
    if (!worldMap || typeof worldMap !== 'object') return
    const out = {}
    const curves = new Map()
    for (const row of tables.get('explore_map_reward')) {
        if (!curves.has(row.mapId)) curves.set(row.mapId, [])
        curves.get(row.mapId).push(row)
    }
    for (const curve of curves.values()) curve.sort((a, b) => a.exploreLevel - b.exploreLevel)
    const missionRows = new Set(tables.get('explore').map((row) => row.id))
    if (Array.isArray(worldMap.explore) && worldMap.explore.length) {
        const map_info = []
        for (const e of worldMap.explore) {
            const mapId = Number(e?.map),
                curve = curves.get(mapId),
                lv = Number(e.lv) | 0,
                exp = Number(e.exp) | 0
            if (!uint(mapId) || mapId <= 0 || !curve || lv < 0 || lv > curve.length || exp < 0) continue
            const rewards = arr(e.rewards).filter((id) => uint(id) && curve.some((row) => row.id === id))
            map_info.push({
                map_id: mapId,
                lv,
                exp,
                time: uint(e.time) && e.time > 0 ? e.time : now,
                rewards,
            })
        }
        state.exploration ??= { map_info: [], mission_info: [] }
        state.exploration.map_info = map_info
        out.maps = map_info.map((m) => ({ map_id: m.map_id, lv: m.lv, exp: m.exp, rewards: m.rewards.length }))
    }
    if (Array.isArray(worldMap.missions) && worldMap.missions.length) {
        state.exploration ??= { map_info: [], mission_info: [] }
        const mission_info = [],
            seen = new Set()
        let skipped = 0
        for (const m of worldMap.missions) {
            const id = Number(m?.id)
            if (!missionRows.has(id) || seen.has(id)) {
                skipped++
                continue
            }
            seen.add(id)
            mission_info.push({ exploration_id: id, num: Math.max(0, Number(m.num) | 0), complete: !!m.complete })
        }
        state.exploration.mission_info = mission_info
        out.missions = { total: mission_info.length, complete: mission_info.filter((m) => m.complete).length, skipped }
    }
    if (Array.isArray(worldMap.mission_done) && worldMap.mission_done.length)
        out.missionDoneIgnored = worldMap.mission_done.length
    // scene_levels duplicates the per-map explore lv; report only.
    if (Array.isArray(worldMap.scene_levels) && worldMap.scene_levels.length) {
        const byMap = new Map((state.exploration?.map_info ?? []).map((m) => [m.map_id, m.lv]))
        out.sceneLevelsMatch = worldMap.scene_levels.every(([map, lv]) => byMap.get(map) === lv)
    }
    // Waypoints ride SCProtoWorldPointSync (9105) -> state.world.points; fill only when missing.
    if (Array.isArray(worldMap.waypoints) && worldMap.waypoints.length) {
        const points = arr(worldMap.waypoints).filter((id) => uint(id) && id > 0)
        state.world ??= {}
        if (!Array.isArray(state.world.points) || !state.world.points.length) state.world.points = [...points]
        out.waypoints = { memory: points.length, state: state.world.points.length, same: state.world.points.length === points.length }
    }
    // Marks / discovered objects normally arrive with 9126; fill from memory when absent.
    if (Array.isArray(worldMap.marks) && worldMap.marks.length) {
        if (!Array.isArray(state.worldMarks) || !state.worldMarks.length) {
            state.worldMarks = worldMap.marks.map((m) => ({
                guid: Number(m.guid) | 0,
                map_id: Number(m.map) | 0,
                mark_id: Number(m.mark_id) | 0,
                pos: `${Number(m.fx) || 0},${Number(m.fy) || 0},${Number(m.fz) || 0}`,
                notes: '',
                pos_x: Number(m.x) | 0,
                pos_y: Number(m.y) | 0,
                pos_z: Number(m.z) | 0,
                state: 0,
                area_id: 0,
                is_set_pos_y: !!m.set_y,
            }))
            state.worldMarkNextGuid = Math.max(1, ...state.worldMarks.map((m) => m.guid + 1))
        }
        out.marks = { memory: worldMap.marks.length, state: (state.worldMarks ?? []).length }
    }
    if (Array.isArray(worldMap.discovered) && worldMap.discovered.length) {
        if (!Array.isArray(state.worldDiscoveredObjects) || !state.worldDiscoveredObjects.length) {
            const seen = new Set()
            state.worldDiscoveredObjects = []
            for (const d of worldMap.discovered) {
                const map = Number(d.map) | 0,
                    obj = Number(d.obj) | 0
                if (!map || !obj || seen.has(`${map}:${obj}`)) continue
                seen.add(`${map}:${obj}`)
                state.worldDiscoveredObjects.push({ map_id: map, obj_id: obj })
            }
        }
        out.discovered = { memory: worldMap.discovered.length, state: (state.worldDiscoveredObjects ?? []).length }
    }
    report.worldMap = out
}

export function applyMemoryProgress(state, tables, memory, now) {
    const report = {}
    if (!memory || typeof memory !== 'object') return report
    now = Number.isFinite(now) && now > 0 ? Math.floor(now) : Math.floor(Date.now() / 1000)
    applySignMemory(state, tables, memory.sign, now, report)
    applyNdayMemory(state, tables, memory.growup?.nday ?? null, now, report)
    applyHomeMapMemory(state, tables, memory.homeMap, now, report)
    applyWorldMapMemory(state, tables, memory.worldMap, now, report)
    return report
}
