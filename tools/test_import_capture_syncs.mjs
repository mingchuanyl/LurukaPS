import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ActivityCatalog } from '../src/activities.js'
import { followActivitySnapshot } from '../src/activity-follow.js'
import { savedWorldObjectSnapshot } from '../src/saved-world-objects.js'
import { Tables } from '../src/player.js'
import { Protocol } from '../src/protocol.js'
import { entrustInfoSnapshot, entrustStarRewardSnapshot } from '../src/entrust.js'
import { reputationSnapshot } from '../src/reputation.js'
import { worldDifficultySnapshot } from '../src/world-difficulty.js'
import { roulettePayload } from '../src/handlers/roulette.js'
import { initialActiveSnapshot } from '../src/daily-active.js'
import { petHandbookSnapshot, preparePetHandbook } from '../src/pet-handbook.js'
import { worldMarkPayload } from '../src/world-marks.js'
import { applyCaptureSyncs } from './import_capture_syncs.mjs'
const repo = fileURLToPath(new URL('../', import.meta.url)),
    cap = path.resolve(repo, '../CAPTURE_B')
const tables = new Tables(process.env.LURUKAPS_TABLES ?? path.resolve(repo, '../local-test/Tables')),
    proto = new Protocol(repo)
// Sort keyed row collections, not slot arrays (roulette GUID positions matter).
function canonical(value) {
    if (Array.isArray(value)) {
        const rows = value.map(canonical)
        return rows.every((r) => r && typeof r === 'object')
            ? rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
            : rows
    }
    return value && typeof value === 'object'
        ? Object.fromEntries(
              Object.keys(value)
                  .sort()
                  .map((k) => [k, canonical(value[k])]),
          )
        : value
}
const files = process.argv.slice(2)
if (!files.length)
    files.push(
        ...fs
            .readdirSync(cap)
            .map((d) => path.join(cap, d, 'decoded.json'))
            .filter((f) => fs.existsSync(f)),
    )
assert(files.length)
for (const file of files) {
    const { decoded: d } = JSON.parse(fs.readFileSync(file)),
        last = (id) => d[`s2c:${id}`].samples.at(-1)
    const state = {
        world: {},
        player: last(5001).data,
        pets: d['s2c:6517'].samples.flatMap((s) => s.pet_infos?.pets ?? []),
    }
    const report = applyCaptureSyncs(state, d, tables)
    for (const id of [9512, 9115, 9001, 9131]) assert(report.limitations[id])
    for (const key of ['multiCampaign', 'instance']) assert(!Object.hasOwn(state, key))
    assert.equal(report.truncated['s2c:9103'], d['s2c:9103'].count - d['s2c:9103'].samples.length)
    function wire(id, value) {
        const name = d[`s2c:${id}`].type,
            type = proto.type(name)
        return type.toObject(type.decode(proto.encode(name, value)), {
            arrays: true,
            objects: true,
            longs: String,
            enums: String,
        })
    }
    function check(id, value, expected = last(id)) {
        assert.deepEqual(canonical(wire(id, value)), canonical(expected), `${id} in ${file}`)
    }
    check(9516, entrustInfoSnapshot(state))
    check(9517, entrustStarRewardSnapshot(state))
    check(6563, roulettePayload(state))
    check(11250, reputationSnapshot(tables, state))
    check(9105, { u32s: state.world.points })
    const difficulty = wire(11400, worldDifficultySnapshot(tables, state))
    assert.equal(difficulty.send_type, 0)
    assert.deepEqual(
        difficulty.infos.filter((r) => r.map_id === 100),
        last(11400).infos,
    )
    assert.deepEqual(
        difficulty.infos.filter((r) => r.map_id !== 100).map((r) => r.map_id),
        [101],
    )
    check(6601, initialActiveSnapshot(tables, state, last(5001).time))
    const handbook = wire(11020, petHandbookSnapshot(state)).infos
    for (const r of last(11020).infos.filter((r) => r.had)) {
        const built = handbook.find((x) => x.pet_id === r.pet_id)
        assert(built)
        for (const [key, val] of Object.entries(r))
            if (key !== 'survey_count')
                assert.deepEqual(canonical(built[key]), canonical(val), `11020 ${r.pet_id}:${key}`)
    }
    state.recordPets = [...new Set(d['s2c:6517'].samples.flatMap((s) => s.record_pets))]
    preparePetHandbook(tables, state)
    const marks = wire(9126, worldMarkPayload(state))
    assert.deepEqual(marks.marks, last(9126).marks)
    assert.deepEqual(marks.objs, d['s2c:9126'].samples[0].objs)
    const activity = wire(10400, new ActivityCatalog(tables).snapshot(state, last(5001).time))
    const follow = last(10400).activitys.find((r) => r.data?.activity_follow)
    assert.notDeepEqual(canonical(activity), canonical(last(10400))) // config/time/condition-derived
    const event = tables.get('game_events').find((r) => r.id === follow.id)
    assert.deepEqual(followActivitySnapshot(tables, state.activities[event.id], event), follow.data.activity_follow)
    const objSample = d['s2c:9103'].samples.find((r) => r.map_info?.objs.length)
    const objects = savedWorldObjectSnapshot(tables, state, objSample.map_id)
    const first = objSample.map_info.objs[0]
    assert.deepEqual(
        wire(9103, { map_info: { objs: objects } }).map_info.objs.find((r) => r.obj_id === first.obj_id),
        first,
    )
    console.log(path.basename(path.dirname(file)), 'snapshot checks passed')
}
