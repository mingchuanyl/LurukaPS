// Decode a TABLE_CAPTURE dump and distill the official data needed to fill the
// tables our client-package table dump cannot provide (notably server-only
// repeat_event_task rows and the real activity submit snapshot).
//
//   node export_table_capture.mjs <dumpDir> [--out <json>]
//
// Output: <dumpDir>/table-capture-export.json
import fs from 'node:fs'
import path from 'node:path'
import protobuf from 'protobufjs'
import { decompressLz4 } from '../src/compression.js'

const REPO = process.env.LURUKAPS_REPO ?? 'D:/mods/AzurPromilia_test/LurukaPS'
const dumpDir = process.argv[2]
if (!dumpDir || !fs.existsSync(dumpDir)) {
    console.error('usage: node export_table_capture.mjs <dumpDir> [--out <json>]')
    process.exit(2)
}
const outPath =
    process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : path.join(dumpDir, 'table-capture-export.json')
const WATCH = new Set([10001, 30001, 10500, 10501, 10502, 10503, 10504, 10505, 10507, 10508, 10400, 10406, 10415, 6070, 6071, 6072, 6073, 6074, 6075, 6076])
const TARGET_IDS = new Set([10500, 10501, 10502, 10503, 10504, 10505, 10507, 10508, 10406, 10415, 6070, 6071, 6072, 6073, 6074, 6075, 6076])

// schema: same merge as the server's protocol.js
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

const idxName = fs
    .readdirSync(dumpDir)
    .filter((f) => f.startsWith('plain-') && f.endsWith('.jsonl'))
    .sort()
    .pop()
if (!idxName) {
    console.error(`没有找到明文帧索引（plain-*.jsonl）：${dumpDir}`)
    process.exit(2)
}
const pid = idxName.match(/plain-(\d+)\.jsonl/)[1]
const blob = fs.readFileSync(path.join(dumpDir, `plain-${pid}.bin`))
const rows = fs
    .readFileSync(path.join(dumpDir, idxName), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))
const decodeOpts = { longs: String, enums: String, bytes: String, defaults: false, arrays: true, objects: true }

const warnings = []
const events = []
const activitySync = []
const frameCounts = {}
let decoded = 0
let skipped = 0

function decodeFrame(row) {
    const entry = byId.get(row.id)
    const typeName = row.dir === 'c2s' ? entry?.req : entry?.rsp
    if (!typeName) return { error: `${row.dir} id=${row.id} no schema` }
    const raw = blob.subarray(row.offset, row.offset + row.len)
    let body
    if (row.dir === 'c2s') {
        if (raw.length < 25) return { error: 'c2s frame shorter than header' }
        const flag = raw[4]
        // c2s stored by the gate Seal hook is plaintext including its 25-byte
        // wire header; flag 4 is a normal observed value (not encryption).
        // Only bit 1 means the body is LZ4-compressed in this capture format.
        body = flag & 1 ? decompressLz4(raw.subarray(25)) : raw.subarray(25)
    } else body = raw
    const type = root.lookupType(typeName)
    return { typeName, name: entry.name, value: type.toObject(type.decode(body), decodeOpts) }
}

for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const key = `${row.dir}:${row.id}`
    frameCounts[key] ??= { id: row.id, dir: row.dir, name: byId.get(row.id)?.name ?? null, count: 0, bytes: 0 }
    frameCounts[key].count++
    frameCounts[key].bytes += row.len ?? 0
    if (!TARGET_IDS.has(row.id) && row.id !== 10400) continue
    let frame
    try {
        frame = decodeFrame(row)
    } catch (error) {
        skipped++
        if (skipped <= 20) warnings.push(`帧#${index} ${row.dir} id=${row.id}: ${error.message}`)
        continue
    }
    if (frame.error) {
        skipped++
        continue
    }
    decoded++
    if (row.id === 10400) {
        activitySync.push({ index, ...frame })
        if (activitySync.length > 3) activitySync.shift()
        continue
    }
    events.push({
        index,
        dir: row.dir,
        id: row.id,
        name: frame.name,
        type: frame.typeName,
        len: row.len,
        data: frame.value,
    })
    if (events.length > 600) events.shift()
}

