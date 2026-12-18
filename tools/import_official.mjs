// Build a private-server save from the official client capture.
//
//   node tools/import_official.mjs <decoded.json> <template-db> <target-db> [openId]
//
// The server stores everything in players.state as JSON, and SCEnterGame is encoded straight from
// state.player (admin-accounts.js: encode(CSProtoEnterGame.rsp, { data: state.player })). So the
// captured SCEnterGame body *is* the player half of a save. Everything else (world, pets, tasks,
// bookkeeping counters) keeps the values of an existing local account used as the template.
import fs from 'node:fs'
import Database from 'better-sqlite3'
import { Protocol } from '../src/protocol.js'

const REPO = 'D:/mods/AzurPromilia_test/LurukaPS'
const [decodedPath, templateDb, targetDb, openIdArg] = process.argv.slice(2)
if (!decodedPath || !templateDb || !targetDb) {
    console.error('usage: node tools/import_official.mjs <decoded.json> <template-db> <target-db> [openId]')
    process.exit(2)
}
const openId = openIdArg || 'official-import'

const decoded = JSON.parse(fs.readFileSync(decodedPath, 'utf8'))
const enterGame = decoded.decoded?.['s2c:5001']?.samples?.[0]?.data
if (!enterGame) throw Error('decoded.json has no s2c:5001 sample (CSProtoEnterGame)')

// ---- template state (an existing local account) ----
const tpl = new Database(templateDb, { readonly: true })
const row = tpl.prepare('SELECT account_id, state FROM players ORDER BY account_id LIMIT 1').get()
tpl.close()
if (!row) throw Error(`template database has no player: ${templateDb}`)
const state = JSON.parse(row.state)

// ---- swap in the official player half ----
const official = structuredClone(enterGame)
state.player = official
// keep the local account's own identity bookkeeping consistent, but report what changed
const before = JSON.parse(row.state).player.basic_info
const after = official.basic_info

// ---- write a new account into the target database ----
const db = new Database(targetDb)
db.pragma('journal_mode = DELETE')
const now = Math.floor(Date.now() / 1000)
let account = db.prepare('SELECT id FROM accounts WHERE open_id=?').get(openId)
let accountId
if (account) accountId = account.id
else accountId = Number(db.prepare('INSERT INTO accounts(open_id, created_at) VALUES(?,?)').run(openId, now).lastInsertRowid)
db.prepare(
    'INSERT INTO players(account_id, state, revision, updated_at) VALUES(?,?,0,?) ' +
        'ON CONFLICT(account_id) DO UPDATE SET state=excluded.state, revision=players.revision+1, updated_at=excluded.updated_at',
).run(accountId, JSON.stringify(state), now)

// ---- validate: the server must be able to encode SCEnterGame from this state ----
const protocol = new Protocol(REPO)
let encodedBytes = 0
try {
    encodedBytes = protocol.encode('cs.SCEnterGame', { data: state.player }).length
} catch (error) {
    console.error('VALIDATION FAILED:', error.message)
    process.exit(1)
}

const writable = db.prepare('SELECT length(state) AS n FROM players WHERE account_id=?').get(accountId)
db.close()

console.log(`open_id      : ${openId} (account_id ${accountId})`)
console.log(`player       : ${after.name} lv${after.lv} id=${after.id}`)
console.log(`template was : ${before.name} lv${before.lv} id=${before.id}`)
console.log(`heros        : ${official.heros_info?.heros?.length ?? 0}`)
console.log(`bag items    : ${official.sbag_infos?.items?.length ?? 0}`)
console.log(`attrs        : ${official.attr_infos?.attrs?.length ?? 0}`)
console.log(`state bytes  : ${writable.n}`)
console.log(`SCEnterGame  : encodes to ${encodedBytes} bytes (client-side limit is 1 MiB per frame)`)
console.log(`target db    : ${targetDb}`)
