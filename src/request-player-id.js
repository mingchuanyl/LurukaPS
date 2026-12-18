import { ErrorCode } from './error-codes.js'
import { ensure } from './handlers/common.js'

// An actor assertion never selects an account: either spelling means this session.
export function isRequestActor(c, id) {
    return id === c.id || (Number.isSafeInteger(id) && id > 0 && id === c.state.player.basic_info.id)
}

// Peer selectors, unlike actor assertions, must not alias an internal account.
export function requestPeer(store, c, id) {
    const account = store.accountsForPublicIds([id], c).get(id)
    ensure(account, 'Unknown or ambiguous player identity', ErrorCode.InvalidTarget)
    return account
}
