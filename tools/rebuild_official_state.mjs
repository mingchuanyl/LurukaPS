// Rebuild the imported account from a *fresh* server-side starter state plus the official player
// half, instead of grafting the official player onto another account's ledger set (that is what
// produced the "mirror mismatch" chain: every ledger still described a level-1 template).
//
//   node tools/rebuild_official_state.mjs <db.sqlite> <open_id> <decoded.json> [--apply]
//
// The server derives the remaining bookkeeping itself during login (pet identity migration,
// story-clear proofs, link power, technology points, ...), so an empty-but-consistent base is
// the right starting point.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import Database from 'better-sqlite3'
import { Tables, seedPlayer } from '../src/player.js'
import { syncLinkPower } from '../src/currency.js'
import { reconcileTechnologyPoints } from '../src/technology-points.js'
import { applyCaptureSyncs } from './import_capture_syncs.mjs'
import { applyMemorySystems } from './import_memory_systems.mjs'
import { applyMemoryProgress } from './import_memory_progress.mjs'
import { carryRuntimeLedgers } from './carry_runtime_ledgers.mjs'

const [dbPath, openId] = process.argv.slice(2)
let decodedPath = process.argv[4]
if (!/\.json$/i.test(decodedPath ?? '')) {
    console.error('第三个参数必须是 decoded.json 或 official-save-export.json（收到的不是 JSON 文件）')
    process.exit(2)
}
let jsonlArgs = process.argv.slice(2).filter((arg) => arg.endsWith('.jsonl'))
if (!dbPath || !openId || !decodedPath) {
    console.error('usage: node tools/rebuild_official_state.mjs <db.sqlite> <open_id> <decoded.json> [--apply]')
    process.exit(2)
}
const apply = process.argv.slice(2).includes('--apply')
// A single file from tools/export_official_save.mjs expands into the decoded/jsonl inputs this
// script already understands, so one capture run needs one argument.
let exportedSave = null
const exportArg = process.argv.slice(2).find((arg) => {
    if (!arg.endsWith('.json')) return false
    try { return JSON.parse(fs.readFileSync(arg, 'utf8')).kind === 'azur-official-save' } catch { return false }
})
if (exportArg) {
    const ex = JSON.parse(fs.readFileSync(exportArg, 'utf8'))
    exportedSave = ex
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'azur-save-'))
    const decodedMap = {
        's2c:5001': { samples: ex.player ? [{ data: ex.player, time: ex.loginTime }] : [] },
        's2c:6517': { samples: [{ pet_infos: { pets: ex.pets?.pets ?? [] }, record_pets: ex.pets?.recordPets ?? [] }] },
        's2c:6102': { samples: ex.homeSamples?.length ? ex.homeSamples : ex.home ? [ex.home] : [] },
    }
    for (const [id, samples] of Object.entries(ex.syncs ?? {})) decodedMap[`s2c:${id}`] = { samples }
    fs.writeFileSync(path.join(tmp, 'decoded.json'), JSON.stringify({
        dumpDir: ex.source?.dumpDir ?? exportArg,
        pid: ex.source?.pid ?? 'export',
        decoded: decodedMap,
        skipped: ex.warnings ?? [],
    }))
    const write = (name, rows) => {
        const file = path.join(tmp, name)
        fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
        return file
    }
    jsonlArgs = [
        write('ornaments.jsonl', ex.ornaments ?? []),
        write('taskstore.jsonl', ex.tasks ?? []),
        write('finishtasks.jsonl', [{ finished: ex.finishedTasks ?? [] }]),
    ]
    decodedPath = path.join(tmp, 'decoded.json')
    console.log(`export import: heroes ${ex.player?.heros_info?.heros?.length ?? 0}, pets ${ex.pets?.pets?.length ?? 0}, ornaments ${ex.ornaments?.length ?? 0}, tasks ${ex.tasks?.length ?? 0}, finished ${ex.finishedTasks?.length ?? 0}`)
    for (const warning of ex.warnings ?? []) console.log(`export warning: ${warning}`)
}


