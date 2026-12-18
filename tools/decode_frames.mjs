// Decode the captured gate frames with the same protobuf schema the private server uses.
//   node decode_frames.mjs <dumpDir>
// c2s frames still carry the 25-byte wire header (dumped at GateGcmCipher.Seal); s2c frames are
// the bare protobuf body taken from NetMsgData.bytes.
import fs from 'node:fs'
import path from 'node:path'
import protobuf from 'protobufjs'
import { decompressLz4 } from '../src/compression.js'

const REPO = 'D:/mods/AzurPromilia_test/LurukaPS'
const dumpDir = process.argv[2] || 'D:/mods/AzurPromilia_test/CAPTURE_B/dump-20261214-2156'

// ---- schema: same merge the server does (protocol.js) ----
const merged = { nested: {} }
const merge = (target, source) => {
    for (const [name, value] of Object.entries(source)) {
        if (!target[name]) target[name] = value
        else if (value.nested && !value.fields && !value.values) merge(target[name].nested, value.nested)
    }
}
const protoDir = path.join(REPO, 'proto/lua/proto')
for (const f of fs.readdirSync(protoDir).filter((f) => f.endsWith('.proto'))) {
    const parsed = protobuf.parse(fs.readFileSync(path.join(protoDir, f), 'utf8'), { keepCase: true }).root.toJSON()
    merge(merged.nested, parsed.nested)
}
const root = protobuf.Root.fromJSON(merged)
root.resolveAll()

const entries = JSON.parse(fs.readFileSync(path.join(REPO, 'configs/protocol.json'), 'utf8'))
const byId = new Map(entries.map((e) => [e.id, e]))

// ---- frames ----
const idxFile = fs.readdirSync(dumpDir).filter((f) => f.startsWith('plain-') && f.endsWith('.jsonl')).sort().pop()
if (!idxFile) throw Error(`no plain-*.jsonl in ${dumpDir}`)
const pid = idxFile.match(/plain-(\d+)\.jsonl/)[1]
const blob = fs.readFileSync(path.join(dumpDir, `plain-${pid}.bin`))
const rows = fs.readFileSync(path.join(dumpDir, idxFile), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))

const decodeOpts = { longs: String, enums: String, bytes: String, defaults: false, arrays: true, objects: true }
const out = { dumpDir, pid, decoded: {}, skipped: [] }
const stats = new Map()

for (const row of rows) {
    const raw = blob.subarray(row.offset, row.offset + row.len)
    const entry = byId.get(row.id)
    const typeName = row.dir === 'c2s' ? entry?.req : entry?.rsp
    if (!typeName) { out.skipped.push(`${row.dir} id=${row.id} (no schema)`); continue }
    let body
    if (row.dir === 'c2s') {
        if (raw.length < 25) continue
        const flag = raw[4]
        // Dumped at GateGcmCipher.Seal, i.e. before sealing: flag may already say GCM but the body
        // is plaintext. Only bit 1 (LZ4) changes the bytes.
        body = flag & 1 ? decompressLz4(raw.subarray(25)) : raw.subarray(25)
    } else {
        body = raw
    }
    let value
    try {
        const type = root.lookupType(typeName)
        value = type.toObject(type.decode(body), decodeOpts)
    } catch (error) {
        out.skipped.push(`${row.dir} id=${row.id} ${typeName}: ${error.message}`)
        continue
    }
    const key = `${row.dir}:${row.id}`
    const bucket = (out.decoded[key] ??= { id: row.id, dir: row.dir, name: entry.name, type: typeName, samples: [], count: 0 })
    bucket.count++
    if (bucket.samples.length < 3) bucket.samples.push(value)
    const s = (stats.get(key) ?? { n: 0, bytes: 0, name: entry.name, type: typeName })
    s.n++; s.bytes += row.len
    stats.set(key, s)
}

fs.writeFileSync(path.join(dumpDir, 'decoded.json'), JSON.stringify(out, null, 1))
const lines = [`# 明文解码报告（${pid}）`, '', `- dump: ${dumpDir}`, `- 帧数: ${rows.length}`, '', '| key | 名称 | 类型 | 帧数 | 字节 |', '|---|---|---|---|---|']
for (const [k, s] of [...stats].sort((a, b) => b[1].n - a[1].n))
    lines.push(`| ${k} | ${s.name} | ${s.type} | ${s.n} | ${s.bytes} |`)
if (out.skipped.length) {
    lines.push('', `## 跳过 ${out.skipped.length} 条`, ...out.skipped.slice(0, 20).map((s) => `- ${s}`))
}
fs.writeFileSync(path.join(dumpDir, 'DECODED.md'), lines.join('\n'))
console.log(lines.slice(0, 14).join('\n'))
console.log(`\n全量: ${path.join(dumpDir, 'decoded.json')}`)
console.log(`报告: ${path.join(dumpDir, 'DECODED.md')}`)
console.log(`跳过: ${out.skipped.length}`)
