// The official save references ornaments/weapons/runes by the official server's own instance
// numbering (hero.oguid = 2..241), whose definitions live in CSProtoAllEquipOrnamentSync (6031) --
// a message the capture never saw. Until that sync is captured, clear the references so the
// server's equipment validators do not reject the login.
//
//   node tools/fix_equipment.mjs <db.sqlite> <open_id> [--apply]
import process from 'node:process'
import Database from 'better-sqlite3'

const [dbPath, openId, flag] = process.argv.slice(2)
if (!dbPath || !openId) {
    console.error('usage: node tools/fix_equipment.mjs <db.sqlite> <open_id> [--apply]')
    process.exit(2)
}
const apply = flag === '--apply'
const db = new Database(dbPath)
const row = db
    .prepare('SELECT p.account_id, p.state FROM players p JOIN accounts a ON a.id=p.account_id WHERE a.open_id=?')
    .get(openId)
if (!row) {
    console.error(`no player for ${openId}`)
    process.exit(1)
}
const state = JSON.parse(row.state)
const heroes = state.player?.heros_info?.heros ?? []
let cleared = 0
for (const hero of heroes) {
    for (const key of ['oguid', 'wguid', 'waguid', 'rune_ids']) {
        const value = hero[key]
        if (Array.isArray(value)) {
            if (value.some((v) => v)) cleared++
            hero[key] = value.map(() => 0)
        } else if (value) {
            hero[key] = 0
            cleared++
        }
    }
}

// --- technology points: the template ledger was computed for its own level; the official player
// is level 38 with its own attr 205, so drop the managed mirror and let the server re-derive it.
let techReset = 0
if (state.home?.technology?.pointLedger !== undefined || state.technologyPointVersion !== undefined) {
    if (state.home?.technology) delete state.home.technology.pointLedger
    delete state.technologyPointVersion
    techReset = 1
}
console.log(`technology ledger dropped: ${techReset}`)

console.log(`heroes=${heroes.length} cleared_fields=${cleared} apply=${apply}`)
if (apply) {
    db.prepare('UPDATE players SET state=?, revision=revision+1, updated_at=? WHERE account_id=?').run(
        JSON.stringify(state),
        Math.floor(Date.now() / 1000),
        row.account_id,
    )
    console.log('written')
}
db.close()
