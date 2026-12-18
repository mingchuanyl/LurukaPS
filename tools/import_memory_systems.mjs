// Invert the client-memory snapshots (achievements / journey(旅录) / battlePass(游记)) produced
// by CAPTURE_B capture_gate.dll into the server ledgers used by src/achievements.js,
// src/journey.js and src/battle-pass*.js.  The official server never pushes 9900/11880/18000,
// so the only source of truth is what the client store already holds in memory.
import { achievementCatalogue, achievementLedger } from '../src/achievements.js'
import { journeyLedger } from '../src/journey.js'
import { prepareBattlePass } from '../src/battle-pass.js'
import { prepareBattlePassTaskPeriods, battlePassTaskModel } from '../src/battle-pass-tasks.js'

function uint(n, max = 0xffffffff) {
    return Number.isSafeInteger(n) && n >= 0 && n <= max
}

export function applyMemorySystems(state, tables, memory, now) {
    const report = {}
    if (!memory || typeof memory !== 'object') return report
    now = Number.isFinite(now) && now > 0 ? Math.floor(now) : Math.floor(Date.now() / 1000)

    // ---- achievements: ledger {entries:{id:{value,finishTime,claimed,leafCounts?}},lastAwardPoint}
    if (memory.achievements && Array.isArray(memory.achievements.items)) {
        const model = achievementCatalogue(tables)
        const ledger = achievementLedger(state)
        const finishMap = new Map((memory.achievements.finish ?? []).map((r) => [r.id, r.time]))
        let n = 0, skipped = 0
        for (const item of memory.achievements.items) {
            const row = model.byId.get(item.id)
            if (!row) { skipped++; continue }
            const rule = model.rules.get(item.id)
            const counts = Array.isArray(item.counts) ? item.counts : []
            const entry = {
                value: 0,
                finishTime: 0,
                claimed: !!item.reward,
            }
            const conjunction = rule?.conditionProgram?.projection === 'all-one-vector' ? rule.conditionProgram : null
            if (conjunction && counts.length === conjunction.leaves.length && counts.every((v) => v === 0 || v === 1)) {
                entry.leafCounts = [...counts]
                entry.value = counts.reduce((a, b) => a + b, 0)
            } else if (rule?.supported) {
                const raw = Math.max(0, Number(counts[0] ?? 0) | 0)
                entry.value = Math.min(row.param ?? raw, raw)
            } else {
                // unsupported rule: server wire sends count [] anyway, but keep value sane
                const raw = Math.max(0, Number(counts[0] ?? 0) | 0)
                entry.value = row.param !== undefined ? Math.min(row.param, raw) : raw
            }
            entry.value = Math.max(0, Math.min(row.param ?? entry.value, entry.value))
            let fin = Number(item.finish) || finishMap.get(item.id) || 0
            if (fin > 0) {
                // server invariant: a finished receipt must hold the terminal value
                entry.value = row.param ?? entry.value
                entry.finishTime = Math.floor(fin)
            } else if (entry.claimed) {
                // claimed without a timestamp is not a valid receipt; stamp the capture time
                entry.finishTime = now
            } else {
                entry.finishTime = 0
            }
            ledger.entries[item.id] = entry
            n++
        }
        if (uint(memory.achievements.award)) ledger.lastAwardPoint = memory.achievements.award
        report.achievements = { imported: n, skipped, award: memory.achievements.award }
    }

    // ---- journey(旅录): ledger {targets:{id:{value,complete,claimed}}, tasks:{id:{claimed}}, traceId, pointMask}
    if (memory.journey && Array.isArray(memory.journey.datas) && Array.isArray(memory.journey.targets)) {
        const ledger = journeyLedger(state)
        const tRows = new Map(tables.get('journey_task_target').map((r) => [r.id, r]))
        const jRows = new Map(tables.get('journey_task').map((r) => [r.id, r]))
        let targets = 0, tasks = 0
        for (const t of memory.journey.targets) {
            const row = tRows.get(t.id)
            if (!row) continue
            const max = Math.max(0, Number(row.targetParam) || 0)
            const progress = Math.max(0, Number(t.progress) || 0)
            const state_ = Number(t.state)
            // JourneyTargetState: 0 PROGRESS, 1 CANREWARD, 2 COMPLETE(claimed)
            const claimed = state_ === 2
            const value = claimed ? max : Math.min(max, progress)
            const complete = claimed || state_ === 1 || value >= max
            ledger.targets[t.id] = { value, complete, claimed }
            targets++
        }
        for (const d of memory.journey.datas) {
            if (!jRows.has(d.id)) continue
            // JourneyTaskState: 0 EXECUTING, 1 CANREWARD, 2 GAINED
            const gained = Number(d.state) === 2
            ledger.tasks[d.id] = { complete: Number(d.state) >= 1, claimed: gained }
            if (gained) tasks++
        }
        if (uint(memory.journey.traceId)) ledger.traceId = memory.journey.traceId
        // reward_index/pointMask: bit per journey_point_reward id (1-based)
        const rewarded = Array.isArray(memory.journey.pointRewarded) ? memory.journey.pointRewarded : []
        let mask = 0
        for (const id of rewarded) if (Number.isInteger(id) && id > 0 && id < 31) mask |= 1 << (id - 1)
        ledger.pointMask = mask
        report.journey = { targets, tasks, traceId: ledger.traceId, pointMask: mask }
    }

    // ---- battlePass(游记): root {version:1, seasons:{key:{level,exp,curr_week_exp,pay_state,free,paid,tasks}}, activeKey}
    if (memory.battlePass && Number.isInteger(memory.battlePass.id) && memory.battlePass.id > 0) {
        const b = memory.battlePass
        if (!state.battlePass) state.battlePass = { version: 1, seasons: {} }
        const prepared = prepareBattlePass(tables, state, now)
        if (prepared && prepared.season.row.id === b.id) {
            const ledger = prepared.ledger
            ledger.level = Math.max(1, Number(b.level) || 1)
            ledger.exp = uint(b.exp) ? b.exp : 0
            ledger.curr_week_exp = uint(b.weekExp) ? b.weekExp : 0
            ledger.pay_state = [0, 1, 2].includes(Number(b.premium)) ? Number(b.premium) : 0
            prepareBattlePassTaskPeriods(tables, state, now, prepared)
            const periods = { tasks: prepared.ledger.tasks ?? {} }
            const model = battlePassTaskModel(tables)
            const rows = new Map(model.rows.map((r) => [r.id, r]))
            const names = { 1: 'day', 2: 'week', 3: 'forever' }
            let filled = 0, claimed = 0
            for (const t of b.tasks ?? []) {
                const row = rows.get(t.task)
                if (!row) continue
                const period = periods.tasks[names[row.type]]
                if (!period) continue
                const tokens = String(row.condition ?? '').split('|').map(Number)
                const kind = tokens[0]
                const count = Math.max(0, Number(t.count) || 0)
                if (Number.isInteger(kind) && kind > 0) {
                    period.counts[kind] = Math.max(period.counts[kind] ?? 0, Math.min(count, Number(row.param) || count))
                    filled++
                }
                if (Number(t.state) === 2 && !period.claimed.includes(t.task)) {
                    period.claimed.push(t.task)
                    claimed++
                }
            }
            report.battlePass = { key: prepared.key, level: ledger.level, exp: ledger.exp, weekExp: ledger.curr_week_exp, pay: ledger.pay_state, filled, claimed }
        } else {
            report.battlePass = { skipped: true, reason: 'active season does not match captured id', captured: b.id, active: prepared?.season?.row?.id ?? null }
        }
    }
    return report
}