// Fill structural keys the fresh seed does not create yet (home.builds, home.tree, ...) from an
// existing complete account in the same database. Only *missing* keys are copied, so no ledger or
// mirror from the template leaks into the official player.
function fillMissing(target, source, depth = 0) {
    if (!source || typeof source !== 'object' || depth > 6) return target
    for (const [key, value] of Object.entries(source)) {
        if (target[key] === undefined) target[key] = structuredClone(value)
        else if (
            target[key] && typeof target[key] === 'object' && !Array.isArray(target[key]) &&
            value && typeof value === 'object' && !Array.isArray(value)
        ) fillMissing(target[key], value, depth + 1)
    }
    return target
}


// Every per-player envelope carries the owner id of the account it was written for. Structural keys
// copied from the template still name the template's player, which fails the "malformed envelope"
// checks; rebind them all to the official player id.
function rebindOwners(node, playerId, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return 0
    let changed = 0
    for (const [key, value] of Object.entries(node)) {
        if ((key === 'ownerId' || key === 'owner_id') && typeof value === 'number' && value !== playerId) {
            node[key] = playerId
            changed++
        } else if (value && typeof value === 'object') {
            changed += rebindOwners(value, playerId, depth + 1)
        }
    }
    return changed
}

const decoded = JSON.parse(fs.readFileSync(decodedPath, 'utf8'))
const official = decoded.decoded?.['s2c:5001']?.samples?.[0]?.data
if (!official) throw Error('decoded.json has no s2c:5001 sample')

const db = new Database(dbPath)
const account = db.prepare('SELECT id FROM accounts WHERE open_id=?').get(openId)
if (!account) {
    console.error(`no account ${openId}`)
    process.exit(1)
}

const tables = new Tables(process.env.LURUKAPS_TABLES ?? 'D:/mods/AzurPromilia_test/local-test/Tables')
const state = seedPlayer(tables, account.id, openId, { mode: 'normal' })
const template = db
    .prepare('SELECT state FROM players WHERE account_id<>? ORDER BY account_id LIMIT 1')
    .get(account.id)
if (template) fillMissing(state, JSON.parse(template.state))
const previous = db.prepare('SELECT state FROM players WHERE account_id=?').get(account.id)
const previousId = previous ? JSON.parse(previous.state).player?.basic_info?.id : undefined

state.player = structuredClone(official)
// Currency mirrors: the retail basic_info has no gold/diamond fields; the balances live in
// attr_infos attr 1 (diamond) / 2 (gold). spend() checks basic_info.gold >= 0 directly, so
// without these mirrors every item use fails with ErrorCode.ItemNotEnough ("物品不足").
{
    const attrs = state.player.attr_infos?.attrs ?? []
    const attr = (id) => {
        const row = attrs.find((a) => a.attr_id === id)
        const n = Number(row?.attr_val)
        return Number.isSafeInteger(n) && n >= 0 ? n : undefined
    }
    const basic = state.player.basic_info
    for (const [attrId, key] of [[1, 'diamond'], [2, 'gold']]) {
        if (basic[key] === undefined) {
            const value = attr(attrId)
            if (value !== undefined) basic[key] = value
        }
    }
}

// Pets travel in SCPetInfoSync (6517) and map 1:1 (server: pet_infos:{pets: state.pets}).
// SCPetInfoSync is incremental: merge every sample by guid instead of trusting the last one.
const petSamples = decoded.decoded?.['s2c:6517']?.samples ?? []
const petsById = new Map()
const recordsById = new Map()
for (const sample of petSamples) {
    for (const pet of sample?.pet_infos?.pets ?? []) if (pet?.guid !== undefined) petsById.set(String(pet.guid), pet)
    for (const id of sample?.record_pets ?? []) {
        const key = typeof id === 'object' ? id?.id : id
        if (Number.isSafeInteger(Number(key)) && Number(key) > 0) recordsById.set(String(key), Number(key))
    }
}
const petCount = petsById.size
if (petCount) state.pets = [...petsById.values()].map((pet) => structuredClone(pet))
if (recordsById.size) state.recordPets = [...recordsById.values()]
// The template's pet identity envelopes describe other guids; drop them and let the login
// migration rebuild the allocator/provenance for this player.
delete state.petProvenance
delete state.petGuidMigration
delete state.petGuidAllocation
// The fresh seed carries a starter hero/bag; the official player replaces all of it, but keep the
// account-scoped identity ledgers pointing at the official player id.
// Equipment: the official save references ornaments/weapons/runes with the official server's own
// instance numbers, whose definitions live in CSProtoAllEquipOrnamentSync (6031) -- not captured.
// Clear the references so the equipment validators do not reject the entry.
let cleared = 0
for (const hero of state.player.heros_info?.heros ?? []) {
    // wguid points at soul essence instances (soulessence_infos came from the same EnterGame) and
    // rune_ids are plain talent-rune config ids, so both travel in the official EnterGame payload
    // as-is. Only waguid has no known instance store and was 0 for every hero anyway.
    if (hero.waguid) { hero.waguid = 0; cleared++ }
}


