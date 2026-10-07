const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Framer, packet, operation, SonyPtp } = require('../src/protocol')
test('framer reassembles fragmented packets and separates coalesced packets', () => {
  const results = []; const f = new Framer((t, b) => results.push([t, b.toString('hex')]))
  const bytes = Buffer.concat([packet(4), packet(8, Buffer.from('abcd', 'hex'))])
  f.push(bytes.subarray(0, 3)); f.push(bytes.subarray(3, 9)); f.push(bytes.subarray(9))
  assert.deepEqual(results, [[4, ''], [8, 'abcd']])
})
test('rejects malformed and oversized framing', () => {
  const f = new Framer(() => {}); const b = Buffer.alloc(8); b.writeUInt32LE(7)
  assert.throws(() => f.push(b), /Invalid/)
  b.writeUInt32LE(9 * 1024 * 1024); assert.throws(() => new Framer(() => {}).push(b), /Invalid/)
})
test('operation follows Alpha-Fairy little endian framing', () => {
  const b = operation(0x9205, 7, [0xd21e], true)
  assert.equal(b.toString('hex'), '1600000006000000010000000592070000001ed20000')
})
test('ISO and recording use referenced Sony property codes and widths', async () => {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16) }); const calls = []
  c.request = async (...args) => calls.push(args)
  await c.setIso(6400); await c.record(true); await c.record(false)
  assert.deepEqual(calls.map(([op, p, d]) => [op, p, d.toString('hex')]), [[0x9205, [0xd21e], '00190000'], [0x9207, [0xd2c8], '0200'], [0x9207, [0xd2c8], '0100']])
  assert.throws(() => c.setIso(-1), /Invalid/)
})
test('malformed GUID rejected before creating sockets', () => {
  assert.throws(() => new SonyPtp({ host: 'unused', guid: 'abc' }), /GUID/)
})
test('ISO-only read uses SonyGetDevicePropValue with the ISO property', async () => {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16) }); let args
  c.request = async (...a) => { args = a; return Buffer.from('00190000', 'hex') }
  assert.equal((await c.readIso()).readUInt32LE(), 6400)
  assert.deepEqual(args, [0x9204, [0xd21e]])
})
function mockCamera(replyCode = 0x2001) {
  const c = new SonyPtp({ host: 'unused', guid: '01'.repeat(16), timeout: 100 })
  const ops = []; const s = {
    destroy() {},
    write(b) {
      const type = b.readUInt32LE(4)
      queueMicrotask(() => {
        if (type === 1) { const body = Buffer.alloc(20); body.writeUInt32LE(42); c.receive(s, 2, body) }
        if (type === 3) c.receive(s, 4, Buffer.alloc(0))
        if (type === 6) {
          const op = b.readUInt16LE(12); const id = b.readUInt32LE(14); ops.push(op)
          if (op === 0x9209) {
            const start = Buffer.alloc(12); start.writeUInt32LE(id); start.writeBigUInt64LE(3n, 4)
            c.receive(s, 9, start)
            const data = Buffer.alloc(7); data.writeUInt32LE(id); Buffer.from('abc').copy(data, 4)
            c.receive(s, 12, data)
          }
          const body = Buffer.alloc(6); body.writeUInt16LE(typeof replyCode === 'function' ? replyCode(op) : replyCode); body.writeUInt32LE(id, 2); c.receive(s, 7, body)
        }
      })
    },
  }
  c.socket = async () => s
  c.sockets.push(s)
  return { c, ops }
}
test('full mocked Sony handshake, data transfer, and ordered operations', async () => {
  const { c, ops } = mockCamera()
  await c.connect(); assert.equal(c.ready, true)
  assert.deepEqual(ops, [0x1002, 0x1001, 0x1004, 0x9201, 0x9201, 0x9202, 0x9201, 0x9202])
  assert.equal((await c.readSettings()).toString(), 'abc')
  await Promise.all([c.setIso(6400), c.record(true), c.record(false)])
  assert.deepEqual(ops.slice(-3), [0x9205, 0x9207, 0x9207]); c.close()
})
test('busy is surfaced without retrying the operation', async () => {
  const { c, ops } = mockCamera(0x2019); c.command = await c.socket()
  await assert.rejects(c.setIso(6400), /0x2019/)
  assert.deepEqual(ops, [0x9205]); assert.equal(c.closed, false); c.close()
})
test('unavailable storage does not abort Sony initialization', async () => {
  const { c, ops } = mockCamera(op => op === 0x1004 ? 0x2013 : 0x2001)
  await c.connect(); assert.equal(c.ready, true)
  assert.equal(ops.filter(op => op === 0x9201).length, 3)
  assert.equal((await c.readSettings()).toString(), 'abc'); c.close()
})
test('StoreNotAvailable remains an error for ISO writes', async () => {
  const { c } = mockCamera(0x2013); c.command = await c.socket()
  await assert.rejects(c.setIso(6400), /0x2013/); c.close()
})
test('deadline closes connection and rejects all outstanding controls without replay', async () => {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16), timeout: 10 })
  let writes = 0; c.command = { write() { writes++ }, destroy() {} }; c.sockets = [c.command]
  const read = c.readSettings(); await Promise.resolve()
  const results = await Promise.allSettled([read, c.setIso(6400)])
  assert.equal(c.closed, true); assert.equal(writes, 5)
  assert.equal(results[0].status, 'rejected'); assert.equal(results[1].status, 'rejected')
})
test('controls send immediately alongside a read and replies can arrive out of order', async () => {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16) })
  const ops = []
  c.command = { write(b) { if (b.readUInt32LE(4) === 6) ops.push(b.readUInt16LE(12)) }, destroy() {} }
  c.sockets = [c.command]
  const reply = (id, code = 0x2001) => { const body = Buffer.alloc(6); body.writeUInt16LE(code); body.writeUInt32LE(id, 2); c.receive(c.command, 7, body) }
  const first = c.readSettings(); await Promise.resolve()
  const second = c.readSettings(); const start = c.record(true); const stop = c.record(false)
  assert.equal(c.controlsPending, true); assert.deepEqual(ops, [0x9209, 0x9207, 0x9207])
  reply(3); await stop; assert.equal(c.controlsPending, true)
  reply(2); await start; assert.equal(c.controlsPending, false)
  reply(1); await first; await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ops, [0x9209, 0x9207, 0x9207, 0x9209])
  reply(4); await second; assert.equal(c.transactions.size, 0); c.close()
})
function stalledCamera() {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16), timeout: 100 })
  c.command = { write() {}, destroy() {} }; c.sockets = [c.command]
  const start = Buffer.alloc(12); start.writeUInt32LE(1); start.writeBigUInt64LE(3n, 4)
  const data = Buffer.from('01000000616263', 'hex')
  const response = Buffer.from('012001000000', 'hex')
  return { c, start, data, response }
}
test('busy rejects only its matching control while another control completes', async () => {
  const c = new SonyPtp({ host: 'unused', guid: '00'.repeat(16) })
  c.command = { write() {}, destroy() {} }; c.sockets = [c.command]
  const first = c.setIso(6400); const second = c.setIso(5000)
  const rejected = assert.rejects(second, /0x2019/)
  c.receive(c.command, 7, Buffer.from('192002000000', 'hex'))
  await rejected; assert.equal(c.closed, false); assert.equal(c.transactions.size, 1)
  c.receive(c.command, 7, Buffer.from('012001000000', 'hex'))
  await first; assert.equal(c.transactions.size, 0); c.close()
})
test('settings transfer progress extends the original deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, start, data, response } = stalledCamera()
  const read = c.readSettings(); await Promise.resolve()
  t.mock.timers.tick(90); c.waiter.receive(9, start)
  t.mock.timers.tick(90); c.waiter.receive(12, data)
  t.mock.timers.tick(90); c.waiter.receive(7, response)
  assert.equal((await read).toString(), 'abc'); assert.equal(c.closed, false); c.close()
})
test('settings transfer still times out after a full inactive window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, start } = stalledCamera()
  const rejected = assert.rejects(c.readSettings(), /inactivity deadline/); await Promise.resolve()
  t.mock.timers.tick(90); c.waiter.receive(9, start)
  t.mock.timers.tick(99); assert.equal(c.closed, false)
  t.mock.timers.tick(1); await rejected; assert.equal(c.closed, true)
})
test('settings progress cannot extend beyond the hard maximum', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, start } = stalledCamera()
  const rejected = assert.rejects(c.readSettings(), /maximum duration/); await Promise.resolve()
  t.mock.timers.tick(80); c.waiter.receive(9, start)
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(80); c.waiter.receive(10, Buffer.from('0100000061', 'hex')) }
  t.mock.timers.tick(60); await rejected; assert.equal(c.closed, true)
})
test('control writes retain their fixed deadline even with incoming data', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, start } = stalledCamera()
  const rejected = assert.rejects(c.setIso(6400), /command outcome unknown/); await Promise.resolve()
  t.mock.timers.tick(90); c.waiter.receive(9, start)
  t.mock.timers.tick(10); await rejected; assert.equal(c.closed, true)
})
