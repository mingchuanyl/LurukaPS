import { ErrorCode } from './error-codes.js'
import { ensure } from './handlers/common.js'

export function publicPlayerId(id) {
    ensure(Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff, 'Saved profile identity is malformed', ErrorCode.GameConfig)
    return id
}

// Client-generated battle indices, buff unique ids, summon entities and bullet links embed the
// login "pid" (saved basic_info.id). Imported official saves keep the retail uid there, which is
// not the internal account row id (c.id); validate/generate against the public uid first and keep
// accepting the legacy account id as an alias.
export function identityOwner(c) {
    const state = c?.state ?? c,
        id = publicPlayerId(state?.player?.basic_info?.id ?? c?.id)
    return id
}
export function identityOwnerMatches(c, value) {
    const bits = typeof value === 'bigint' ? value : BigInt(value)
    if (bits === BigInt(identityOwner(c))) return true
    return Number.isSafeInteger(c?.id) && c.id > 0 && bits === BigInt(c.id)
}

// Translate only player references. Never change recipients, session keys, or entity GUIDs.
export function worldIdentityWire(name, value, resolve) {
    const fields = (row, keys) => {
        const projected = { ...row }
        for (const key of keys) if (row[key]) projected[key] = resolve(row[key])
        return projected
    }
    if (name === 'CSProtoWorldMapSync') {
        const result = fields(value, ['creator_id', 'notify_id', 'player_id'])
        if (value.map_info) {
            result.map_info = fields(value.map_info, ['creator_id'])
            if (value.map_info.players) result.map_info.players = value.map_info.players.map(row => fields(row, ['player_id']))
        }
        return result
    }
    const result = { ...value }
    for (const [list, key] of [['player_list', 'pid'], ['player_attr_list', 'player_id'], ['team_option_list', 'player_id'], ['player_status_list', 'player_id']]) {
        if (value[list]) result[list] = value[list].map(row => fields(row, [key]))
    }
    return result
}
