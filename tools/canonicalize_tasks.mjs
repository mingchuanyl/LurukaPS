// Rewrite state.tasks through the same code path the GM task editor uses (AdminTasks.apply), so
// imported tasks carry the exact fields a canonical active task has: acceptTask-built nodes,
// finish_nodes ordering, client_trace + taskTraceChoices, taskEpochs, condition-derived node_values.
//
//   node tools/canonicalize_tasks.mjs <db.sqlite> <open_id> [--apply]
import fs from 'node:fs'
import process from 'node:process'
import Database from 'better-sqlite3'
import { Tables } from '../src/player.js'
import { Protocol } from '../src/protocol.js'
import { AdminTasks } from '../src/admin-tasks.js'

const [dbPath, openId] = process.argv.slice(2)
const apply = process.argv.slice(2).includes('--apply')
if (!dbPath || !openId) {
    console.error('usage: node canonicalize_tasks.mjs <db.sqlite> <open_id> [--apply]')
    process.exit(2)
}
const tables = new Tables('D:/mods/AzurPromilia_test/local-test/Tables')
const protocol = new Protocol('D:/mods/AzurPromilia_test/LurukaPS')
const gm = { game: { tables, clock: () => Math.floor(Date.now() / 1000) }, protocol }
const admin = new AdminTasks(gm)
const db = new Database(dbPath)
const account = db.prepare('SELECT id FROM accounts WHERE open_id=?').get(openId)
if (!account) throw Error('no account')
const row = db.prepare('SELECT state FROM players WHERE account_id=?').get(account.id)
const state = JSON.parse(row.state)
const wanted = (state.tasks ?? []).map((t) => ({
    taskId: t.task_id,
    activeNodes: (t.nodes ?? []).map((n) => n.node_id),
    finishedNodes: [...(t.finish_nodes ?? [])],
}))
let ok = 0
const failures = []
for (const t of wanted) {
    const config = tables.find('task', t.taskId)
    try {
        const result = admin.apply(state, {
            taskId: t.taskId,
            status: 'active',
            activeNodes: t.activeNodes.length ? [t.activeNodes[0]] : undefined,
            finishedNodes: t.finishedNodes,
            trace: config?.type === 1,
        })
        ok++
        console.log(`canonical ${t.taskId}: active=${t.activeNodes.join(',')} finished=${t.finishedNodes.length} -> ${result.summary.map((x) => x.join(':')).join(' | ').slice(0, 160)}`)
    } catch (error) {
        failures.push([t.taskId, error.message ?? String(error)])
        console.log(`SKIP ${t.taskId}: ${error.code ?? ''} ${error.message ?? error}`)
    }
}
admin.validate(state)
console.log(`canonicalized ${ok}/${wanted.length}, failures=${failures.length}`)
if (apply) {
    db.prepare('UPDATE players SET state=?, revision=revision+1 WHERE account_id=?').run(JSON.stringify(state), account.id)
    console.log('written')
}
db.close()
