import test from 'node:test'
import assert from 'node:assert/strict'
import { configuration } from '../src/config.js'
import { Game } from '../src/game.js'
import { Tables, seedPlayer } from '../src/player.js'
import { Protocol } from '../src/protocol.js'
import { Store } from '../src/store.js'

const cfg = configuration(), tables = new Tables(cfg.tables), p = new Protocol(cfg.base), uid = 1202377068
function fixture(t) {
    const store = new Store(':memory:'), game = new Game(p, store, tables), session = {}
    t.after(() => store.close())
    let seq = 0
    for (const [key, publicId] of [['one', 3], ['two', 2], ['three', uid]]) {
        store.login(key, (id) => {
            const state = seedPlayer(tables, id, key)
            state.player.basic_info.id = publicId
            return state
        })
    }
    const call = (name, data = {}) => {
        const e = p.byName.get('CSProto' + name)
        return game.dispatch(session, { id: e.id, seq: ++seq, payload: p.encode(e.req, data) })
    }
    const decode = (packets, id) => p.root.lookupType(p.byId.get(id).rsp).decode(packets.find(x => x.id === id).payload)
    const login = call('Login', { open_id: 'three' }), entry = call('EnterGame', { open_id: 'three' })
    assert.equal(session.id, 3)
    return { store, game, login, entry, call, decode }
}

test('login and entry use saved public identity', t => {
    const { decode, login, entry } = fixture(t), auth = decode(login, 1001), data = decode(entry, 5001)
    assert.deepEqual([auth.pid, auth.guid, decode(entry, 5011).player_id, data.player_id, data.data.basic_info.id], Array(5).fill(uid))
})
test('encoded world entry identifies the owner and member', t => {
    const { decode, call } = fixture(t), w = decode(call('EnterWorldMap'), 9103)
    assert.deepEqual([w.creator_id, w.player_id, w.notify_id, w.map_info.creator_id, w.map_info.players[0].player_id], Array(5).fill(uid))
})
test('EnterHome accepts the imported creator and its legacy account alias', t => {
    const { decode, call } = fixture(t)
    for (const creator_id of [uid, 3, 0]) {
        assert.equal(decode(call('EnterHome', { creator_id }), 9103).creator_id, uid)
    }
})
test('EnterHome rejects a foreign creator', t => {
    const { call } = fixture(t)
    assert.throws(() => call('EnterHome', { creator_id: 2 }), { message: 'Visiting other homes is not implemented', code: 1021 })
})
test('chat routes the public selector to the peer account, not the colliding session key', t => {
    const { call, store } = fixture(t)
    call('ChatShieldOp', { tar_id: 3, op: 1 }) // public UID 3 belongs to internal account 1
    assert.equal(store.load(3).state.chatReads[1], 0)
    assert.equal(store.load(3).state.chatReads[3], undefined)
    store.transact(2, 0, s => { s.player.basic_info.id = 3 }, { defer: true })
    assert.throws(() => call('ChatShieldOp', { tar_id: 3, op: 1 }), /ambiguous player identity/)
})
test('5100 never uses an internal account key to grant a self projection', t => {
    const { decode, call, store } = fixture(t)
    const query = (...ids) => decode(call('PlayerInfo', { player_ids: ids }), 5100).player_infos
    for (const ids of [[], [uid]]) {
        const [own] = query(...ids)
        assert.equal(own.id, uid)
        assert(Object.hasOwn(own, 'account'))
    }
    const [peer] = query(3)
    assert.equal(peer.id, 3)
    assert.equal(peer.name.toString('base64'), store.load(1).state.player.basic_info.name)
    assert(!Object.hasOwn(peer, 'account'))
    assert.deepEqual(query(1), [])
    store.transact(2, 0, s => { s.player.basic_info.id = 3 }, { defer: true })
    assert.deepEqual(query(3, 2), []) // ambiguous UID and stale SQL identity
})

test('campaign member identities are projected per owner without changing delivery', t => {
    const { game, decode } = fixture(t)
    const packet = game.packet('CSProtoMultiCampaignBaseInfoSync', {
        player_list: [{ pid: 3 }, { pid: 1 }], player_attr_list: [{ player_id: 1 }],
        team_option_list: [{ player_id: 3 }], player_status_list: [{ player_id: 1 }],
    }, { recipient: 3 })
    const data = decode([packet], packet.id)
    assert.deepEqual(data.player_list.map(row => row.pid), [uid, 3])
    assert.equal(data.player_attr_list[0].player_id, 3)
    assert.equal(data.team_option_list[0].player_id, uid)
    assert.equal(data.player_status_list[0].player_id, 3)
    assert.equal(packet.recipient, 3)
})
