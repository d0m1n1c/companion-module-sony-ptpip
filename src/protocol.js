'use strict'
// Sony sequences and property codes adapted from Frank Zhao's Alpha-Fairy (MIT).
const net = require('node:net')
const { EventEmitter } = require('node:events')
const MAX = 8 * 1024 * 1024
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
function packet(type, body = Buffer.alloc(0)) {
  return Buffer.concat([u32(body.length + 8), u32(type), body])
}
function operation(opcode, id, params = [], outgoing = false) {
  const b = Buffer.alloc(10); b.writeUInt32LE(outgoing ? 1 : 0); b.writeUInt16LE(opcode, 4); b.writeUInt32LE(id, 6)
  return packet(6, Buffer.concat([b, ...params.map(u32)]))
}
class Framer {
  constructor(onPacket) { this.buffer = Buffer.alloc(0); this.onPacket = onPacket }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 8) {
      const size = this.buffer.readUInt32LE(0)
      if (size < 8 || size > MAX) throw Error(`Invalid PTP/IP packet length ${size}`)
      if (this.buffer.length < size) break
      const b = this.buffer.subarray(0, size); this.buffer = this.buffer.subarray(size)
      this.onPacket(b.readUInt32LE(4), b.subarray(8))
    }
  }
}
class SonyPtp extends EventEmitter {
  constructor({ host, name = 'Companion Direct', guid, timeout = 15000, log = () => {} }) {
    super(); this.host = host; this.name = name; this.guid = Buffer.from(guid, 'hex'); this.timeout = timeout; this.log = log
    if (!/^[0-9a-f]{32}$/i.test(guid) || this.guid.length !== 16) throw Error('Controller GUID must be 32 hexadecimal characters')
    this.id = 1; this.sockets = []; this.waiter = null; this.transactions = new Map(); this.inFlightControls = 0; this.pending = []; this.running = false; this.activeControl = false; this.closed = false; this.ready = false
  }
  async socket(label) {
    const s = net.createConnection({ host: this.host, port: 15740 }); this.sockets.push(s); s.setNoDelay(true)
    const f = new Framer((type, body) => {
      this.log(`RX ${label} type=${type} bytes=${body.length} hex=${body.subarray(0, 256).toString('hex')}${body.length > 256 ? '…' : ''}`)
      if (type === 13) { this.send(s, 14); return }
      if (type === 8) { this.emit('cameraEvent', body); return }
      this.receive(s, type, body)
    })
    s.on('data', chunk => { try { f.push(chunk) } catch (e) { this.close(e) } })
    s.on('error', e => this.close(e)); s.on('close', () => { if (!this.closed) this.close(Error(`${label} socket closed`)) })
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { s.destroy(); reject(Error(`${label} TCP connect timed out`)) }, this.timeout)
      s.once('connect', () => { clearTimeout(t); resolve() }); s.once('error', e => { clearTimeout(t); reject(e) })
    })
    return s
  }
  send(s, type, body) { const b = packet(type, body); this.log(`TX type=${type} bytes=${b.length} hex=${b.toString('hex')}`); s.write(b) }
  receive(socket, type, body) {
    if ([7, 9, 10, 12].includes(type)) {
      const minimum = type === 7 ? 6 : type === 9 ? 12 : 4
      if (body.length < minimum) throw Error(`Truncated packet type ${type}`)
      const id = body.readUInt32LE(type === 7 ? 2 : 0)
      const waiter = this.transactions.get(id)
      if (!waiter || waiter.socket !== socket) throw Error(`Unexpected transaction ${id}`)
      waiter.receive(type, body)
    } else if (this.waiter?.socket === socket) this.waiter.receive(type, body)
  }
  exchange(socket, receive, write, progressTimeout = false, transactionId) {
    if (this.closed) return Promise.reject(Error('Connection closed'))
    return new Promise((resolve, reject) => {
      let t; let hardTimer; let settled = false
      const done = (error, value) => {
        if (settled) return
        settled = true; clearTimeout(t); clearTimeout(hardTimer)
        if (transactionId !== undefined) this.transactions.delete(transactionId)
        if (this.waiter?.done === done) this.waiter = null
        error ? reject(error) : resolve(value)
      }
      const expire = reason => this.close(Error(progressTimeout ? `PTP settings read ${reason}; not retried` : `PTP response deadline exceeded${transactionId === undefined ? '' : ` (transaction ${transactionId})`}; command outcome unknown; not retried`))
      const arm = () => { clearTimeout(t); t = setTimeout(() => expire('inactivity deadline exceeded'), this.timeout) }
      arm()
      // Only settings reads get a renewable window. Valid transaction data can
      // extend it, but events, pings, and repeated empty packets cannot.
      if (progressTimeout) hardTimer = setTimeout(() => expire('maximum duration exceeded'), this.timeout * 3)
      this.waiter = { socket, done, receive: (type, body) => { try { if (receive(type, body, done) === true && progressTimeout && !settled) arm() } catch (e) { this.close(e) } } }
      if (transactionId !== undefined) this.transactions.set(transactionId, this.waiter)
      try { write() } catch (e) { this.close(e) }
    })
  }
  async connect() {
    this.command = await this.socket('command')
    const ack = await this.exchange(this.command, (type, body, done) => {
      if (type === 5) return done(Error(`Pairing rejected: ${body.toString('hex')}`))
      if (type === 2) { if (body.length < 20) throw Error('Truncated command acknowledgement'); done(null, body) }
    }, () => this.send(this.command, 1, Buffer.concat([this.guid, Buffer.from(this.name + '\0', 'utf16le'), u32(0x10000)])))
    this.event = await this.socket('event')
    await this.exchange(this.event, (type, body, done) => {
      if (type === 4) done(null, true)
      if (type === 5) done(Error('Event connection rejected'))
    }, () => this.send(this.event, 3, ack.subarray(0, 4)))
    // Alpha-Fairy's Sony OpenSession sends two parameters, unlike generic PTP.
    await this.request(0x1002, [1, 1])
    for (const [op, params] of [[0x1001, []], [0x1004, []], [0x9201, [1, 0, 0]], [0x9201, [2, 0, 0]], [0x9202, [300, 0, 0]], [0x9201, [3, 0, 0]], [0x9202, [300, 0, 0]]]) {
      try { await this.request(op, params) }
      catch (e) {
        // Alpha-Fairy accepts StoreNotAvailable during initialization. Storage
        // enumeration is optional here; do not suppress errors on control writes.
        if (op !== 0x1004 || e.code !== 0x2013) throw e
        this.log('GetStorageIDs returned StoreNotAvailable (0x2013); continuing Sony control initialization')
      }
    }
    this.ready = true
  }
  request(op, params = [], data) {
    const run = () => {
      const id = this.id++; const chunks = []; let bytes = 0; let expected = null
      return this.exchange(this.command, (type, body, done) => {
        if ([7, 9, 10, 12].includes(type)) {
          const min = type === 7 ? 6 : type === 9 ? 12 : 4
          if (body.length < min) throw Error(`Truncated packet type ${type}`)
          const tx = body.readUInt32LE(type === 7 ? 2 : 0)
          if (tx !== id) throw Error(`Unexpected transaction ${tx}, wanted ${id}`)
        }
        if (type === 9) { if (expected !== null) throw Error('Duplicate start of data transfer'); expected = Number(body.readBigUInt64LE(4)); if (expected > MAX) throw Error('Data transfer exceeds limit'); return true }
        if (type === 10 || type === 12) { bytes += body.length - 4; if (bytes > MAX) throw Error('Data transfer exceeds limit'); chunks.push(body.subarray(4)) }
        if (type === 7) {
          const code = body.readUInt16LE(0)
          this.log(`PTP transaction=${id} opcode=0x${op.toString(16)} result=0x${code.toString(16)} dataBytes=${bytes}`)
          if (code !== 0x2001) { const e = Error(`PTP response 0x${code.toString(16)}`); e.code = code; return done(e) }
          if (expected !== null && expected !== bytes) throw Error('Incomplete PTP data transfer')
          done(null, Buffer.concat(chunks))
        }
        return (type === 10 || type === 12) && body.length > 4
      }, () => {
        this.command.write(operation(op, id, params, data !== undefined))
        this.log(`TX operation transaction=${id} opcode=0x${op.toString(16)} params=${JSON.stringify(params)} data=${data?.toString('hex') ?? ''}`)
        if (data !== undefined) {
          const size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(data.length))
          this.send(this.command, 9, Buffer.concat([u32(id), size]))
          this.send(this.command, 10, Buffer.concat([u32(id), data]))
          this.send(this.command, 12, u32(id))
        }
      }, op === 0x9209 && data === undefined, id)
    }
    // Each complete outgoing operation/data sequence is written synchronously.
    // Control requests do not wait for earlier replies, including settings reads.
    if (data !== undefined) {
      if (this.closed) return Promise.reject(Error('Connection closed'))
      if (this.inFlightControls >= 32) return Promise.reject(Error('Too many outstanding controls (32); request not sent'))
      this.inFlightControls++
      try { return Promise.resolve(run()).finally(() => { this.inFlightControls-- }) }
      catch (e) { this.inFlightControls--; return Promise.reject(e) }
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ run, resolve, reject, settingsRead: op === 0x9209, control: data !== undefined })
      queueMicrotask(() => this.drain())
    })
  }
  get controlsPending() { return this.inFlightControls > 0 || this.activeControl || this.pending.some(job => job.control) }
  drain() {
    if (this.running || !this.pending.length) return
    // Preserve control order, but move controls ahead of reads not yet started.
    const high = this.pending.findIndex(job => !job.settingsRead)
    const job = this.pending.splice(high < 0 ? 0 : high, 1)[0]
    if (this.closed) { job.reject(Error('Connection closed')); this.drain(); return }
    this.running = true; this.activeControl = job.control
    let result
    try { result = job.run() } catch (e) { result = Promise.reject(e) }
    Promise.resolve(result).then(job.resolve, job.reject).finally(() => {
      this.running = false; this.activeControl = false; this.drain()
    })
  }
  readSettings() { return this.request(0x9209) }
  readIso() { return this.request(0x9204, [0xd21e]) }
  setIso(value) { if (!Number.isInteger(value) || value <= 0 || value > 0xffffffff) throw Error('Invalid ISO'); return this.request(0x9205, [0xd21e], u32(value)) }
  record(start) { const data = Buffer.alloc(2); data.writeUInt16LE(start ? 2 : 1); return this.request(0x9207, [0xd2c8], data) }
  close(error = Error('Connection closed')) {
    if (this.closed) return
    this.closed = true; this.ready = false; this.waiter?.done(error)
    for (const waiter of [...this.transactions.values()]) waiter.done(error)
    for (const s of this.sockets) s.destroy()
    this.emit('disconnected', error)
  }
}
module.exports = { SonyPtp, Framer, packet, operation }
