// Local environment: simulated payment SDK bridge for this server's scanned
// gateway (LURUKAPS_PAY_BASE); no standalone payment gateway is required.
//
// Flow: the client asks the game server for a pay order. Instead of granting
// instantly, the server issues an order token, returns errcode 0 with a
// callback_url pointing at the standalone pay gateway, and waits for the player
// to confirm on the scanned web page. A poller (started by the socket loop)
// reads the gateway status and only then runs the original purchase handler.
//
// Everything is simulated: no real charge, no external provider.
import { createHmac, randomInt } from 'node:crypto'

const PRESENT = (value) => ['paid', 'cancelled', 'expired'].includes(value)

export function createSimPayments({ tables, store, grant, base, secret, ttl = 120 }) {
    const root = String(base ?? '').replace(/\/+$/, '')
    const enabled = Boolean(root && secret)
    /** @type {Map<string, string>} */
    const results = new Map()
    const inflight = new Set()
    const empty = () => ({ enabled, begin, poll })

    const sign = (value) => createHmac('sha256', secret ?? '').update(String(value)).digest('hex').slice(0, 32)

    function payloadFor(entry) {
        return {
            oid: entry.oid,
            uid: entry.uid,
            uname: entry.uname,
            product: entry.product,
            title: entry.title,
            amount: entry.amount,
            coins: entry.coins,
            count: entry.count,
            exp: entry.exp,
        }
    }

    function begin(c, input, isMall, meta) {
        const oid = String(Date.now() * 1000 + randomInt(0, 999))
        const now = Math.floor(c.now ?? Date.now() / 1000)
        const entry = {
            oid,
            input,
            isMall,
            created: Date.now(),
            exp: Date.now() + ttl * 1000,
            uid: Number(c.state.player.basic_info.id),
            uname: String(c.state.player.basic_info.name ?? '').slice(0, 64),
            product: String(meta.product ?? ''),
            title: String(meta.title ?? '充值'),
            amount: Number(meta.amount ?? 0),
            coins: Number(meta.coins ?? 0),
            count: Number(meta.count ?? 1),
            sdk: Number(meta.sdk ?? 0),
            shop: Number(meta.shop ?? 0),
            goods: Number(meta.goods ?? 0),
            sign: '',
        }
        entry.sign = sign([oid, entry.uid, entry.amount, entry.coins, entry.count, entry.exp].join('|'))
        entry.query = sign(oid)
        c.state.mall ??= {}
        c.state.mall.simOrders ??= {}
        c.state.mall.simOrders[oid] = entry
        // Fire-and-forget registration so the bills page knows the amount even
        // before the player opens the scanned link.
        void fetch(`${root}/api/orders`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-pay-sign': sign(JSON.stringify(payloadFor(entry))) },
            body: JSON.stringify(payloadFor(entry)),
            signal: AbortSignal.timeout(3000),
        }).catch(() => {})
        const payUrl = `${root}/pay/${oid}`
        const value = {
            errcode: 0,
            order_id: Number(oid),
            purchase_sdk_id: entry.sdk,
            purchase_sdk_item: 'lurukaps-sim',
            buy_count: entry.count,
            callback_url: payUrl,
            order_sign: entry.sign,
            ext_info: JSON.stringify({
                mode: 'simulated',
                pay_url: payUrl,
                qr_url: `${root}/qr/${oid}.svg`,
                matrix_url: `${root}/qr/${oid}.txt`,
                status_url: `${root}/api/order/${oid}?s=${entry.query}`,
                bills_url: `${root}/bills/${entry.uid}`,
                amount: (entry.amount / 100).toFixed(2),
                coins: entry.coins,
                expires: Math.floor(entry.exp / 1000),
            }),
        }
        if (isMall) {
            value.pay_shop_id = entry.shop
            value.pay_goods_id = entry.goods
            c.push('SCProtoPlayerMallCreatePayOrderNtf', value)
        } else {
            c.push('SCProtoNonMallCreatePayOrderNtf', value)
        }
        return {}
    }

    function close(c, entry, status) {
        c.state.mall.simOrders && delete c.state.mall.simOrders[entry.oid]
        // -9999 is the local sentinel the client treats as "order closed".
        const value = {
            errcode: 0xffffffff - 9998,
            order_id: Number(entry.oid),
            purchase_sdk_id: entry.sdk,
            purchase_sdk_item: `lurukaps-sim-${status}`,
            buy_count: entry.count,
            ext_info: JSON.stringify({ mode: 'simulated', status }),
        }
        if (entry.isMall) {
            value.pay_shop_id = entry.shop
            value.pay_goods_id = entry.goods
            c.push('SCProtoPlayerMallCreatePayOrderNtf', value)
        } else c.push('SCProtoNonMallCreatePayOrderNtf', value)
    }

    async function check(accountId, entry) {
        inflight.add(entry.oid)
        try {
            const response = await fetch(`${root}/api/order/${entry.oid}?s=${entry.query}`, {
                signal: AbortSignal.timeout(3000),
            })
            if (!response.ok) return
            const data = await response.json()
            if (PRESENT(String(data.status))) results.set(entry.oid, String(data.status))
        } catch {
            /* gateway offline: keep the order pending */
        } finally {
            inflight.delete(entry.oid)
        }
    }

    // Called from the socket loop; returns protocol descriptors to push.
    function poll(accountId) {
        const out = []
        const orders = store.read(accountId, (state) => {
            const map = state.mall?.simOrders
            if (!map) return []
            return Object.values(map).map((entry) => ({
                oid: entry.oid,
                sign: entry.sign,
                exp: entry.exp,
                entry,
            }))
        })
        if (!orders.length) {
            for (const oid of [...results.keys()]) results.delete(oid)
            return out
        }
        const now = Date.now()
        for (const row of orders) {
            const decided = results.get(row.oid)
            if (decided === undefined) {
                if (row.exp < now) results.set(row.oid, 'expired')
                else if (!inflight.has(row.oid)) void check(accountId, row.entry)
            }
        }
        const ready = orders.filter((row) => PRESENT(results.get(row.oid)))
        if (!ready.length) return out
        store.transact(accountId, 0, (state) => {
            const c = {
                id: accountId,
                state,
                tables,
                now: Math.floor(Date.now() / 1000),
                requestKey: '',
                __simGrant: true,
                push: (name, value) => out.push({ name, value }),
                pushBefore: (name, value) => out.push({ name, value }),
            }
            for (const row of ready) {
                const entry = state.mall?.simOrders?.[row.oid]
                const status = results.get(row.oid)
                results.delete(row.oid)
                if (!entry) continue
                if (status === 'paid') {
                    // Runs the original purchase path: grants rewards and emits
                    // the success notifications the client already understands.
                    Object.assign(c, { requestKey: `sim-${row.oid}` })
                    grant(c, entry.input, entry.isMall)
                    delete state.mall.simOrders[row.oid]
                } else close(c, entry, status)
            }
            return out
        })
        return out
    }

    return empty()
}