// HOME: SCHomeSync (6102) is built from state.home by homePayload(), so invert the parts that are
// stored directly (stage / name / inventory / shortcuts / craft counts / level+exp).
// pick the richest SCHomeSync sample: login sends builds[] (inventory) only, while the samples
// pushed on entering home carry home_builds[] + home_hub (the "家园中枢" panel data).
const homeCandidates = decoded.decoded?.['s2c:6102']?.samples ?? []
const homeSample = [...homeCandidates].sort((a, b) => (b.home_builds?.length ?? 0) - (a.home_builds?.length ?? 0))[0]
const inventorySample = homeCandidates.find((s) => (s.builds?.length ?? 0) > 0) ?? homeSample
let homeFields = []
if (homeSample) {
    if (!state.home) state.home = {}
    const h = state.home
    const set = (key, value) => {
        if (value === undefined) return
        h[key] = structuredClone(value)
        homeFields.push(key)
    }
    set('stage', inventorySample?.home_lv ?? homeSample.home_lv)
    set('name', inventorySample?.home_name ?? homeSample.home_name)
    set('inventory', inventorySample?.builds ?? homeSample.builds)
    set('shortcuts', homeSample.shortcut_bars)
    const allBuilds = homeSample.home_builds ?? []
    if (allBuilds.length) {
        // wire home_builds = state.home.builds + ranch(53) + worldCollection(55); split it back.
        const ranches = {}, worldCollections = {}, builds = [], collectRows = []
        for (const row of allBuilds) {
            if (row.build_type === 53 && row.ranch_pet_work_info) {
                continue   // ranch internal shape needs more settled fields; keep seed ranches for now
                const r = row.ranch_pet_work_info
                ranches[String(row.guid)] = {
                    guid: row.guid,
                    block_id: r.block_id,
                    lv: r.lv,
                    product_pets: (r.product_pets ?? []).map((x) => ({ ...x })),
                    harvest_pet: r.harvest_pet ?? '0',
                    drops: (r.drops ?? []).map((x) => ({ ...x })),
                    eggs: r.eggs ?? [],
                    stores: r.stores ?? [],
                }
            } else if (row.build_type === 55 && row.collect_build_data) {
                collectRows.push(row)
                continue
            } else if (false) {
                const d = row.collect_build_data
                worldCollections[String(row.guid)] = {
                    guid: row.guid,
                    collect_id: d.guid,
                    build_id: d.build_id,
                    product_infos: d.product_infos ?? [],
                    start_time: d.start_time ?? 0,
                    pet_guid: d.pet_guid ?? '0',
                    items: d.items ?? [],
                }
            } else builds.push(row)
        }
        set('builds', builds)
        void collectRows
    }
    const hub = homeSample.home_hub
    if (hub && Array.isArray(hub.pos_infos)) {
        const orders = {}
        for (const info of hub.pos_infos)
            if (Array.isArray(info.builds) && info.builds.length)
                orders[String(info.build_type)] = info.builds.map((b) => b.build_guid)
        if (Object.keys(orders).length) set('hubOrders', orders)
        // hub.station_pets references specific pets; leaving it out avoids assignment errors on
        // pets whose internal state does not match the official station record.
        void hub.station_pets
    }
    if (Array.isArray(homeSample.formula)) {
        const craft = {}
        for (const row of homeSample.formula) if (row?.product_id !== undefined) craft[row.product_id] = row.craft_count ?? 0
        h.craftCounts = craft
        homeFields.push('craftCounts')
    }
    const base = inventorySample?.home_level_new_base ?? homeSample.home_level_new_base
    if (base) {
        if (base.level !== undefined) { h.level = base.level; homeFields.push('level') }
        if (base.exp !== undefined) { h.exp = base.exp; homeFields.push('exp') }
        if (base.option_setting !== undefined) { h.cropOptions = base.option_setting; homeFields.push('cropOptions') }
    }
}
console.log(`home fields imported: ${homeFields.join(',') || '-'}`)


