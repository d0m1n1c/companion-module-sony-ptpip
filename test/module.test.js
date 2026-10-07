const { test } = require('node:test')
const assert = require('node:assert/strict')
const { InstanceBase } = require('@companion-module/base')
const SonyDirect = require('../src/main')
test('recording and setting acknowledgements update feedback values without awaiting a poll', async () => {
  const camera = { ready: true }
  const instance = isoInstance(camera)
  let finish
  const pending = instance.writeConfirmed(camera, 'recording', 1, () => new Promise(resolve => { finish = resolve }))
  assert.equal(instance.values, undefined)
  finish(Buffer.alloc(0)); await pending
  assert.equal(instance.values.recording, 'Recording')
  await instance.writeConfirmed(camera, 'aperture', 280, async () => Buffer.alloc(0))
  assert.equal(instance.values.aperture, 'f/2.8')
  await assert.rejects(instance.writeConfirmed(camera, 'recording', 0, async () => { throw Error('busy') }), /busy/)
  assert.equal(instance.values.recording, 'Recording')
})
test('older recording replies cannot overwrite the newer stop reply', async () => {
  const camera = { ready: true }, instance = isoInstance(camera)
  let startReply, stopReply
  const start = instance.writeConfirmed(camera, 'recording', 1, () => new Promise(resolve => { startReply = resolve }))
  const stop = instance.writeConfirmed(camera, 'recording', 0, () => new Promise(resolve => { stopReply = resolve }))
  stopReply(); await stop; startReply(); await start
  assert.equal(instance.values.recording, 'Stopped')
})
test('in-flight settings reads cannot undo replies but subsequent polls reconcile true state', async () => {
  const camera = { ready: true }, instance = isoInstance(camera)
  instance.definitions = () => {}
  let finish
  const stale = instance.perform(() => new Promise(resolve => { finish = resolve }), true)
  await instance.writeConfirmed(camera, 'recording', 1, async () => Buffer.alloc(0))
  const stopped = Buffer.from('01000000000000001dd202000002000000', 'hex')
  finish(stopped); await stale
  assert.equal(instance.values.recording, 'Recording')
  await instance.perform(async () => stopped, true)
  assert.equal(instance.values.recording, 'Stopped')
})
test('failed decode preserves the full diagnostic payload and last good properties', async () => {
  const camera = { ready: true }
  const instance = isoInstance(camera)
  const original = instance.props
  const payload = Buffer.from('0100000000000000cad1ffff00000003440053004300000000', 'hex')
  await instance.perform(async () => payload, true)
  assert.equal(instance.values.failed_settings_hex, payload.toString('hex'))
  assert.match(instance.values.settings_decode_error, /Unknown Sony string layout 0xd1ca/)
  assert.equal(instance.props, original)
  await instance.perform(async () => Buffer.alloc(0), false)
  assert.equal(instance.values.failed_settings_hex, payload.toString('hex'))
})
test('automatic reconnect coalesces failures and backs off without replaying commands', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const instance = Object.create(SonyDirect.prototype)
  const camera = {}
  Object.assign(instance, { camera, config: { host: '192.168.50.185' } })
  instance.log = () => {}
  let reconnects = 0
  instance.configUpdated = async config => { assert.equal(config, instance.config); reconnects++ }
  instance.scheduleReconnect(camera); instance.scheduleReconnect(camera)
  t.mock.timers.tick(1999); assert.equal(reconnects, 0)
  t.mock.timers.tick(1); assert.equal(reconnects, 1)
  instance.scheduleReconnect(camera)
  t.mock.timers.tick(3999); assert.equal(reconnects, 1)
  t.mock.timers.tick(1); assert.equal(reconnects, 2)
  instance.scheduleReconnect(camera); instance.clearReconnectTimer()
  t.mock.timers.tick(30000); assert.equal(reconnects, 2)
})
test('reconnect is suppressed when disabled, destroyed, or from an old session', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const instance = Object.create(SonyDirect.prototype)
  const camera = {}
  Object.assign(instance, { camera, config: { host: 'camera', autoReconnect: false } })
  instance.log = () => {}; instance.configUpdated = () => assert.fail('unexpected reconnect')
  instance.scheduleReconnect(camera); assert.equal(instance.reconnectTimer, undefined)
  instance.config.autoReconnect = true
  instance.scheduleReconnect({}); assert.equal(instance.reconnectTimer, undefined)
  instance.scheduleReconnect(camera)
  instance.destroyed = true
  t.mock.timers.tick(2000)
  instance.scheduleReconnect(camera); assert.equal(instance.reconnectTimer, null)
})
test('entrypoint exports a Companion API 2 instance class and initializes definitions', async () => {
  assert.equal(typeof SonyDirect, 'function')
  assert.ok(SonyDirect.prototype instanceof InstanceBase)
  const instance = Object.create(SonyDirect.prototype)
  let variables, actions, feedbacks
  instance.setVariableDefinitions = defs => { variables = defs }
  instance.setActionDefinitions = defs => { actions = defs }
  instance.setFeedbackDefinitions = defs => { feedbacks = defs }
  instance.setVariableValues = () => {}
  instance.updateStatus = () => {}
  await instance.init({}) // No IP: exercise module initialization without camera traffic.
  assert.equal(Array.isArray(variables), false)
  for (const id of ['connected', 'settings_bytes', 'settings_hex', 'last_result', 'iso', 'iso_raw', 'recording', 'battery']) assert.ok(variables[id])
  for (const id of ['read', 'iso', 'start', 'stop', 'iso_increase', 'iso_decrease', 'set_aperture', 'set_white_balance']) assert.ok(actions[id])
  assert.equal(feedbacks.connected.callback(), false)
  assert.ok(instance.getConfigFields().length > 0)
  await instance.destroy()
})
test('event bursts coalesce with a ten-second cooldown even when configured to 2000ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const instance = Object.create(SonyDirect.prototype)
  const camera = { ready: true, controlsPending: false }
  Object.assign(instance, { camera, config: { autoSettings: true, poll: 2000 }, lastReadCompleted: 0 })
  let calls = 0; let finish
  instance.perform = () => { calls++; return calls === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve() }
  const first = instance.refresh(camera)
  for (let i = 0; i < 100; i++) instance.scheduleRead(camera)
  t.mock.timers.tick(20000); assert.equal(calls, 1)
  finish(); await first; await Promise.resolve()
  for (let i = 0; i < 100; i++) instance.scheduleRead(camera)
  t.mock.timers.tick(9999); assert.equal(calls, 1)
  t.mock.timers.tick(1); assert.equal(calls, 2)
  await Promise.resolve(); clearTimeout(instance.readTimer)
})
test('automatic reads defer until pending controls have finished', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const instance = Object.create(SonyDirect.prototype)
  const camera = { ready: true, controlsPending: true }
  Object.assign(instance, { camera, config: { autoSettings: true, poll: 10000 }, lastReadCompleted: 0 })
  let reads = 0; instance.refresh = () => { reads++; return Promise.resolve() }
  instance.scheduleRead(camera); t.mock.timers.tick(500)
  assert.equal(reads, 0)
  camera.controlsPending = false; t.mock.timers.tick(500)
  assert.equal(reads, 1)
  clearTimeout(instance.readTimer)
})
test('control-only default performs exactly one connection read and no scheduled reads', async () => {
  const instance = Object.create(SonyDirect.prototype)
  const camera = { ready: true, connect: async () => {}, close: () => assert.fail('unexpected close') }
  Object.assign(instance, { camera, config: { poll: 10000, isoPoll: 0 } })
  instance.setVariableValues = () => {}; instance.checkAllFeedbacks = () => {}; instance.updateStatus = () => {}
  let reads = 0; instance.refresh = async () => { reads++ }
  await instance.connectCamera(camera)
  for (let i = 0; i < 100; i++) instance.scheduleRead(camera)
  assert.equal(reads, 1); assert.equal(instance.readTimer, undefined); assert.equal(instance.pollTimer, undefined)
  instance.config.readOnConnect = false; await instance.connectCamera(camera)
  assert.equal(reads, 1)
})
function isoInstance(camera) {
  const instance = Object.create(SonyDirect.prototype)
  Object.assign(instance, { camera, config: { writes: true }, isoRevision: 0, isoPending: 0, isoTarget: 6400,
    props: new Map([[0xd21e, { code: 0xd21e, type: 6, value: 6400, writable: true, choices: [5000, 6400, 8000, 10000] }]]) })
  instance.setVariableValues = values => { instance.values = { ...instance.values, ...values } }
  instance.checkAllFeedbacks = () => {}; instance.log = () => {}; instance.updateStatus = () => {}
  return instance
}
test('ISO-only read updates confirmed variable and stepping base without changing choices', async () => {
  const camera = { ready: true, readIso: async () => Buffer.from('401f0000', 'hex') }
  const instance = isoInstance(camera)
  await instance.refreshIso(camera)
  assert.equal(instance.values.iso_raw, '8000'); assert.equal(instance.isoTarget, 8000)
  assert.deepEqual(instance.props.get(0xd21e).choices, [5000, 6400, 8000, 10000])
})
test('ISO polls do not overlap and a stale response cannot replace a newer write target', async () => {
  let finish; let reads = 0
  const camera = { ready: true, readIso: () => { reads++; return new Promise(resolve => { finish = resolve }) }, setIso: async () => Buffer.alloc(0) }
  const instance = isoInstance(camera)
  const poll = instance.refreshIso(camera)
  await instance.refreshIso(camera); assert.equal(reads, 1)
  await instance.writeIso(camera, 8000)
  finish(Buffer.from('00190000', 'hex')); await poll
  assert.equal(instance.isoTarget, 8000); assert.equal(instance.values.iso_raw, '8000')
})
test('cleared refresh timers cannot leave scheduling blocked on reconnect', () => {
  const instance = Object.create(SonyDirect.prototype)
  instance.readTimer = setTimeout(() => assert.fail('cancelled timer fired'), 1000)
  instance.pollTimer = setInterval(() => {}, 1000); instance.isoTimer = setInterval(() => {}, 1000)
  instance.clearReadTimers()
  assert.equal(instance.readTimer, null); assert.equal(instance.pollTimer, null); assert.equal(instance.isoTimer, null)
})
test('unsupported ISO reads disable themselves without full-settings fallback', async () => {
  let reads = 0
  const camera = { ready: true, readIso: async () => { reads++; const e = Error('unsupported'); e.code = 0x2005; throw e } }
  const instance = isoInstance(camera)
  await instance.refreshIso(camera); await instance.refreshIso(camera)
  assert.equal(instance.isoReadDisabled, true); assert.equal(reads, 1)
})
test('rapid ISO steps reserve separate immediate targets while acknowledgements are pending', async () => {
  const targets = []; const replies = []
  const camera = { ready: true, setIso: value => { targets.push(value); return new Promise(resolve => replies.push(resolve)) } }
  const instance = isoInstance(camera)
  const first = instance.stepIso(1); const second = instance.stepIso(1)
  assert.deepEqual(targets, [8000, 10000]); assert.equal(instance.isoPending, 2)
  replies[1](Buffer.alloc(0)); replies[0](Buffer.alloc(0)); await Promise.all([first, second])
  assert.equal(instance.isoPending, 0); assert.equal(instance.isoTarget, 10000)
  assert.equal(instance.values.iso_raw, '10000')
})
test('ISO variables update only after successful acknowledgement and preserve choices', async () => {
  let finish
  const camera = { ready: true, setIso: () => new Promise(resolve => { finish = resolve }) }
  const instance = isoInstance(camera)
  const write = instance.writeIso(camera, 8000)
  assert.equal(instance.values, undefined)
  finish(Buffer.alloc(0)); await write
  assert.equal(instance.values.iso_raw, '8000')
  assert.equal(instance.props.get(0xd21e).value, 8000)
  assert.deepEqual(instance.props.get(0xd21e).choices, [5000, 6400, 8000, 10000])
})
test('failed ISO writes and old-session acknowledgements do not update variables', async () => {
  const camera = { ready: true, setIso: async () => { throw Error('busy') } }
  const instance = isoInstance(camera)
  await assert.rejects(instance.writeIso(camera, 8000), /busy/)
  assert.equal(instance.values, undefined)
  let finish
  camera.setIso = () => new Promise(resolve => { finish = resolve })
  const write = instance.writeIso(camera, 10000)
  instance.camera = { ready: true }
  finish(Buffer.alloc(0)); await write
  assert.equal(instance.values, undefined)
})
test('control callbacks submit without awaiting acknowledgement and catch late failures', async () => {
  const instance = Object.create(SonyDirect.prototype)
  instance.props = new Map()
  let actions, reject; const errors = []
  instance.setActionDefinitions = defs => { actions = defs }; instance.setFeedbackDefinitions = () => {}
  instance.log = (level, message) => errors.push(message); instance.setVariableValues = () => {}
  instance.perform = () => new Promise((resolve, fail) => { reject = fail })
  instance.definitions()
  assert.equal(actions.start.callback(), undefined)
  reject(Error('late failure')); await Promise.resolve()
  assert.match(errors[0], /late failure/)
})
test('manual read remains available in control-only mode', async () => {
  const instance = Object.create(SonyDirect.prototype)
  const camera = { ready: true }
  Object.assign(instance, { camera, config: {} })
  let reads = 0; instance.perform = async (fn, read) => { assert.equal(read, true); reads++ }
  await instance.refresh(camera)
  assert.equal(reads, 1); assert.equal(instance.reading, null)
})
