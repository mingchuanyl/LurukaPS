// One-shot official-save export: point it at a SAVE_CAPTURE dump directory and it decodes the
// gate plaintext (EnterGame / pet sync / home sync / world sync) plus the client-memory dumps
// (ornaments, tasks, finished tasks) into a single portable JSON that rebuild_official_state.mjs
// can consume directly.
//
//   node export_official_save.mjs <dumpDir> [--open-id official-mingchuan]
//
// Output: <dumpDir>/official-save-export.json
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import protobuf from 'protobufjs'
import { decompressLz4 } from '../src/compression.js'

const REPO = process.env.LURUKAPS_REPO ?? 'D:/mods/AzurPromilia_test/LurukaPS'
const dumpDir = process.argv[2]
if (!dumpDir || !fs.existsSync(dumpDir)) {
    console.error('usage: node export_official_save.mjs <dumpDir>')
    process.exit(2)
}
const openId = process.argv.includes('--open-id') ? process.argv[process.argv.indexOf('--open-id') + 1] : null

// ---- schema (same merge protocol.js does) ----
const merged = { nested: {} }
const merge = (target, source) => {
    for (const [name, value] of Object.entries(source)) {
        if (!target[name]) target[name] = value
        else if (value.nested && !value.fields && !value.values) merge(target[name].nested, value.nested)
    }
}
const protoDir = path.join(REPO, 'proto/lua/proto')
for (const f of fs.readdirSync(protoDir).filter((f) => f.endsWith('.proto')))
    merge(merged.nested, protobuf.parse(fs.readFileSync(path.join(protoDir, f), 'utf8'), { keepCase: true }).root.toJSON().nested)
const root = protobuf.Root.fromJSON(merged)
root.resolveAll()
const entries = JSON.parse(fs.readFileSync(path.join(REPO, 'configs/protocol.json'), 'utf8'))
const byId = new Map(entries.map((e) => [e.id, e]))

