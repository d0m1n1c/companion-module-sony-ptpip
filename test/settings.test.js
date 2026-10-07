const { test } = require('node:test')
const assert = require('node:assert/strict')
const { decodeSettings, encodeValue, label } = require('../src/settings')
function uint(n, size) { const b = Buffer.alloc(size); b.writeUIntLE(n, 0, size); return b }
function descriptor(code, type, current, choices) {
  const p = { type }; const def = encodeValue(p, 0)
  return Buffer.concat([uint(code, 2), uint(type, 2), Buffer.from([1, 1]), def, encodeValue(p, current), Buffer.from([2]), uint(choices.length, 2), ...choices.map(v => encodeValue(p, v)), uint(choices.length, 2), ...choices.map(v => encodeValue(p, v))])
}
function dataset(descriptors) { return Buffer.concat([uint(descriptors.length, 4), Buffer.alloc(4), ...descriptors]) }
test('Sony numeric descriptors expose signed values, current choices and writable flag', () => {
  const raw = dataset([descriptor(0xd21e, 6, 6400, [5000, 6400, 8000]), descriptor(0x5010, 3, -1000, [-1000, 0, 1000])])
  const p = decodeSettings(raw)
  assert.equal(p.get(0xd21e).value, 6400)
  assert.deepEqual(p.get(0xd21e).choices, [5000, 6400, 8000])
  assert.equal(p.get(0x5010).value, -1000)
  assert.equal(p.get(0xd21e).writable, true)
  assert.equal(label('exposure', p.get(0x5010).value), '-1 EV')
})
test('truncation and trailing bytes fail closed instead of publishing guessed settings', () => {
  const raw = dataset([descriptor(0xd21e, 6, 6400, [6400])])
  assert.throws(() => decodeSettings(raw.subarray(0, -1)), /Truncated/)
  assert.throws(() => decodeSettings(Buffer.concat([raw, Buffer.from([0])])), /trailing/)
})
test('integer payload encoder uses descriptor width and rejects out-of-range input', () => {
  assert.equal(encodeValue({ type: 4 }, 280).toString('hex'), '1801')
  assert.equal(encodeValue({ type: 3 }, -1000).toString('hex'), '18fc')
  assert.throws(() => encodeValue({ type: 4 }, -1))
  assert.throws(() => encodeValue({ type: 0xffff }, 12), /scalar/)
})
test('Sony writable strings are skipped without corrupting subsequent numeric descriptors', () => {
  const str = Buffer.concat([uint(0xd230, 2), uint(0xffff, 2), Buffer.from([1, 1]), uint(3, 2), Buffer.from('FX\0', 'utf16le'), Buffer.from([0])])
  const p = decodeSettings(dataset([str, descriptor(0xd21e, 6, 6400, [6400])]))
  assert.equal(p.get(0xd230).value, 'FX'); assert.equal(p.get(0xd21e).value, 6400)
})
test('FX3 read-only firmware string has a prefix byte then an 8-bit length', () => {
  const str = Buffer.from('40d0ffff0001000536002e0030003200000000', 'hex')
  const p = decodeSettings(dataset([str, descriptor(0xd21e, 6, 6400, [6400])]))
  assert.equal(p.get(0xd040).value, '6.02'); assert.equal(p.get(0xd21e).value, 6400)
})
test('FX3 writable filename string also has a prefix then length', () => {
  const str = Buffer.from('cad1ffff01010004440053004300000000', 'hex')
  const p = decodeSettings(dataset([str, descriptor(0xd21e, 6, 6400, [6400])]))
  assert.equal(p.get(0xd1ca).value, 'DSC'); assert.equal(p.get(0xd21e).value, 6400)
})
test('FX3 filename access changes to 0102 while recording without changing string encoding', () => {
  const str = Buffer.from('cad1ffff01020004440053004300000000', 'hex')
  const p = decodeSettings(dataset([str, descriptor(0xd21d, 2, 1, [0, 1]), descriptor(0xd21e, 6, 12800, [12800])]))
  assert.equal(p.get(0xd1ca).value, 'DSC')
  assert.equal(p.get(0xd21d).value, 1)
  assert.equal(p.get(0xd21e).value, 12800)
})
