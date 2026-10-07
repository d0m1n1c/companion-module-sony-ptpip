'use strict'
// Sony's two-enumeration property layout, adapted from Alpha-Fairy's decoder.
function decodeSettings(buffer) {
  let offset = 0
  const need = n => { if (n < 0 || offset + n > buffer.length) throw Error(`Truncated settings at byte ${offset}`) }
  const take = n => { need(n); const b = buffer.subarray(offset, offset + n); offset += n; return b }
  const byte = () => take(1)[0]
  const word = () => take(2).readUInt16LE()
  const dword = () => take(4).readUInt32LE()
  const count = dword(); take(4)
  if (count > 4096) throw Error('Invalid property count')
  const props = new Map()
  for (let i = 0; i < count; i++) {
    const code = word(), type = word(), access = take(2)
    if (!code || !type) throw Error(`Unsupported empty descriptor at ${offset - 6}`)
    const sizes = { 1: 1, 2: 1, 3: 2, 4: 2, 5: 4, 6: 4, 7: 8, 8: 8, 9: 16, 10: 16 }
    const size = sizes[type & 15]
    const value = () => {
      if (type === 0xffff) {
        // Alpha-Fairy: writable strings use a 16-bit length; read-only
        // strings have an extra prefix byte and an 8-bit length.
        let n
        if (access[0] === 1 && (access[1] === 1 || access[1] === 2)) {
          const prefix = byte(), length = byte()
          // FX3: zero prefix + 8-bit character count. Older reference:
          // little-endian 16-bit count (bounded to 255 characters here).
          if (prefix === 0) n = length
          else if (length === 0) n = prefix
          else throw Error(`Unknown writable string length 0x${code.toString(16)}`)
        }
        else if (access[0] === 0 && (access[1] === 1 || access[1] === 2)) { byte(); n = byte() }
        else throw Error(`Unknown Sony string layout 0x${code.toString(16)} at byte ${offset}; access=${access.toString('hex')}; next=${buffer.subarray(offset, offset + 16).toString('hex')}`)
        return take(n * 2).toString('utf16le').replace(/\0+$/, '')
      }
      if (!size) throw Error(`Unknown data type 0x${type.toString(16)}`)
      if (type & 0x4000) { const n = dword(); if (n > 65536) throw Error('Array too large'); return take(n * size).toString('hex') }
      const data = take(size), signed = (type & 1) === 1
      if (size <= 4) return signed ? data.readIntLE(0, size) : data.readUIntLE(0, size)
      if (size === 8) return (signed ? data.readBigInt64LE() : data.readBigUInt64LE()).toString()
      return data.toString('hex')
    }
    let current
    if (type <= 10) { value(); current = value() }
    else current = value()
    const form = byte(), choices = []
    if (form === 1) { value(); value(); value() }
    else if (form === 2) {
      for (let list = 0; list < 2; list++) {
        const n = word(); if (n > 16384) throw Error('Enumeration too large')
        const items = []; for (let k = 0; k < n; k++) items.push(value())
        choices.push(items)
      }
    } else if (form !== 0) throw Error(`Unknown form ${form} at byte ${offset - 1}`)
    props.set(code, { code, type, value: current, writable: access[0] === 1, choices: choices[0] || [], allChoices: choices[1] || [] })
  }
  if (offset !== buffer.length) throw Error(`Unexpected trailing settings bytes: ${buffer.length - offset}`)
  return props
}
const settings = {
  iso: { code: 0xd21e, name: 'ISO' },
  aperture: { code: 0x5007, name: 'Aperture' },
  shutter: { code: 0xd20d, name: 'Shutter Speed' },
  exposure: { code: 0x5010, name: 'Exposure Compensation' },
  white_balance: { code: 0x5005, name: 'White Balance' },
  color_temperature: { code: 0xd20f, name: 'White Balance Temperature' },
  focus_mode: { code: 0x500a, name: 'Focus Mode' },
  metering: { code: 0x500b, name: 'Metering Mode' },
  recording: { code: 0xd21d, name: 'Recording State', readOnly: true },
  battery: { code: 0xd218, name: 'Battery', readOnly: true },
}
function label(id, value) {
  if (value === undefined) return 'Unknown'
  if (id === 'focus_mode') return ({ 1: 'MF', 2: 'AF-S', 32772: 'AF-C', 32773: 'AF-A', 32774: 'DMF' })[value] || String(value)
  if (id === 'iso' && [0xffffff, 0xffffffff].includes(Number(value))) return 'Auto'
  if (id === 'shutter' && Number(value) === 0xffffffff) return 'Unavailable in current shutter mode'
  if (id === 'aperture') return `f/${Number(value) / 100}`
  if (id === 'exposure') return `${Number(value) / 1000} EV`
  if (id === 'color_temperature') return `${value} K`
  if (id === 'recording') return Number(value) ? 'Recording' : 'Stopped'
  if (id === 'shutter') { const n = Number(value) >>> 16, d = Number(value) & 0xffff; if (n && d) return `${n}/${d} s` }
  return String(value)
}
function encodeValue(prop, value) {
  const size = ({ 1: 1, 2: 1, 3: 2, 4: 2, 5: 4, 6: 4, 7: 8, 8: 8 })[prop.type]
  if (!size) throw Error('Only scalar integer settings can be written')
  const out = Buffer.alloc(size), signed = (prop.type & 1) === 1
  if (size === 8) signed ? out.writeBigInt64LE(BigInt(value)) : out.writeBigUInt64LE(BigInt(value))
  else signed ? out.writeIntLE(Number(value), 0, size) : out.writeUIntLE(Number(value), 0, size)
  return out
}
module.exports = { decodeSettings, settings, label, encodeValue }
