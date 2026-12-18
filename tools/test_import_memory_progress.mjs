// Offline regression for tools/import_memory_progress.mjs against the dump-20261215-2357 capture.
//   node tools/test_import_memory_progress.mjs [export.json]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Tables, seedPlayer } from '../src/player.js'
import { ensureHome } from '../src/home.js'
import { applyMemoryProgress } from './import_memory_progress.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url)),
    base = path.resolve(repo, '..')
const exportFile =
    process.argv[2] ?? path.join(base, 'CAPTURE_B/dump-20261215-2357/official-save-export.json')
const tables = new Tables(process.env.LURUKAPS_TABLES ?? path.resolve(base, 'local-test/Tables'))
const ex = JSON.parse(fs.readFileSync(exportFile, 'utf8'))
const now = Number(ex.loginTime) || 1797350000
const state = seedPlayer(tables, 3, 'official-mingchuan', { mode: 'normal' })
state.recordPets = [...new Set(ex.pets.recordPets ?? [])]
state.world = {}
// Mirror the rebuild's 6102 home import: the wire home_builds sample already carries the
// buildings; the memory snapshot then verifies/patches their layout and derives the block list.
const richest = [...(ex.homeSamples ?? [])].sort((a, b) => (b.home_builds?.length ?? 0) - (a.home_builds?.length ?? 0))[0]
ensureHome(tables, state)
if (richest?.home_builds?.length) state.home.builds = structuredClone(richest.home_builds)
const report = applyMemoryProgress(state, tables, ex.memory, now)

// sign: version sign receipts chain, claims from m_rewardStateList
const v = state.activities['2002'].versionSign
assert.equal(v.count, ex.memory.sign.events.find((e) => e.id === 2002).currMaxSignCount)
assert.equal(v.reward_count, ex.memory.sign.events.find((e) => e.id === 2002).rewardCount)
assert.equal(v.claims.at(-1).to, v.reward_count)
assert.deepEqual(state.activities['3001'].claims, [30010101, 30010102])
assert.deepEqual(state.activities['4001'].claims, [40010101, 40010102, 40010103, 40010104])

// seven-day ledger
const nd = ex.memory.growup.nday,
    entry = state.activities['70001']
assert.equal(entry.nday_finished.length, nd.target2State.filter((t) => t.state >= 1).length)
assert.equal(entry.nday_claims.length, nd.target2State.filter((t) => t.state === 2).length)
assert.deepEqual(entry.nday_totals, [1])
assert.equal(entry.nday_progress['10604'], 1)
assert.equal(report.nday.clientTotalCompleteNum, 44)

// home layout + blocks
assert.equal(state.home.builds.length > 0, true)
assert.deepEqual(
    state.home.blocks.map((b) => b.block_id),
    [...new Set([...ex.memory.homeMap.builds.map((b) => b.block_id), ...ex.memory.homeMap.blocks.map((b) => b.block_id)])].sort(
        (a, b) => a - b,
    ),
)
assert(state.home.blocks.some((b) => b.block_id === 902 && b.rest === true))

// world map
const ex0 = ex.memory.worldMap
assert.deepEqual(
    state.exploration.map_info.map((m) => [m.map_id, m.lv, m.exp]),
    ex0.explore.map((e) => [e.map, e.lv, e.exp]),
)
assert.equal(state.exploration.mission_info.length, ex0.missions.length)
assert.equal(
    state.exploration.mission_info.filter((m) => m.complete).length,
    ex0.missions.filter((m) => m.complete).length,
)
assert.equal(state.world.points.length, ex0.waypoints.length)
assert.equal(state.worldMarks.length, ex0.marks.length)
assert.equal(state.worldDiscoveredObjects.length, ex0.discovered.length)

console.log('import_memory_progress checks passed', JSON.stringify(report.nday), JSON.stringify(report.worldMap.missions))