// ---- frames ----
const idxName = fs.readdirSync(dumpDir).filter((f) => f.startsWith('plain-') && f.endsWith('.jsonl')).sort().pop()
if (!idxName) {
    console.error(`没有找到明文帧索引（plain-*.jsonl）：${dumpDir}`)
    process.exit(2)
}
const pid = idxName.match(/plain-(\d+)\.jsonl/)[1]
const blob = fs.readFileSync(path.join(dumpDir, `plain-${pid}.bin`))
const rows = fs.readFileSync(path.join(dumpDir, idxName), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
const decodeOpts = { longs: String, enums: String, bytes: String, defaults: false, arrays: true, objects: true }

// ids decoded for the save itself + all activity/progress syncs the client receives at login
const syncIds = [6601, 10400, 9516, 9517, 9512, 11020, 11250, 11400, 6563, 9103, 9105, 9115, 9126, 9131, 9001, 11880, 9900, 18000, 6552, 11931,10410,10411,10412,10413,10414,10417,10419,10420,10423,10424,10425,10427,10433,10435,10437,10438]
const want = new Set([5001, 6517, 6102, ...syncIds])
const samples = { 5001: [], 6517: [], 6102: [] }
for (const id of syncIds) samples[id] = []
const counts = {}
const skipped = []
for (const row of rows) {
    if (row.dir !== 's2c' || !want.has(row.id)) continue
    counts[row.id] = (counts[row.id] ?? 0) + 1
    const entry = byId.get(row.id)
    const typeName = entry?.rsp
    if (!typeName) { skipped.push(`id=${row.id} 无 schema`); continue }
    let body = blob.subarray(row.offset, row.offset + row.len)
    try {
        const type = root.lookupType(typeName)
        samples[row.id].push(type.toObject(type.decode(body), decodeOpts))
    } catch (error) {
        skipped.push(`id=${row.id} ${typeName}: ${error.message}`)
    }
}

const readJsonl = (prefix) => {
    const name = fs.readdirSync(dumpDir).filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl')).sort().pop()
    if (!name) return []
    const out = []
    for (const line of fs.readFileSync(path.join(dumpDir, name), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try { out.push(JSON.parse(line)) } catch { /* partial trailing line */ }
    }
    return out
}

const player = samples[5001][0]?.data ?? null
// Pet sync is incremental: merge every sample by guid.
const petMap = new Map()
const recordIds = new Set()   // 6517 record_pets is a plain list of pet config ids, not objects
for (const sample of samples[6517]) {
    for (const pet of sample?.pet_infos?.pets ?? []) if (pet?.guid !== undefined) petMap.set(String(pet.guid), pet)
    for (const id of sample?.record_pets ?? []) if (Number.isInteger(id) && id > 0) recordIds.add(id)
}
const recordMap = recordIds
const home = samples[6102][0] ?? null
const worldSample = samples[9103][0] ?? null

const ornaments = new Map()
for (const row of readJsonl('ornaments-')) {
    const guid = Number(row.guid)
    if (!Number.isInteger(guid) || guid <= 0) continue
    const prev = ornaments.get(guid)
    // keep the richest row seen for a guid (a later dump may carry the worn flag)
    if (!prev || (!prev.wear && row.wear)) ornaments.set(guid, row)
}
const tasks = new Map()
for (const row of readJsonl('taskstore-')) {
    if (Number.isInteger(row.task) && row.task > 0) tasks.set(row.task, row)
}
const finished = new Set()
for (const row of readJsonl('finishtasks-')) for (const id of row.finished ?? []) if (Number.isInteger(id)) finished.add(id)

// achievements / journey(旅录) / battle-pass(游记) memory snapshots: last full line wins
function lastMemory(kind) {
    const rows2 = readJsonl(kind + '-')
    return rows2.length ? rows2[rows2.length - 1] : null
}
const memory = { achievements: lastMemory('achievements'), journey: lastMemory('journey'), battlePass: lastMemory('battlepass'),
    sign: lastMemory('sign'), growup: lastMemory('growup'), homeMap: lastMemory('homemap'), worldMap: lastMemory('worldmap') }

const warnings = []
if (!player) warnings.push('没有 5001 EnterGame：请登录到角色选择并进入游戏后再退出')
if (!petMap.size) warnings.push('没有 6517 宠物同步：进入游戏后打开宠物页')
if (!home) warnings.push('没有 6102 家园同步：进入游戏后打开家园页')
if (!ornaments.size) warnings.push('没有饰品内存快照（ornaments-*.jsonl）：打开背包→饰品页并滑动列表')
if (!tasks.size) warnings.push('没有任务内存快照（taskstore-*.jsonl）：打开任务面板')
if (!finished.size) warnings.push('没有已完成任务快照（finishtasks-*.jsonl）：同样来自任务面板')
if (!memory.achievements) warnings.push('没有成就内存快照（achievements-*.jsonl）：进入游戏后打开成就页停留几秒')
if (!memory.journey) warnings.push('没有旅录内存快照（journey-*.jsonl）：进入游戏后打开旅录页停留几秒')
if (!memory.battlePass) warnings.push('没有游记/战令内存快照（battlepass-*.jsonl）：进入游戏后打开游记/战令页停留几秒')

const exportData = {
    kind: 'azur-official-save',
    version: 1,
    exportedAt: new Date().toISOString(),
    openId,
    source: { dumpDir: path.resolve(dumpDir), pid, plainFrames: rows.length, files: fs.readdirSync(dumpDir).sort() },
    counts: { ...counts, ornaments: ornaments.size, tasks: tasks.size, finished: finished.size, pets: petMap.size, records: recordMap.size },
    warnings,
    player,
    loginTime: samples[5001][0]?.time ?? null,
    pets: { pets: [...petMap.values()], recordPets: [...recordMap].sort((a, b) => a - b) },
    home,
    // every SCHomeSync sample (login sends inventory builds; entering home sends home_builds + hub)
    homeSamples: (() => {
        const byInventory = [...samples[6102]].sort((a, b) => (b.builds?.length ?? 0) - (a.builds?.length ?? 0))[0]
        const byBuilds = [...samples[6102]].sort((a, b) => (b.home_builds?.length ?? 0) - (a.home_builds?.length ?? 0))
        const list = [byInventory, ...byBuilds].filter(Boolean)
        return list.filter((s, i) => list.indexOf(s) === i).slice(0, 4)
    })(),
    world: worldSample
        ? { map_id: worldSample.map_info?.map_id ?? worldSample.map_id, players: (worldSample.map_info?.players ?? []).length }
        : null,
    syncs: Object.fromEntries(syncIds.filter((id) => samples[id].length).map((id) => [id, samples[id].slice(0, 3)])),
    ornaments: [...ornaments.values()],
    tasks: [...tasks.values()],
    finishedTasks: [...finished].sort((a, b) => a - b),
    memory,
    skipped: skipped.slice(0, 20),
}

const outPath = path.join(dumpDir, 'official-save-export.json')
fs.writeFileSync(outPath, JSON.stringify(exportData))

const heroes = player?.heros_info?.heros ?? []
const lines = [
    '',
    '===== 官服存档导出 =====',
    `文件        : ${outPath}`,
    `大小        : ${(fs.statSync(outPath).size / 1024).toFixed(0)} KiB`,
    `明文帧      : ${rows.length} 条（pid ${pid}）`,
    `玩家        : ${player ? `lv${player.basic_info?.lv} uid ${player.basic_info?.id} ${player.basic_info?.name ?? ''}` : '缺失'}`,
    `英雄/背包   : ${heroes.length} / ${player?.sbag_infos?.items?.length ?? 0}`,
    `灵子/属性   : ${player?.soulessence_infos?.soulessences?.length ?? 0} / ${player?.attr_infos?.attrs?.length ?? 0}`,
    `宠物/图鉴   : ${petMap.size} / ${recordMap.size}`,
    `家园        : ${home ? `等级 ${home.home_level_new_base?.level ?? home.home_lv} 建筑 ${home.builds?.length ?? 0}` : '缺失'}`,
    `饰品        : ${ornaments.size} 件（穿戴 ${[...ornaments.values()].filter((r) => r.wear).length}）`,
    `任务        : ${tasks.size} 条进行中 / ${finished.size} 条已完成`,
    `活动同步包  : ${Object.keys(exportData.syncs).length} 种（${Object.keys(exportData.syncs).join(', ') || '无'}）`,
    `成就/旅录/游记: ${memory.achievements ? (memory.achievements.items?.length ?? 0) + ' 条成就' : '缺失'} / ${memory.journey ? (memory.journey.datas?.length ?? 0) + ' 条任务 ' + (memory.journey.targets?.length ?? 0) + ' 个目标' : '缺失'} / ${memory.battlePass ? 'Lv' + memory.battlePass.level + ' exp ' + memory.battlePass.exp + ' 任务 ' + (memory.battlePass.tasks?.length ?? 0) : '缺失'}`,
    '',
]
if (warnings.length) {
    lines.push('⚠ 缺失项（补齐后再导出会完整）：', ...warnings.map((w) => `  - ${w}`), '')
} else {
    lines.push('✔ 全部数据齐全，可以直接发给鲸鲸处理。', '')
}
console.log(lines.join(os.EOL))