// ORNAMENTS: the definitions never arrive on the wire (6031 is absent from every capture), so they
// are read out of the client's own AccessoryManager and handed in as a JSONL dump
// (%TEMP%\azur_capture\ornaments-<pid>.jsonl). Slot i of hero.oguid corresponds to accessory.type
// i+1 (Weapon/Coat/Pants/Earring/Ring), so the guids the client already references stay valid.
const accessoryById = new Set(tables.get('accessory').map((row) => row.id))
const ornamentSrc = jsonlArgs.find((arg) => arg.includes('ornaments')) ?? null
const taskSrc = jsonlArgs.find((arg) => arg.includes('taskstore')) ?? null
const finishSrc = jsonlArgs.find((arg) => arg.includes('finishtasks')) ?? null
const ornaments = []
const seenOrnament = new Map()
if (ornamentSrc && fs.existsSync(ornamentSrc)) {
    for (const line of fs.readFileSync(ornamentSrc, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        const guid = Number(row.guid)
        const id = Number(row.id)
        if (!Number.isInteger(guid) || guid <= 0) continue
        if (!accessoryById.has(id)) continue
        const rarity = Number(row.quality ?? 0)
        const quality = rarity >= 1 && rarity <= 5 ? rarity : 1
        seenOrnament.set(String(guid), {
            guid,
            id,
            lv: Number(row.lv ?? 0),
            quality,
            grade: Number(row.grade ?? 0),
            group: Number(row.group ?? 0),
            score: 0,
            infos: [],
            affixes: [],
            ele_group: 0,
            wear_hero: row.wear ? String(row.wear) : '0',
            lock: !!row.lock,
        })
    }
    const byGuid = new Map([...(state.ornaments ?? []).map((row) => [String(row.guid), row]), ...seenOrnament])
    state.ornaments = [...byGuid.values()]
}
// hero.oguid is the authoritative "who wears what": the client's wearHero field drifts from the
// server hero guid on some heroes (observed +8/+12), so re-anchor every referenced ornament to
// the hero that lists it in oguid. That also covers pieces the client showed as unequipped.
for (const hero of state.player.heros_info.heros) {
    const slots = hero.oguid ?? []
    for (let i = 0; i < slots.length; i++) {
        const ref = Number(slots[i] ?? 0)
        if (!ref) continue
        const row = state.ornaments.find((o) => Number(o.guid) === ref)
        if (row) { row.wear_hero = String(hero.guid); continue }
        const conf = tables.get('accessory').filter((a) => a.type === i + 1).sort((a, b) => a.id - b.id)[0]
        if (!conf) continue
        state.ornaments.push({ guid: ref, id: conf.id, lv: 0, quality: 1, grade: 0, group: 0, score: 0, infos: [], affixes: [], ele_group: 0, wear_hero: String(hero.guid), lock: false })
        console.log(`ornament ${ref} synthesized for hero ${hero.guid} slot ${i}`)
    }
}
const wornCount = [...seenOrnament.values()].filter((row) => row.wear_hero !== '0').length
console.log(`ornaments imported: ${seenOrnament.size} (worn ${wornCount}) from ${ornamentSrc ?? 'none'}`)


// TASKS: official task progress never arrives on the wire; it is read out of the client's
// TaskStore.m_executeTaskDic (all accepted tasks, main + side) and merged into state.tasks.
if (taskSrc && fs.existsSync(taskSrc)) {
    const byTask = new Map()
    for (const line of fs.readFileSync(taskSrc, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        const id = Number(row.task)
        if (!Number.isInteger(id) || id < 100000) continue
        byTask.set(id, row)
    }
    // Replace the seed's starter tasks: they replay the opening story (106001 -> story 100001) and
    // the official client owns the real task list, so only keep what the official session had.
    const existing = new Map()
    let added = 0
    for (const [id, row] of byTask) {
        const prev = existing.get(id)
        if (prev && !row.nodes?.length) continue
        const nodes = (row.nodes ?? []).map((node) => ({
            node_id: Number(node.node ?? 0),
            node_values: (node.values ?? [0]).map(Number),
            client_before: !!node.before,
            client_cond_after: (node.afters ?? []).map((v) => !!v),
        }))
        existing.set(id, {
            task_id: id,
            nodes,
            finish_nodes: (row.finish_nodes ?? []).map(Number),
            reward_nodes: prev?.reward_nodes ?? [],
            client_trace: !!row.client_trace,
            start_time: prev?.start_time ?? Math.floor(Date.now() / 1000),
        })
        added++
    }
    state.tasks = [...existing.values()]
    console.log(`tasks imported: ${byTask.size} sampled, ${added} merged, state now ${state.tasks.length}`)
}
// FINISHED tasks (TaskStore.m_finishTask): without this ledger the server re-accepts every
// autoAccept task on login -- starter task 106001 replays the opening story and stalls loading.
if (finishSrc && fs.existsSync(finishSrc)) {
    const finished = new Set()
    for (const line of fs.readFileSync(finishSrc, 'utf8').split(String.fromCharCode(10))) {
        if (!line.trim()) continue
        try { for (const id of JSON.parse(line).finished ?? []) finished.add(Number(id)) } catch {}
    }
    const now = Math.floor(Date.now() / 1000)
    const records = new Map((state.taskRecords ?? []).map((row) => [Number(row.task_id), row]))
    let addedRecords = 0
    for (const id of finished) {
        if (!Number.isInteger(id) || id < 100000) continue
        if (records.has(id)) continue
        records.set(id, { task_id: id, count: 1, time: now })
        addedRecords++
    }
    state.taskRecords = [...records.values()]
    // finished tasks must not also sit in the active list
    state.tasks = (state.tasks ?? []).filter((row) => !finished.has(Number(row.task_id)))
    console.log(`finished tasks imported: ${finished.size} (records +${addedRecords}, active now ${state.tasks.length})`)
}

// PROTAGONIST IDENTITY: the server derives the protagonist guid as
// (1 << 56) | (avatarConfigId << 32) | playerUid, while the retail hero carries
// (1 << 56) | playerUid only. Without this rename the client cannot resolve the main-control hero
// (ESetMainControl -> AttributeService.OnMainControlSet NullReferenceException mid-loading).
{
    const playerId = state.player.basic_info.id
    const marker = state.normalStarterAvatar
    const avatarRow = (tables.get('game') || []).filter((row) => row.title === (marker?.sex === 1 ? 'AVATAR_HERO_ID_MALE' : 'AVATAR_HERO_ID_FEMALE'))
    const origin = Number(avatarRow[0]?.value)
    if (marker && Number.isSafeInteger(playerId) && Number.isSafeInteger(origin)) {
        const expected = ((1n << 56n) | (BigInt(origin) << 32n) | BigInt(playerId)).toString()
        const hero = state.player.heros_info.heros.find((row) => row.type === 1)
        if (hero && (String(hero.guid) !== expected || String(marker.guid) !== expected)) {
            const old = String(hero.guid)
            const next = JSON.parse(JSON.stringify(state).split(old).join(expected))
            next.normalStarterAvatar = { ...marker, configId: hero.conf_id, guid: expected }
            for (const key of Object.keys(state)) delete state[key]
            Object.assign(state, next)
            console.log(`protagonist guid aligned: ${old} -> ${expected} (marker ${marker.guid})`)
        } else {
            console.log(`protagonist guid ok: ${hero?.guid} marker ${marker?.guid}`)
        }
    } else {
        console.log('protagonist alignment skipped: marker/avatar missing')
    }
}

// Activity/progress syncs captured from the official server (6601/10400/9516/9517/9512/11020/
// 11250/11400/6563/9103/9105/9126): invert the server payload builders into state keys.
{
    const result = applyCaptureSyncs(state, decoded.decoded ?? decoded, tables)
    const ids = Object.keys(decoded.decoded ?? decoded).filter((k) => /^s2c:\d+$/.test(k) && !['s2c:5001', 's2c:6517', 's2c:6102'].includes(k))
    console.log(`capture syncs imported: ${ids.length} message types`)
    for (const [id, note] of Object.entries(result.limitations ?? {})) console.log(`sync note ${id}: ${note}`)
    if (result.truncated?.length) console.log(`sync truncated: ${result.truncated.length} (samples limited)`)
}

// Achievements / journey(旅录) / battlePass(游记) from client memory snapshots
{
    const rep = applyMemorySystems(state, tables, exportedSave?.memory, exportedSave?.loginTime)
    console.log(`memory systems: ${JSON.stringify(rep)}`)
}

// Sign / seven-day(70001) / home layout / world-map exploration from client memory snapshots
{
    const rep = applyMemoryProgress(state, tables, exportedSave?.memory, exportedSave?.loginTime)
    console.log(`memory progress: ${JSON.stringify(rep)}`)
}

// Keep this account's live wall-clock/daily ledgers (streak, attendance, Pami mail, mailbox,
// stamina/daily/weekly clocks) instead of the template's stale copies.
if (previous) {
    const carried = carryRuntimeLedgers(state, JSON.parse(previous.state), tables)
    console.log(`runtime ledgers carried: ${carried.join(',') || '-'}`)
}

// Mirrors that the server would recompute describe the *old* level-1 seed; drop them and let it
// rebuild from the official player (the legacy path preserves the official attr 22 / 205 balances).
if (!state.home) state.home = {}
if (!state.home.technology) state.home.technology = { levels: {}, spent: 0 }
delete state.linkPowerLedger
if (state.home?.technology) delete state.home.technology.pointLedger
delete state.technologyPointVersion
syncLinkPower(tables, state)
reconcileTechnologyPoints(tables, state)
// Template-owned activity ledgers (cultivation/growup) describe the template player; drop them and
// let the server recreate the defaults for this player.
let droppedLedgers = 0
for (const entry of Object.values(state.activities ?? {})) {
    if (entry && typeof entry === 'object' && 'growupPermanent' in entry) {
        delete entry.growupPermanent
        droppedLedgers++
    }
}
console.log(`growup ledgers dropped: ${droppedLedgers}`)
const playerId = state.player.basic_info.id
const rebound = rebindOwners(state, playerId)
console.log(`owner ids rebound: ${rebound}`)
for (const key of ['petGuidMigration', 'petGuidAllocation']) {
    if (state[key] && typeof state[key] === 'object') state[key].ownerId = playerId
}

console.log(`account       : ${openId} (${account.id})`)
console.log(`previous id   : ${previousId}`)
console.log(`official id   : ${playerId} lv${state.player.basic_info.lv}`)
console.log(`heroes        : ${state.player.heros_info?.heros?.length ?? 0}`)
console.log(`bag items     : ${state.player.sbag_infos?.items?.length ?? 0}`)
console.log(`equipment refs cleared: ${cleared}`)
console.log(`pets imported: ${petCount}`)
console.log(`state bytes   : ${JSON.stringify(state).length}`)
if (apply) {
    db.prepare(
        'INSERT INTO players(account_id, state, revision, updated_at) VALUES(?,?,0,?) ' +
            'ON CONFLICT(account_id) DO UPDATE SET state=excluded.state, revision=players.revision+1, updated_at=excluded.updated_at',
    ).run(account.id, JSON.stringify(state), Math.floor(Date.now() / 1000))
    console.log('written')
}
db.close()