// ---- repeat_event task observations (for reconstructing repeat_event_task rows) ----
const tasks = new Map()
function taskKey(eventId, taskId) {
    return `${eventId}:${taskId}`
}
for (const frame of events) {
    if (frame.id !== 10504 && frame.id !== 10505) continue
    if (frame.dir !== 's2c') continue
    const list = frame.data?.finished_task_data ?? frame.data?.finishedTaskData ?? []
    for (const item of list) {
        const eventId = Number(item.event_id ?? item.eventId)
        const taskId = Number(item.task_id ?? item.taskId)
        if (!Number.isSafeInteger(eventId) || !Number.isSafeInteger(taskId)) continue
        const key = taskKey(eventId, taskId)
        let record = tasks.get(key)
        if (!record) {
            record = {
                event_id: eventId,
                task_id: taskId,
                history: [],
                max_value: 0,
                max_status: 0,
            }
            tasks.set(key, record)
        }
        const value = Number(item.value ?? 0)
        const status = Number(item.status ?? 0)
        const last = record.history[record.history.length - 1]
        if (!last || last.value !== value || last.status !== status)
            record.history.push({ at: frame.index, value, status })
        record.max_value = Math.max(record.max_value, value)
        record.max_status = Math.max(record.max_status, status)
    }
}

// pair 10507 claim requests with their s2c Rewards response
const claims = []
let pendingClaim = null
for (const frame of events) {
    if (frame.id !== 10507) continue
    if (frame.dir === 'c2s') {
        pendingClaim = frame
        continue
    }
    claims.push({
        request_index: pendingClaim?.index ?? null,
        response_index: frame.index,
        requested_task_ids: pendingClaim?.data?.u32s ?? pendingClaim?.data?.taskIds ?? [],
        rewards: frame.data?.rewards ?? [],
        reward_src: frame.data?.src ?? null,
    })
    pendingClaim = null
}

const repeatTaskCandidates = [...tasks.values()]
    .sort((a, b) => a.event_id - b.event_id || a.task_id - b.task_id)
    .map((record) => {
        const doneFrame = record.history.find((h) => h.status !== 0)
        return {
            ...record,
            first_done_value: doneFrame ? doneFrame.value : null,
            claimed: record.max_status >= 2,
        }
    })

// ---- read-only memory dumps written by capture_gate.dll in the same session ----
function findFiles(kind) {
    return fs
        .readdirSync(dumpDir)
        .filter((f) => f.startsWith(`${kind}-`) && f.endsWith('.jsonl'))
        .sort()
}
function lastJsonLine(file) {
    try {
        const lines = fs.readFileSync(path.join(dumpDir, file), 'utf8').split(/\r?\n/).filter(Boolean)
        for (let i = lines.length - 1; i >= 0; i--) {
            try {
                return JSON.parse(lines[i])
            } catch {
                continue
            }
        }
    } catch {
        return null
    }
    return null
}
function readAllJsonLines(file, maxLines = 4000) {
    try {
        const lines = fs.readFileSync(path.join(dumpDir, file), 'utf8').split(/\r?\n/).filter(Boolean)
        const out = []
        for (const line of lines.slice(-maxLines)) {
            try {
                out.push(JSON.parse(line))
            } catch {
                continue
            }
        }
        return out
    } catch {
        return []
    }
}

const memFiles = {
    achievements: findFiles('achievements')[0] ?? null,
    battlepass: findFiles('battlepass')[0] ?? null,
    journey: findFiles('journey')[0] ?? null,
    sign: findFiles('sign')[0] ?? null,
    finishtasks: findFiles('finishtasks')[0] ?? null,
    taskstore: findFiles('taskstore')[0] ?? null,
    repeatEvent: findFiles('repeat-event')[0] ?? null,
    growup: findFiles('growup')[0] ?? null,
    homemap: findFiles('homemap')[0] ?? null,
    worldmap: findFiles('worldmap')[0] ?? null,
}

