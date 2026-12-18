// Rebuild starts from a fresh seed + the official capture. Wall-clock/daily ledgers the capture
// never carries (login streak, attendance, Pami mail, mailbox, stamina/weekly/daily clocks) would
// reset to the template's stale values on every deploy, making 来自星海的礼赠 / 帕米邮局 reappear
// uncompleted. Carry those ledgers over from the account's own previous live row instead.

// Top-level ledgers owned by the running server clock, not by the official capture export.
export const RUNTIME_LEDGER_KEYS = [
    'loginDayProgress',
    'activityLoginDays',
    'activityDay',
    'pamiMail',
    'mail',
    'mailboxV1',
    'staminaRecovery',
    'weeklyDungeonQuota',
    'worldDailyCollectionClock',
    'worldChestHistory',
    'worldMaterialCollectionProgress',
    'sceneFirstVisits',
    'socialWheel',
]
// Cell ledgers inside state.home that reset with the calendar day.
export const HOME_RUNTIME_KEYS = ['dormGiftDay', 'dormTopics']

export function carryRuntimeLedgers(state, previous, tables) {
    const carried = []
    if (!previous || typeof previous !== 'object') return carried
    for (const key of RUNTIME_LEDGER_KEYS) {
        if (previous[key] === undefined) continue
        if (state[key] !== undefined && JSON.stringify(state[key]) === JSON.stringify(previous[key])) continue
        state[key] = structuredClone(previous[key])
        carried.push(key)
    }
    if (previous.home && typeof previous.home === 'object') {
        state.home ??= {}
        for (const key of HOME_RUNTIME_KEYS) {
            if (previous.home[key] === undefined) continue
            if (state.home[key] !== undefined && JSON.stringify(state.home[key]) === JSON.stringify(previous.home[key]))
                continue
            state.home[key] = structuredClone(previous.home[key])
            carried.push('home.' + key)
        }
    }
    // Attendance (type 1/3, e.g. 2001 来自星海的礼赠): the official GameEventStore snapshot has no
    // entry for it and 10400 never pushes its card, so keep the live sign ledger (and claims).
    const rows = tables.get('game_events').filter((row) => row.type === 1 || row.type === 3)
    for (const row of rows) {
        const prev = previous.activities?.[row.id],
            entry = state.activities?.[row.id]
        if (!prev || typeof prev !== 'object') continue
        if (entry?.sign?.count > 0 || entry?.sign?.reward_count > 0) continue
        const sign = prev.sign
        if (!sign || !(Number(sign.count) >= 1)) continue
        if (!Number.isSafeInteger(sign.count) || !Number.isSafeInteger(sign.reward_count)) continue
        if (sign.reward_count > sign.count) continue
        const next = (state.activities ??= {})[row.id] ?? {}
        next.sign = structuredClone(sign)
        next.claims = [...new Set([...(next.claims ?? []), ...(Array.isArray(prev.claims) ? prev.claims : [])])]
        if (prev.opened !== undefined && next.opened === undefined) next.opened = prev.opened
        state.activities[row.id] = next
        carried.push('activities.' + row.id + '.sign')
    }
    return carried
}
