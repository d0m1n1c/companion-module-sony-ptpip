'use strict'
const { InstanceBase, InstanceStatus } = require('@companion-module/base')
const { randomBytes } = require('node:crypto')
const { SonyPtp } = require('./protocol')
const { decodeSettings, settings, label, encodeValue } = require('./settings')
class SonyDirect extends InstanceBase {
  async init(config) {
    this.props = new Map()
    this.setVariableDefinitions({
      connected: { name: 'Direct PTP connection ready' },
      settings_bytes: { name: 'Last settings response size' },
      settings_hex: { name: 'Raw settings response (experimental diagnostic)' },
      failed_settings_hex: { name: 'Last settings payload that failed decoding (preserved across reconnects)' },
      settings_decode_error: { name: 'Last settings decoding error (preserved across reconnects)' },
      last_result: { name: 'Last command result (not confirmed camera state)' },
      last_read: { name: 'Last decoded camera settings update' },
      iso_poll_status: { name: 'ISO polling status / reason for skipping' },
      ...Object.fromEntries(Object.entries(settings).flatMap(([id, s]) => [[id, { name: s.name }], [id + '_raw', { name: s.name + ' (protocol value)' }]])),
    })
    this.definitions()
    await this.configUpdated(config)
  }
  definitions() {
    const actions = {
      read: { name: 'Read Camera Settings', options: [], callback: () => this.refresh(this.camera) },
      iso: { name: 'Set ISO (experimental)', options: [{ type: 'number', id: 'iso', label: 'ISO', default: 6400, min: 1, max: 1024000 }], callback: a => this.dispatch(() => this.perform(c => this.writeIso(c, Number(a.options.iso)), false)) },
      start: { name: 'Start Recording (experimental)', options: [], callback: () => this.dispatch(() => this.perform(c => this.writeConfirmed(c, 'recording', 1, () => c.record(true)), false)) },
      stop: { name: 'Stop Recording (experimental)', options: [], callback: () => this.dispatch(() => this.perform(c => this.writeConfirmed(c, 'recording', 0, () => c.record(false)), false)) },
      iso_increase: { name: 'Increase ISO one step', options: [], callback: () => this.dispatch(() => this.stepIso(1)) },
      iso_decrease: { name: 'Decrease ISO one step', options: [], callback: () => this.dispatch(() => this.stepIso(-1)) },
    }
    const style = { bgcolor: 0x008800, color: 0xffffff }
    const feedbacks = {
      connected: { type: 'boolean', name: 'Direct connection ready', defaultStyle: style, options: [], callback: () => !!this.camera?.ready },
      recording: { type: 'boolean', name: 'Camera is recording', defaultStyle: { bgcolor: 0xcc0000, color: 0xffffff }, options: [], callback: () => !!this.camera?.ready && Number(this.props.get(settings.recording.code)?.value || 0) !== 0 },
    }
    for (const [id, s] of Object.entries(settings)) {
      const p = this.props.get(s.code)
      const choices = [...new Set(p?.choices || [])].filter(v => typeof v === 'number' || /^-?\d+$/.test(String(v)))
      const option = choices.length ? { type: 'dropdown', id: 'value', label: s.name, default: String(choices[0]), choices: choices.map(v => ({ id: String(v), label: label(id, v) })) } : { type: 'textinput', id: 'value', label: 'Raw protocol value (read settings first)', default: '' }
      if (!s.readOnly) actions['set_' + id] = { name: 'Set ' + s.name + ' (camera choices)', options: [option], callback: a => this.dispatch(() => this.setSetting(id, String(a.options.value))) }
      feedbacks[id + '_equals'] = { type: 'boolean', name: s.name + ' equals', defaultStyle: style, options: [option], callback: a => !!this.camera?.ready && this.props.has(s.code) && String(this.props.get(s.code).value) === String(a.options.value) }
    }
    this.setActionDefinitions(actions); this.setFeedbackDefinitions(feedbacks)
  }
  getConfigFields() {
    return [
      { type: 'static-text', id: 'warning', label: 'Direct protocol', value: 'ISO and recording tested on FX3 v6.02. Other controls remain experimental. Disable Sony SDK and quit Sony samples. Control writes are never automatically retried.' },
      { type: 'textinput', id: 'host', label: 'Camera IP', default: '192.168.50.185' },
      { type: 'textinput', id: 'name', label: 'Controller Name', default: 'Companion Direct' },
      { type: 'checkbox', id: 'writes', label: 'Enable experimental ISO and recording writes', default: false },
      { type: 'checkbox', id: 'trace', label: 'Log protocol packets (includes device identity)', default: true },
      { type: 'number', id: 'timeout', label: 'Response deadline (milliseconds)', default: 15000, min: 1000, max: 60000 },
      { type: 'checkbox', id: 'autoReconnect', label: 'Automatically reconnect (never replay control commands)', default: true },
      { type: 'checkbox', id: 'readOnConnect', label: 'Read settings once on connection (populate choices)', default: true },
      { type: 'number', id: 'isoPoll', label: 'ISO-only refresh interval (milliseconds; experimental; 0 disables)', default: 2000, min: 0, max: 60000 },
      { type: 'checkbox', id: 'autoSettings', label: 'Automatically read settings (experimental; may delay controls)', default: false },
      { type: 'number', id: 'poll', label: 'Fallback settings refresh (milliseconds; 0 disables)', default: 10000, min: 0, max: 60000 },
    ]
  }
  async configUpdated(config) {
    this.clearReconnectTimer()
    const previousCamera = this.camera
    this.camera = null // Intentional shutdown must not schedule another connection.
    previousCamera?.close()
    this.clearReadTimers(); this.isoReading = null; this.isoReadDisabled = false; this.isoRevision = 0; this.reading = null; this.readDirty = false; this.lastReadCompleted = 0
    this.config = config; this.settingVersions = new Map()
    this.props = new Map(); this.isoTarget = null; this.isoPending = 0; this.definitions()
    this.setVariableValues({ connected: false, settings_bytes: 0, settings_hex: '', last_result: '', last_read: '', ...Object.fromEntries(Object.keys(settings).flatMap(id => [[id, 'Unknown'], [id + '_raw', 'Unknown']])) })
    if (!config.host) { this.updateStatus(InstanceStatus.BadConfig, 'Enter camera IP'); return }
    this.log('info', `Polling configuration: fullSettings=${!!config.autoSettings}; fullInterval=${Number(config.poll ?? 10000)}ms; ISOInterval=${Number(config.isoPoll ?? 2000)}ms; initialRead=${config.readOnConnect !== false}`)
    this.setVariableValues({ iso_poll_status: 'Waiting for connection / initial settings read' })
    this.updateStatus(InstanceStatus.Connecting, 'Direct PTP/IP handshake')
    let guid = config.controllerGuid
    if (!guid) { guid = randomBytes(16).toString('hex'); this.config = { ...config, controllerGuid: guid }; this.saveConfig(this.config) }
    const camera = new SonyPtp({ host: config.host, name: config.name || 'Companion Direct', guid, timeout: Number(config.timeout) || 15000, log: s => { if (this.config.trace) this.log('info', s) } })
    this.camera = camera
    camera.on('disconnected', e => {
      if (this.camera !== camera) return
      this.clearReadTimers()
      this.setVariableValues({ iso_poll_status: 'Disconnected' })
      this.setVariableValues({ connected: false }); this.checkAllFeedbacks(); this.updateStatus(InstanceStatus.ConnectionFailure, e.message)
      this.log('warn', `Direct PTP disconnected: ${e.message}. Outstanding control outcomes may be unknown; commands will not be replayed.`)
      this.scheduleReconnect(camera)
    })
    camera.on('cameraEvent', body => {
      if (this.camera !== camera || body.length < 2) return
      if (body.readUInt16LE() === 0xc203) this.scheduleRead(camera)
    })
    // Return configuration to Companion immediately; pairing may take many seconds.
    void this.connectCamera(camera)
  }
  async connectCamera(camera) {
    try {
      await camera.connect()
      if (this.camera !== camera) return
      this.reconnectAttempts = 0
      this.setVariableValues({ connected: true }); this.checkAllFeedbacks(); this.updateStatus(InstanceStatus.Ok, 'Direct PTP connected')
      const period = Number(this.config.poll ?? 10000)
      if (this.config.autoSettings) {
        if (period > 0) this.pollTimer = setInterval(() => this.scheduleRead(camera), Math.max(1000, period))
      }
      if (this.config.autoSettings || this.config.readOnConnect !== false) await this.refresh(camera)
      if (this.camera !== camera || !camera.ready) return
      const isoPeriod = Number(this.config.isoPoll ?? 2000)
      if (isoPeriod > 0) {
        this.setVariableValues({ iso_poll_status: `Enabled: ${Math.max(1000, isoPeriod)}ms` })
        this.log('info', `ISO-only polling started: ${Math.max(1000, isoPeriod)}ms`)
        this.isoTimer = setInterval(() => { void this.refreshIso(camera) }, Math.max(1000, isoPeriod))
      } else this.setVariableValues({ iso_poll_status: 'Disabled: interval is 0' })
    } catch (e) { camera.close(e) }
  }
  dispatch(fn) {
    // Companion's action indicator reflects submission, not PTP acknowledgement.
    // The transport still preserves transaction order and reports late failures.
    const report = e => { this.log('error', `Direct action submission failed: ${e.message}`); this.setVariableValues({ last_result: e.message }) }
    try { Promise.resolve(fn()).catch(report) } catch (e) { report(e) }
  }
  async perform(fn, read) {
    const camera = this.camera
    const revision = this.isoRevision
    const versions = new Map(this.settingVersions)
    try {
      if (!camera?.ready) throw Error('Direct PTP connection is not ready')
      if (!read && !this.config.writes) throw Error('Enable experimental writes in connection configuration first')
      const data = await fn(camera)
      if (this.camera !== camera) return
      this.setVariableValues({ last_result: 'PTP OK (request accepted)' })
      if (read) {
        this.setVariableValues({ settings_bytes: data.length, settings_hex: data.toString('hex') })
        let props
        try { props = decodeSettings(data) }
        catch (e) {
          this.setVariableValues({ failed_settings_hex: data.toString('hex'), settings_decode_error: e.message })
          throw e
        }
        if (revision !== this.isoRevision && props.has(settings.iso.code)) props.get(settings.iso.code).value = this.props.get(settings.iso.code)?.value
        // A read already in flight may predate a newer command or reply.
        // Reads started after the reply remain authoritative for reconciliation.
        for (const [id, s] of Object.entries(settings)) {
          if ((versions.get(id) || 0) !== (this.settingVersions?.get(id) || 0) && props.has(s.code)) props.get(s.code).value = this.props.get(s.code)?.value
        }
        this.props = props
        const values = { last_read: new Date().toISOString() }
        for (const [id, s] of Object.entries(settings)) { const v = props.get(s.code)?.value; values[id] = label(id, v); values[id + '_raw'] = v === undefined ? 'Unknown' : String(v) }
        this.setVariableValues(values); this.definitions(); this.checkAllFeedbacks()
        if (!this.isoPending && revision === this.isoRevision) this.isoTarget = props.get(settings.iso.code)?.value ?? null
        this.updateStatus(InstanceStatus.Ok, 'Camera settings updated')
      } else this.scheduleRead(camera)
    } catch (e) {
      if (this.camera !== camera) return
      this.log('error', `Direct action failed: ${e.message}`)
      this.setVariableValues({ last_result: e.message })
      // Busy is a rejected request, not a reason to flood the camera with retries.
      if (camera?.ready) this.updateStatus(InstanceStatus.UnknownWarning, e.message)
    }
  }
  async writeIso(camera, value) {
    ++this.isoRevision
    this.isoTarget = value; this.isoPending++
    try {
      const result = await this.writeConfirmed(camera, 'iso', value, () => camera.setIso(value))
      return result
    }
    finally { if (this.camera === camera) this.isoPending-- }
  }
  async writeConfirmed(camera, id, value, send) {
    this.settingVersions ||= new Map()
    const version = (this.settingVersions.get(id) || 0) + 1
    this.settingVersions.set(id, version)
    const result = await send()
    if (this.camera !== camera || this.settingVersions.get(id) !== version) return result
    this.settingVersions.set(id, version + 1)
    const code = settings[id].code
    const prop = this.props.get(code)
    if (prop) prop.value = value
    else this.props.set(code, { code, type: 6, value, writable: false, choices: [], allChoices: [] })
    this.setVariableValues({ [id]: label(id, value), [id + '_raw']: String(value) })
    this.checkAllFeedbacks()
    return result
  }
  refreshIso(camera) {
    if (this.camera !== camera || !camera?.ready || this.isoReadDisabled) return Promise.resolve()
    if (this.reading || this.isoReading) {
      this.setVariableValues({ iso_poll_status: this.reading ? 'Waiting for full settings read' : 'Waiting for previous ISO read' })
      return Promise.resolve()
    }
    this.setVariableValues({ iso_poll_status: 'Reading ISO (0x9204)' })
    const revision = this.isoRevision
    const task = (async () => {
      try {
        const data = await camera.readIso()
        if (this.camera !== camera) return
        if (revision !== this.isoRevision) { this.setVariableValues({ iso_poll_status: 'Ignored stale ISO read: newer ISO command sent' }); return }
        // SonyGetDevicePropValue returns the scalar property's value, not a
        // descriptor. Accept only the known ISO uint32 layout; never guess.
        if (data.length !== 4) throw Error(`Unexpected ISO value payload: ${data.length} bytes (expected 4)`)
        const value = data.readUInt32LE()
        const prop = this.props.get(settings.iso.code)
        if (prop) prop.value = value
        else this.props.set(settings.iso.code, { code: settings.iso.code, type: 6, value, writable: false, choices: [], allChoices: [] })
        this.setVariableValues({ iso: label('iso', value), iso_raw: String(value), iso_poll_status: `Updated: ${label('iso', value)}` })
        this.checkAllFeedbacks()
        if (!this.isoPending) this.isoTarget = value
      } catch (e) {
        if (this.camera !== camera) return
        this.log('warn', `ISO refresh failed: ${e.message}`)
        this.setVariableValues({ iso_poll_status: `Read failed: ${e.message}` })
        if ([0x2005, 0x200a].includes(e.code) || e.message.startsWith('Unexpected ISO value payload')) {
          this.isoReadDisabled = true; clearInterval(this.isoTimer)
          this.setVariableValues({ iso_poll_status: `Disabled: ${e.message}` })
          this.log('warn', 'ISO-only reads disabled for this connection; no full-settings polling fallback')
        }
      }
    })()
    this.isoReading = task
    task.finally(() => { if (this.isoReading === task) this.isoReading = null })
    return task
  }
  scheduleRead(camera) {
    if (!this.config.autoSettings) return
    if (this.camera !== camera || !camera?.ready || this.readTimer) return
    if (this.reading) { this.readDirty = true; return }
    // Event bursts coalesce and reads never overlap. Keep a ten-second minimum
    // completion-to-next-read cooldown; controls still bypass the read queue.
    const gap = Math.max(10000, Number(this.config.poll ?? 10000) || 0)
    const delay = Math.max(500, gap - (Date.now() - this.lastReadCompleted))
    this.readTimer = setTimeout(() => {
      this.readTimer = null
      if (this.camera !== camera || !camera.ready) return
      if (camera.controlsPending) { this.scheduleRead(camera); return }
      void this.refresh(camera)
    }, delay)
  }
  refresh(camera) {
    if (this.camera !== camera || !camera?.ready) return Promise.resolve()
    if (this.reading) return this.reading
    const task = this.perform(c => c.readSettings(), true)
    this.reading = task
    task.finally(() => {
      if (this.reading !== task) return
      this.reading = null; this.lastReadCompleted = Date.now()
      if (this.readDirty) { this.readDirty = false; this.scheduleRead(camera) }
    })
    return task
  }
  async setSetting(id, value) {
    const p = this.props.get(settings[id].code)
    if (!p?.writable || !/^[-]?\d+$/.test(value)) { this.log('warn', 'Setting unavailable or not writable; read settings first'); return }
    if (p.choices.length && !p.choices.some(v => String(v) === value)) { this.log('warn', 'Value is not in the camera current choices'); return }
    await this.perform(c => id === 'iso' ? this.writeIso(c, Number(value)) : this.writeConfirmed(c, id, Number(value), () => c.request(0x9205, [p.code], encodeValue(p, value))), false)
  }
  async stepIso(direction) {
    const p = this.props.get(settings.iso.code)
    const choices = [...new Set(p?.choices || [])].filter(v => typeof v === 'number' && v > 0 && v < 0x1000000).sort((a, b) => a - b)
    const index = choices.indexOf(Number(this.isoTarget ?? p?.value))
    if (index < 0) { this.log('warn', 'Read a manual ISO and its choices before stepping'); return }
    this.isoTarget = choices[Math.max(0, Math.min(choices.length - 1, index + direction))]
    const target = this.isoTarget
    await this.perform(c => this.writeIso(c, target), false)
  }
  clearReadTimers() {
    clearTimeout(this.readTimer); clearInterval(this.pollTimer); clearInterval(this.isoTimer)
    this.readTimer = null; this.pollTimer = null; this.isoTimer = null
  }
  clearReconnectTimer() {
    clearTimeout(this.reconnectTimer); this.reconnectTimer = null
  }
  scheduleReconnect(camera) {
    if (this.camera !== camera || this.destroyed || this.config.autoReconnect === false || !this.config.host || this.reconnectTimer) return
    const attempt = this.reconnectAttempts = (this.reconnectAttempts || 0) + 1
    const delay = Math.min(30000, 2000 * 2 ** Math.min(attempt - 1, 4))
    this.log('info', `Automatic reconnect attempt ${attempt} in ${delay}ms; no control commands will be replayed`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.destroyed || this.camera !== camera) return
      void this.configUpdated(this.config).catch(e => this.log('error', `Automatic reconnect failed: ${e.message}`))
    }, delay)
  }
  async destroy() {
    this.destroyed = true; this.clearReconnectTimer(); this.clearReadTimers()
    const camera = this.camera; this.camera = null; camera?.close()
  }
}
module.exports = SonyDirect