// Repeat event task store memory (GameActReDungeonStore.m_taskDic): merge into task observations.
const repeatMemorySnapshots = []
if (memFiles.repeatEvent) {
    const seen = new Set()
    for (const row of readAllJsonLines(memFiles.repeatEvent)) {
        if (!row || !Array.isArray(row.tasks)) continue
        const key = JSON.stringify([row.eventId, row.taskGroupId, row.tasks])
        if (seen.has(key)) continue
        seen.add(key)
        repeatMemorySnapshots.push(row)
        for (const item of row.tasks) {
            const taskId = Number(item.id)
            if (!Number.isSafeInteger(taskId)) continue
            const eventId = Number(row.eventId) || 10001
            const key2 = taskKey(eventId, taskId)
            let record = tasks.get(key2)
            if (!record) {
                record = { event_id: eventId, task_id: taskId, history: [], max_value: 0, max_status: 0 }
                tasks.set(key2, record)
            }
            const value = Number(item.process ?? 0)
            const status = Number(item.state ?? 0)
            const last = record.history[record.history.length - 1]
            if (!last || last.value !== value || last.status !== status)
                record.history.push({ at: `mem:${repeatMemorySnapshots.length - 1}`, value, status })
            record.max_value = Math.max(record.max_value, value)
            record.max_status = Math.max(record.max_status, status)
        }
    }
}
const repeatTaskCandidatesFinal = [...tasks.values()]
    .sort((a, b) => a.event_id - b.event_id || a.task_id - b.task_id)
    .map((record) => {
        const doneFrame = record.history.find((h) => h.status !== 0)
        return { ...record, first_done_value: doneFrame ? doneFrame.value : null, claimed: record.max_status >= 2 }
    })
const submitActivity = events.filter((f) => f.id === 10406)
if (!submitActivity.length) warnings.push('可选：未捕获到栗栗花的大计划提交(10406)：官方 10400 活动列表暂未开放 30001，当前无页面属正常')
const enteredRepeat = events.some((f) => f.id === 10502 || f.id === 10503)
const repeatSync = events.some((f) => f.dir === 's2c' && [10500, 10501, 10508].includes(f.id))
const shopFrames = events.filter((f) => f.id >= 6070 && f.id <= 6076)
if (!enteredRepeat) warnings.push('未捕获到进入祖灵战歌副本(10502/10503)：请实际进入一次副本（消耗体力、打完/结算或退出）')
if (!repeatSync) warnings.push('未捕获到祖灵战歌副本同步(10500/10501/10508)：进入副本后打完或结算一次并停留几秒')
if (!shopFrames.length) warnings.push('选做：未捕获到星光商店打开/购买(6070-6076)：在活动页打开交换商店并点一次阶段/商品')

const memAchievements = memFiles.achievements ? lastJsonLine(memFiles.achievements) : null
const memBattlePass = memFiles.battlepass ? lastJsonLine(memFiles.battlepass) : null
const memJourney = memFiles.journey ? lastJsonLine(memFiles.journey) : null
const memSign = memFiles.sign ? lastJsonLine(memFiles.sign) : null
const memFinish = memFiles.finishtasks ? lastJsonLine(memFiles.finishtasks) : null
const memTaskStoreRows = memFiles.taskstore ? readAllJsonLines(memFiles.taskstore) : []
const memTaskLatest = new Map()
for (const row of memTaskStoreRows) if (row && Number.isSafeInteger(row.task)) memTaskLatest.set(row.task, row)
const memGrowup = memFiles.growup ? lastJsonLine(memFiles.growup) : null
const memHomemap = memFiles.homemap ? lastJsonLine(memFiles.homemap) : null
const memWorldmap = memFiles.worldmap ? lastJsonLine(memFiles.worldmap) : null

