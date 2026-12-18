// Offline inverse of the persistent parts of login/notification payloads. No IO.
import { activeCatalogue, ensureActivePeriods } from '../src/daily-active.js'
import { handbookPlan } from '../src/pet-handbook.js'

const copy = structuredClone
const indexed = (rows, key) =>
    Object.fromEntries(
        rows.map((row) => {
            if (!Number.isSafeInteger(row[key]) || row[key] <= 0) throw Error(`Invalid capture key ${key}`)
            return [row[key], copy(row)]
        }),
    )

// Mutates a same-player seed. Import pets first. Missing messages are no-ops.
// decoded.json keeps only the first few samples; never assume its last pose is a logout pose.
export function applyCaptureSyncs(state, decoded, tables) {
    const d = decoded.decoded ?? decoded,
        samples = (id) => d[`s2c:${id}`]?.samples ?? []
    const limitations = {},
        note = (id, text) => {
            limitations[id] = text
        }
    for (const [id, key, field] of [
        [9516, 'records', 'entrust_id'],
        [9517, 'starRewards', 'reward_id'],
    ]) {
        const s = samples(id).at(-1)
        if (!s) continue
        const rows = indexed(s.data, field)
        if (id === 9516)
            for (const [id, row] of Object.entries(rows)) {
                const old = state.entrust?.records?.[id]
                for (const k of ['first_reward_claimed', 'pending_chest'])
                    if (old && Object.hasOwn(old, k)) row[k] = old[k]
            }
        ;(state.entrust ??= {})[key] = rows
    }
    for (const s of samples(11250))
        for (const row of s.infos) {
            // total is derivable below the cap; grantReputation handles a missing total.
            Object.assign((state.reputations ??= {}), indexed([row], 'rep_id'))
        }
    for (const s of samples(11400)) {
        if (!s.send_type) state.worldDifficulties = {}
        for (const r of s.infos)
            (state.worldDifficulties ??= {})[r.map_id] = {
                difficulty: r.difficulty,
                redpoints: r.redpoints_info.filter((p) => p.redpoint).map((p) => p.difficulty),
            }
        state.worldDifficultyLegacyImported = true
    }
    for (const s of samples(6563)) state.roulettes = indexed(s.roulettes, 'type')
    for (const s of samples(9105)) (state.world ??= {}).points = copy(s.u32s)
    const login = samples(5001).at(-1),
        now = Number(login?.time)
    for (const s of samples(6601)) {
        if (!Number.isSafeInteger(now) || now <= 0) {
            note(6601, 'No capture clock to identify daily/weekly periods')
            break
        }
        const ledger = ensureActivePeriods(tables, state, now)
        for (const g of s.group_infos) {
            if (![1, 2].includes(g.task_type)) continue
            const p = g.task_type === 1 ? ledger.day : ledger.week
            p.active = g.active_value ?? 0
            p.rewardIds = copy(g.reward_ids)
            p.claimed = []
            p.counts = {}
            for (const t of g.task_infos) {
                const row = activeCatalogue(tables).byId.get(t.task_id)
                if (t.task_status === 2) p.claimed.push(t.task_id)
                if (row?.kind && row.conditionProgram.leaves[0].sourceKey === 'period-counter')
                    p.counts[row.kind] = Math.max(p.counts[row.kind] ?? 0, t.task_value ?? 0)
            }
        }
        ledger.week.loginDays = [...new Set([...ledger.week.loginDays, ledger.day.key])]
    }
    for (const s of samples(10400)) {
        note(
            10400,
            'Config, condition values, version-sign receipts and survey history are not recoverable from the card list',
        )
        for (const r of s.activitys) {
            const entry = ((state.activities ??= {})[r.id] ??= {
                claims: [],
                sign: { count: 0, time: 0, reward_count: 0 },
            })
            entry.opened = r.time
            entry.quick_unlock_status = r.quick_unlock_status ?? 0
            entry.claims = r.rewards.filter((x) => x.state === 'ARS_REWARDED' || x.state === 2).map((x) => x.id)
            if (r.data?.activity_follow) entry.follow = copy(r.data.activity_follow)
            if (r.data?.daily_sign) entry.sign = copy(r.data.daily_sign)
            if (r.data?.sign)
                Object.assign(entry.sign, {
                    count: r.data.sign.count,
                    time: r.data.sign.time,
                    hidden: !r.data.sign.show,
                })
        }
    }
    for (const s of samples(11020)) {
        note(
            11020,
            'Server only models obtained species and does not emit survey_count; task counters are lower bounds',
        )
        for (const r of s.infos) {
            if (!r.had) continue // the server unconditionally publishes had:true
            const plan = handbookPlan(tables, r.pet_id)
            if (!plan) continue
            const row = copy(r),
                metrics = { 13051: 'max_level', 13052: 'max_talent', 13127: 'max_favor' }
            for (const t of r.tasks) {
                const goal = plan.chains.flat().find((x) => x.id === t.task_id)
                if (metrics[goal?.kind]) row[metrics[goal.kind]] = t.count
                if (goal?.kind === 13081) (state.petHandbookCasts ??= {})[r.pet_id] = t.count
            }
            ;(state.petHandbook ??= {})[r.pet_id] = row
        }
        delete state.handbookObservedPetRevision
        delete state.petHandbookBonuses
    }
    for (const s of samples(9103)) {
        note(
            9103,
            'Scoped map notifications; only self pose and non-dynamic object observations, not generated actors or receipts',
        )
        if (!s.map_id || String(s.creator_id) !== String(state.player?.basic_info?.id ?? login?.player_id)) continue
        const info = s.map_info
        const move = info?.players?.find((p) => String(p.player_id) === String(s.creator_id))?.move?.at(-1)
        if (move?.pos)
            Object.assign((state.world ??= {}), {
                map_id: s.map_id,
                pos: copy(move.pos),
                angle: move.angle ?? 0,
                area_id: move.area_id ?? 0,
            })
        for (const obj of info?.objs ?? [])
            if (obj.obj_id && !obj.expand_data?.dynamic_obj)
                (state.worldObjects ??= {})[`${s.map_id}:${obj.obj_id}`] = copy(obj)
        // Leaving AOI is not proof a saved object was destroyed.
    }
    for (const [i, s] of samples(9126).entries()) {
        const marks = indexed(i ? (state.worldMarks ?? []) : [], 'guid')
        Object.assign(marks, indexed(s.marks, 'guid'))
        for (const guid of s.del_mark_list) delete marks[guid]
        state.worldMarks = Object.values(marks)
        if (s.trace !== undefined) state.worldMarkTrace = s.trace
        const objects = new Map(
            (i ? (state.worldDiscoveredObjects ?? []) : []).map((o) => [`${o.map_id}:${o.obj_id}`, o]),
        )
        for (const o of s.objs) objects.set(`${o.map_id}:${o.obj_id}`, copy(o))
        state.worldDiscoveredObjects = [...objects.values()]
        note(
            9126,
            'Marks/discoveries only; door RNG/cycles, collection and area evidence are not encoded as saved rows',
        )
    }
    for (const [id, reason] of [
        [
            9512,
            'Login projects weekly/crisis history, not state.multiCampaign (a live run); required private records/receipts absent',
        ],
        [9115, 'No WorldMapLevelSync builder in src; not the per-map difficulty ledger'],
        [9131, 'Buff additions/deletions or forced client refresh, not saved food/medicine use receipts'],
        [9001, 'No InstanceInfoSync builder or generic instance ledger in src'],
    ])
        if (samples(id).length) note(id, reason)
    return {
        limitations,
        truncated: Object.fromEntries(
            Object.entries(d)
                .filter(([k, v]) => k.startsWith('s2c:') && v.count > v.samples?.length)
                .map(([k, v]) => [k, v.count - v.samples.length]),
        ),
    }
}