const memory = {
    files: memFiles,
    repeatEvent: {
        snapshots: repeatMemorySnapshots.slice(-20),
        last: repeatMemorySnapshots.at(-1) ?? null,
        tasks: repeatTaskCandidatesFinal,
    },
    activities: memSign?.events ?? [],
    activityFinished: memSign?.finished ?? [],
    achievements: memAchievements
        ? {
              award: memAchievements.award ?? null,
              items: memAchievements.items ?? [],
              targetItems: (memAchievements.items ?? []).filter((it) =>
                  [1030037, 4030017, 4040007, 4040008, 4040009, 4040010, 4040011].includes(it.id),
              ),
              finish: memAchievements.finish ?? null,
          }
        : null,
    battlepass: memBattlePass
        ? {
              ...memBattlePass,
              targetTasks: (memBattlePass.tasks ?? []).filter((t) => [1001308, 1001309, 1001310].includes(t.task)),
          }
        : null,
    journey: memJourney
        ? {
              curPoint: memJourney.curPoint,
              maxPoint: memJourney.maxPoint,
              traceId: memJourney.traceId,
              pointRewarded: memJourney.pointRewarded ?? [],
              rewarding: memJourney.rewarding ?? [],
              completed: memJourney.completed ?? [],
              newTask: (memJourney.datas ?? []).filter((d) => d.id === 40008),
              newTargets: (memJourney.targets ?? []).filter((t) => t.id === 5040008 || t.journey === 40008),
          }
        : null,
    finishedTasks: memFinish?.finished ?? null,
    taskStore: Object.fromEntries([...memTaskLatest.entries()].map(([id, row]) => [id, row])),
    growup: memGrowup ? { hasRt: !!memGrowup.rt, hasNday: !!memGrowup.nday } : null,
    homemap: memHomemap ? { builds: memHomemap.builds?.length ?? null, blocks: memHomemap.blocks ?? null } : null,
    worldmap: memWorldmap
        ? {
              maps: memWorldmap.maps?.length ?? null,
              missions: memWorldmap.missions?.length ?? null,
              marks: memWorldmap.marks?.length ?? null,
              discovered: memWorldmap.discovered?.length ?? null,
              waypoints: memWorldmap.waypoints?.length ?? null,
          }
        : null,
}

const customProbes = fs
    .readdirSync(dumpDir)
    .filter((f) => /^custom-.*\.jsonl$/.test(f))
    .sort()
    .map((file) => {
        const last = lastJsonLine(file)
        return last ? { file, ...last } : { file, error: 'empty' }
    })

const hookLogName = fs.readdirSync(dumpDir).find((f) => /^capture-\d+\.log$/.test(f))
const hookLog = hookLogName
    ? fs
          .readFileSync(path.join(dumpDir, hookLogName), 'utf8')
          .split(/\r?\n/)
          .filter((l) => /hooks:|repeat\(mem\):|tasks\(mem\)|repeat-event|custom\(raw\)|dyn config:/.test(l))
          .slice(-60)
    : []

const out = {
    kind: 'azur-table-capture',
    version: 2,
    exportedAt: new Date().toISOString(),
    dumpDir,
    pid,
    frames: rows.length,
    decoded,
    skipped,
    warnings,
    repeatEvent: {
        tasks: repeatTaskCandidatesFinal,
        claims,
        frames: events.filter((f) => [10500, 10501, 10502, 10503, 10504, 10505, 10507, 10508].includes(f.id)),
    },
    shop: {
        frames: shopFrames,
    },
    activitySubmit: submitActivity,
    activitySync: activitySync.map(({ index, name, type, value }) => ({ index, name, type, data: value })),
    memory: { ...memory, customProbes },
    hookLog,
    frameCounts: Object.values(frameCounts).sort((a, b) => b.count - a.count),
}
fs.writeFileSync(outPath, JSON.stringify(out, null, 1))
console.log(
    `重复挑战任务：${repeatTaskCandidatesFinal.length} 条观测（内存快照 ${repeatMemorySnapshots.length} 个），领奖记录 ${claims.length} 条，活动提交帧 ${submitActivity.length} 条`,
)
for (const t of repeatTaskCandidatesFinal)
    console.log(
        `   任务 ${t.task_id} (event ${t.event_id}) max_value=${t.max_value} status=${t.max_status} 历史=${t.history
            .map((h) => `${h.value}/${h.status}`)
            .join(' -> ')}`,
    )
if (memFiles.repeatEvent) console.log(`内存文件：${memFiles.repeatEvent}（${repeatMemorySnapshots.length} 个不同快照）`)
else warnings.push('内存文件 repeat-event-*.jsonl 未生成：新注入 DLL 未命中祖灵战歌页面（请确认打开的是活动→祖灵战歌页签）')
for (const w of warnings) console.log('   ! ' + w)
console.log(`导出完成：${outPath}`)
