import './style.css'
import quadVert from './quad.vert?raw'
import feedbackFrag from './feedback.frag?raw'
import blitFrag from './blit.frag?raw'
import seedFrag from './seed.frag?raw'

// Manifest fetches are CORS requests, which file:// cannot make. Attach it only
// for the hosted app; the service worker register script no-ops without a secure context.
if (
  (location.protocol === 'http:' || location.protocol === 'https:') &&
  !document.querySelector('link[rel="manifest"]')
) {
  const manifest = document.createElement('link')
  manifest.rel = 'manifest'
  manifest.href = `${import.meta.env.BASE_URL}manifest.webmanifest`
  document.head.appendChild(manifest)
}

/** Chrome desktop PWAs ignore manifest `fullscreen` and use a titled window. */
function isInstalledPwa(): boolean {
  const modes = [
    'fullscreen',
    'standalone',
    'minimal-ui',
    'window-controls-overlay',
  ] as const
  if (modes.some((m) => matchMedia(`(display-mode: ${m})`).matches)) return true
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

async function requestAppFullscreen(): Promise<boolean> {
  if (!document.fullscreenEnabled || document.fullscreenElement) {
    return document.fullscreenElement != null
  }
  try {
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' })
    return true
  } catch {
    return false
  }
}

function setupInstalledPwaFullscreen() {
  if (!isInstalledPwa()) return

  void requestAppFullscreen()

  const gestureOpts = { capture: true, passive: true } as const
  const onGesture = () => {
    void requestAppFullscreen().then((ok) => {
      if (ok) teardown()
    })
  }
  const teardown = () => {
    window.removeEventListener('pointerdown', onGesture, gestureOpts)
    window.removeEventListener('keydown', onGesture, gestureOpts)
  }
  window.addEventListener('pointerdown', onGesture, gestureOpts)
  window.addEventListener('keydown', onGesture, gestureOpts)
}

const ZOOM_MIN = 0.5
const ZOOM_MAX = 2
const TILT_MIN = -180
const TILT_MAX = 180
const TILT_SNAP_DEG = 3
const PAN_MIN = -0.5
const PAN_MAX = 0.5
const PAN_STEP = 0.005
const DRAG_THRESHOLD_PX = 10
const TILT_DRAG_SENS = 0.22
const COLOR_DRAG_STEP_PX = 42
const LONG_PRESS_MS = 520

/** Scales live-VJ zoom/pan/tilt on top of manual zoom / pan / tilt. */
const VJ_AUDIO_LAYER_GAIN = 0.3
const GYRO_TILT_SENS = 0.68
const GYRO_MAX_OFFSET_DEG = 30
const GYRO_SMOOTH_POW = 0.14
/** Bar downbeat nudges manual pan toward audio steer (never teleports). */
const VJ_BAR_LOOKAT_NUDGE = 0.055

function isMobileMotionDevice() {
  return (
    matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0
  )
}

/** Auto-recover when the feedback loop decays to black (same as double-click). */
const BLACK_LOOP_SAMPLE = 14
const BLACK_LOOP_CHECK_INTERVAL = 10
const BLACK_LOOP_BUF_LUM_MAX = 0.11
const BLACK_LOOP_SCREEN_LUM_MAX = 0.06
const BLACK_LOOP_STREAK_NEEDED = 2
const BLACK_LOOP_COOLDOWN_FRAMES = 90
const BLACK_LOOP_MIN_RUN_FRAME = 90

const params = {
  zoom: 0.991892, // ~60.4 mm focal
  tiltDeg: -26.07,
  lookAt: [0, 0] as [number, number],
  decay: 0.9,
  contrast: 1.32,
  hueRate: 0.0018,
  rgbSplit: 0.004,
  phosphorSplit: 0.00095,
  noise: 0.028,
  gain: 0.33,
}

function clampTilt(deg: number) {
  const clamped = Math.min(TILT_MAX, Math.max(TILT_MIN, deg))
  return Math.abs(clamped) <= TILT_SNAP_DEG ? 0 : clamped
}

function snapTiltIfLevel() {
  const prev = params.tiltDeg
  params.tiltDeg = clampTilt(params.tiltDeg)
  if (params.tiltDeg === 0 && Math.abs(prev) > TILT_SNAP_DEG) clearFeedbackBuffers()
}

/** Emergent star arms from rotation per pass: ~180/|tilt| (30°→6) or ~360/|tilt| (90°→4). */
function starBeamsEstimate(tiltDeg: number) {
  const a = Math.abs(tiltDeg)
  if (a < TILT_SNAP_DEG) return 0
  const n180 = 180 / a
  const n360 = 360 / a
  const nearInt = (n: number) => Math.abs(n - Math.round(n)) < 0.08
  if (nearInt(n360)) return Math.round(n360)
  if (nearInt(n180)) return Math.round(n180)
  return Math.round(n180)
}

function clampPan(lookAt: [number, number]) {
  lookAt[0] = Math.min(PAN_MAX, Math.max(PAN_MIN, lookAt[0]))
  lookAt[1] = Math.min(PAN_MAX, Math.max(PAN_MIN, lookAt[1]))
}

function zoomToFocalMm(zoom: number) {
  const t = (zoom - ZOOM_MIN) / (ZOOM_MAX - ZOOM_MIN)
  return 24 + t * (135 - 24)
}

function screenToSimNorm(clientX: number, clientY: number) {
  const rect = canvas.getBoundingClientRect()
  let u = (clientX - rect.left) / rect.width
  let v = (clientY - rect.top) / rect.height
  const aspect = width / height
  if (aspect > 1) {
    v = (v - 0.5) / aspect + 0.5
  } else if (aspect < 1) {
    u = (u - 0.5) * aspect + 0.5
  }
  return { nx: u - 0.5, ny: v - 0.5 }
}

function panFromPointer(clientX: number, clientY: number) {
  const { nx, ny } = screenToSimNorm(clientX, clientY)
  // Warp pivots at 0.5 + lookAt; nx/nv are click offset from sim square center.
  params.lookAt[0] = nx
  params.lookAt[1] = -ny
  clampPan(params.lookAt)
}

function nudgePan(dx: number, dy: number) {
  params.lookAt[0] += dx
  params.lookAt[1] += dy
  clampPan(params.lookAt)
}

function seedFeedbackBuffers() {
  if (!fbos) return
  gl.useProgram(seedProgram)
  gl.bindVertexArray(vao)
  for (const target of fbos) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.uniform2f(uSeed.texSize, target.w, target.h)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, width, height)
}

function clearFeedbackBuffers() {
  if (!fbos) return
  for (const target of fbos) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
    gl.viewport(0, 0, target.w, target.h)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, width, height)
  seedFeedbackBuffers()
  readIdx = 0
  frame = 0
}

function levelCamera() {
  params.tiltDeg = 0
  params.lookAt = [0, 0]
  resetGyroBaseline()
  clearFeedbackBuffers()
}

const blackLoopPixels = new Uint8Array(BLACK_LOOP_SAMPLE * BLACK_LOOP_SAMPLE * 4)

function meanRgbFromBlackLoopPixels(count: number): number {
  let sum = 0
  for (let i = 0; i < count; i++) {
    const o = i * 4
    const r = blackLoopPixels[o] / 255
    const g = blackLoopPixels[o + 1] / 255
    const b = blackLoopPixels[o + 2] / 255
    sum += 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  return sum / count
}

let blackLoopCheckTimer = 0
let blackLoopStreak = 0
let blackLoopCooldown = 0
let runFrame = 0

function compileShader(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('createShader failed')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(log ?? 'Shader compile failed')
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc)
  const program = gl.createProgram()
  if (!program) throw new Error('createProgram failed')
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(log ?? 'Program link failed')
  }
  return program
}

type Fbo = { fbo: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number }

function createFbo(gl: WebGL2RenderingContext, w: number, h: number): Fbo {
  const tex = gl.createTexture()
  const fbo = gl.createFramebuffer()
  if (!tex || !fbo) throw new Error('FBO allocation failed')

  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)

  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error('Framebuffer incomplete')
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)

  return { fbo, tex, w, h }
}

function resizeFbo(gl: WebGL2RenderingContext, target: Fbo, w: number, h: number) {
  target.w = w
  target.h = h
  gl.bindTexture(gl.TEXTURE_2D, target.tex)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  gl.bindTexture(gl.TEXTURE_2D, null)
}

const canvas = document.createElement('canvas')
canvas.id = 'feedback'
document.body.appendChild(canvas)

const hud = document.createElement('div')
hud.id = 'monitor'

const COLOR_MODE_LABELS = [
  'color',
  'red',
  'green',
  'blue',
  'inv color',
  'inv red',
  'inv green',
  'inv blue',
] as const

let colorMode = 4 // inv color

const monitorStats = document.createElement('pre')
monitorStats.id = 'monitor-stats'
hud.appendChild(monitorStats)

const viewModeBtn = document.createElement('button')
viewModeBtn.id = 'view-mode'
viewModeBtn.type = 'button'
viewModeBtn.title = 'Tap to cycle color mode'
hud.appendChild(viewModeBtn)

const monitorKeys = document.createElement('p')
monitorKeys.id = 'monitor-keys'
monitorKeys.textContent = isMobileMotionDevice()
  ? 'C color · I panel · drag ↔ tilt ↕ color · tilt phone ↔ extra tilt · live VJ: shift bands'
  : 'C color · I or ℹ panel · drag ↔ tilt ↕ color · live VJ: shift←→ low shift↑↓ mid shift[] hi'
hud.appendChild(monitorKeys)

const SOUND_STORAGE_KEY = 'crt-sound-on'
const STREAM_URL_STORAGE_KEY = 'crt-stream-url'
const VJ_STORAGE_KEY = 'crt-vj-live-on'
const DEFAULT_STREAM_URL = 'https://giss.tv:667/dfm_1.mp3'

/** FFT size: power of two; smaller ≈ lower latency, coarser bins. */
const VJ_FFT_SIZE = 1024
/** Higher = calmer FFT (feedback loop reads as the main motion). */
const VJ_ANALYSER_SMOOTHING = 0.78
/** Bass zoom — subtle layer on user zoom. */
const VJ_BASS_REACTIVITY = 1
const VJ_BASS_ZOOM_SPAN = 0.2
const VJ_BASS_FLOOR = 0.08
/** Max VJ pan from center — same span as click-to-pan (±PAN_MAX). */
const VJ_PAN_OFFSET_MAX = PAN_MAX
const VJ_PAN_BAND_FLOOR = 0.05
const VJ_LOW_MID_STEER_GAIN = 2.05
const VJ_HIGH_MID_STEER_GAIN = 2.55
/** High band steers pan angle strongest. */
const VJ_HIGH_STEER_GAIN = 5.2
/** Exaggerate level contrast between bands → clearer pan shifts. */
const VJ_PAN_BAND_CONTRAST = 1.92
/** Softmax on band weights → bolder angle swings. */
const VJ_ANGLE_SHARPNESS = 7.4
/** Keep visible pan arc while angle chases bands (even when drive is low). */
const VJ_STEER_MIN_RADIUS_RATIO = 0.42
/** Extra heading responsiveness on top of target angle. */
const VJ_STEER_ANGLE_GAIN = 2.1
const VJ_STEER_RAW_MIX = 0.62
/** Desktop only — beat-tilt layer on manual tilt (mobile uses gyro). */
const VJ_TILT_BEAT_SPAN_DEG = 5.5
const VJ_BEATS_PER_BAR = 4
const VJ_BPM_DEFAULT = 128
const VJ_BPM_MIN = 68
const VJ_BPM_MAX = 188
const VJ_CHANNEL_ANGLE_DEFAULT: [number, number, number] = [
  0,
  (2 * Math.PI) / 3,
  (4 * Math.PI) / 3,
]
const VJ_ANGLE_NUDGE_RAD = (6 * Math.PI) / 180
const VJ_ANGLES_STORAGE_KEY = 'crt-vj-channel-angles'

function createBgAudioElement() {
  const el = document.createElement('audio')
  el.preload = 'none'
  el.volume = 1
  el.setAttribute('playsinline', '')
  el.setAttribute('webkit-playsinline', '')
  document.body.appendChild(el)
  return el
}

let bgAudioAbort: AbortController | null = null
let bgAudio = createBgAudioElement()

const soundRow = document.createElement('div')
soundRow.id = 'monitor-sound'

const soundToggleLabel = document.createElement('label')
soundToggleLabel.className = 'monitor-sound-toggle'
soundToggleLabel.title = 'Background radio stream'

const soundLabel = document.createElement('span')
soundLabel.textContent = 'sound'

const soundToggle = document.createElement('input')
soundToggle.type = 'checkbox'
soundToggle.id = 'monitor-sound-toggle'
soundToggle.role = 'switch'

const customStreamRow = document.createElement('div')
customStreamRow.className = 'monitor-sound-custom-row'

const customStreamLabel = document.createElement('label')
customStreamLabel.className = 'monitor-sound-custom'
customStreamLabel.title = 'Direct MP3/AAC stream or .pls / .m3u playlist URL'

const customStreamLabelText = document.createElement('span')
customStreamLabelText.textContent = 'paste stream'

const customStreamInput = document.createElement('input')
customStreamInput.type = 'text'
customStreamInput.id = 'monitor-sound-custom-url'
customStreamInput.className = 'monitor-sound-custom-url'
customStreamInput.placeholder = 'https://…/stream.mp3 or .pls / .m3u'
customStreamInput.spellcheck = false
customStreamInput.autocomplete = 'off'

const customStreamApply = document.createElement('button')
customStreamApply.type = 'button'
customStreamApply.className = 'monitor-sound-custom-apply'
customStreamApply.textContent = 'load'

customStreamLabel.append(customStreamLabelText, customStreamInput)
customStreamRow.append(customStreamLabel, customStreamApply)

const soundHint = document.createElement('span')
soundHint.className = 'monitor-sound-hint'
soundHint.hidden = true
soundHint.textContent = 'click anywhere to start radio'

const vjToggleLabel = document.createElement('label')
vjToggleLabel.className = 'monitor-sound-toggle'
vjToggleLabel.title = 'Audio-reactive pan and zoom (radio stream)'

const vjLabel = document.createElement('span')
vjLabel.textContent = 'live VJ'

const vjToggle = document.createElement('input')
vjToggle.type = 'checkbox'
vjToggle.id = 'monitor-vj-toggle'
vjToggle.role = 'switch'
vjToggle.disabled = true

vjToggleLabel.append(vjLabel, vjToggle)

soundToggleLabel.append(soundLabel, soundToggle)
soundRow.append(soundToggleLabel, vjToggleLabel, customStreamRow, soundHint)
hud.appendChild(soundRow)

const vjAngleRow = document.createElement('div')
vjAngleRow.id = 'monitor-vj-angles'
const vjAngleLabels: HTMLSpanElement[] = []
const vjAngleButtons: HTMLButtonElement[] = []

function updateVjAngleUi() {
  const names = ['low', 'mid', 'hi'] as const
  vjAngleLabels.forEach((el, i) => {
    el.textContent = `${names[i]} ${vjChannelAngleDeg(i as 0 | 1 | 2)}`
  })
}

function buildVjAngleRow() {
  vjAngleRow.replaceChildren()
  vjAngleLabels.length = 0
  vjAngleButtons.length = 0

  const channels: { short: string; index: 0 | 1 | 2; title: string }[] = [
    { short: 'low', index: 0, title: 'Low-mid band direction (from center)' },
    { short: 'mid', index: 1, title: 'High-mid band direction (from center)' },
    { short: 'hi', index: 2, title: 'High band direction (from center)' },
  ]

  for (const ch of channels) {
    const channel = document.createElement('div')
    channel.className = 'vj-angle-channel'

    const left = document.createElement('button')
    left.type = 'button'
    left.className = 'vj-angle-nudge'
    left.textContent = '←'
    left.title = `${ch.title} — rotate left`
    left.addEventListener('pointerdown', (e) => e.stopPropagation())
    left.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!vjLive) return
      nudgeVjChannelAngle(ch.index, -1)
    })

    const label = document.createElement('span')
    label.className = 'vj-angle-label'
    vjAngleLabels.push(label)

    const right = document.createElement('button')
    right.type = 'button'
    right.className = 'vj-angle-nudge'
    right.textContent = '→'
    right.title = `${ch.title} — rotate right`
    right.addEventListener('pointerdown', (e) => e.stopPropagation())
    right.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!vjLive) return
      nudgeVjChannelAngle(ch.index, 1)
    })

    vjAngleButtons.push(left, right)
    channel.append(left, label, right)
    vjAngleRow.append(channel)
  }

  updateVjAngleUi()
}

hud.appendChild(vjAngleRow)

let vjLive = false
let audioCtx: AudioContext | null = null
let audioAnalyser: AnalyserNode | null = null
let audioFreqBuf: Uint8Array<ArrayBuffer> | null = null
let audioTapSource: AudioNode | null = null
/** True when tap uses captureStream — element keeps native speaker output. */
let audioTapUsesCaptureStream = false

const vjBandEnv = { bass: 0, lowMid: 0, highMid: 0, high: 0 }
/** Bass multiplier on top of user zoom (1 = no VJ offset). */
let vjZoomMul = 1
/** Pan vector from screen center (0,0); angle from mid/high channel mix. */
const vjPanOffset: [number, number] = [0, 0]
let vjPanAngle = 0
let vjPanPolarR = 0
let vjPanPolarTheta = 0
/** Smoothed tilt from beat peaks (added to manual tilt). */
let vjTiltOffsetDeg = 0
let vjBeatTiltPulse = 0
let streamAudioWired = false
let vjAudioResumeAttemptMs = 0

let gyroBaselineGamma: number | null = null
let gyroTargetTiltOffsetDeg = 0
let deviceTiltOffsetDeg = 0
let gyroPermissionGranted = false
let gyroListenerAttached = false

let vjBpm = VJ_BPM_DEFAULT
let vjBeatInBar = 0
let vjPrevBassRaw = 0
let vjLastBeatOnsetMs = 0
let vjBeatRefractoryUntilMs = 0
const vjBeatIntervalMs: number[] = []

function medianBeatIntervalMs(samples: number[]) {
  if (samples.length === 0) return 60000 / VJ_BPM_DEFAULT
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

function clampVjBpm(bpm: number) {
  return Math.min(VJ_BPM_MAX, Math.max(VJ_BPM_MIN, bpm))
}

function resetVjBeatTracker() {
  vjBpm = VJ_BPM_DEFAULT
  vjBeatInBar = 0
  vjPrevBassRaw = 0
  vjLastBeatOnsetMs = 0
  vjBeatRefractoryUntilMs = 0
  vjBeatIntervalMs.length = 0
}

function wrapDeg180(deg: number) {
  let d = deg
  while (d > 180) d -= 360
  while (d < -180) d += 360
  return d
}

function resetGyroBaseline() {
  gyroBaselineGamma = null
  gyroTargetTiltOffsetDeg = 0
  deviceTiltOffsetDeg = 0
}

function onDeviceOrientation(e: DeviceOrientationEvent) {
  if (e.gamma == null) return
  if (gyroBaselineGamma == null) {
    gyroBaselineGamma = e.gamma
    return
  }
  const delta = wrapDeg180(e.gamma - gyroBaselineGamma)
  gyroTargetTiltOffsetDeg = Math.min(
    GYRO_MAX_OFFSET_DEG,
    Math.max(-GYRO_MAX_OFFSET_DEG, delta * GYRO_TILT_SENS),
  )
}

function attachGyroListener() {
  if (gyroListenerAttached) return
  window.addEventListener('deviceorientation', onDeviceOrientation, {
    passive: true,
  })
  gyroListenerAttached = true
}

async function ensureGyroFromUserGesture() {
  if (!isMobileMotionDevice()) return
  const DOE = DeviceOrientationEvent as typeof DeviceOrientationEvent & {
    requestPermission?: () => Promise<PermissionState>
  }
  if (typeof DOE.requestPermission === 'function') {
    try {
      gyroPermissionGranted = (await DOE.requestPermission()) === 'granted'
    } catch {
      gyroPermissionGranted = false
    }
  } else {
    gyroPermissionGranted = true
  }
  if (!gyroPermissionGranted) return
  attachGyroListener()
  resetGyroBaseline()
}

function updateGyroTiltOffset(dtSec: number) {
  if (!isMobileMotionDevice() || !gyroPermissionGranted) {
    const decay = 1 - Math.pow(GYRO_SMOOTH_POW, dtSec * 60)
    deviceTiltOffsetDeg += (0 - deviceTiltOffsetDeg) * decay
    return
  }
  const smooth = 1 - Math.pow(GYRO_SMOOTH_POW, dtSec * 60)
  deviceTiltOffsetDeg +=
    (gyroTargetTiltOffsetDeg - deviceTiltOffsetDeg) * smooth
}

/** Nudge manual pan toward a steer target (keeps user framing). */
function vjNudgeLookAtToward(tx: number, ty: number, mix = VJ_BAR_LOOKAT_NUDGE) {
  params.lookAt[0] += (tx - params.lookAt[0]) * mix
  params.lookAt[1] += (ty - params.lookAt[1]) * mix
  clampPan(params.lookAt)
}

function vjPanClickRandomScreen() {
  const tx = (Math.random() * 2 - 1) * PAN_MAX
  const ty = (Math.random() * 2 - 1) * PAN_MAX
  vjNudgeLookAtToward(tx, ty)
}

function vjPanClickFromBands() {
  const pan = vjCenterPanTarget(
    vjBandEnv.lowMid,
    vjBandEnv.highMid,
    vjBandEnv.high,
  )
  if (Math.hypot(pan.x, pan.y) < 0.02) {
    vjPanClickRandomScreen()
    return
  }
  const scale = VJ_AUDIO_LAYER_GAIN * (0.78 + Math.random() * 0.22)
  vjNudgeLookAtToward(pan.x * scale, pan.y * scale)
}

function onVjBarDownbeat() {
  if (pointerDown || pinching) return
  if (Math.random() < 0.4) vjPanClickRandomScreen()
  else vjPanClickFromBands()
}

function updateVjBeatTracker(nowMs: number, bassRaw: number, bassEnv: number) {
  const flux = bassRaw - vjPrevBassRaw
  vjPrevBassRaw = bassRaw
  if (nowMs < vjBeatRefractoryUntilMs) return

  const onset = bassEnv > 0.26 && flux > 0.05
  if (!onset) return

  if (vjLastBeatOnsetMs > 0) {
    const interval = nowMs - vjLastBeatOnsetMs
    if (interval > 260 && interval < 1200) {
      vjBeatIntervalMs.push(interval)
      if (vjBeatIntervalMs.length > 14) vjBeatIntervalMs.shift()
      vjBpm = clampVjBpm(60000 / medianBeatIntervalMs(vjBeatIntervalMs))
    }
  }
  vjLastBeatOnsetMs = nowMs
  const beatMs = (60000 / vjBpm) * 0.5
  vjBeatRefractoryUntilMs = nowMs + beatMs

  if (!isMobileMotionDevice()) {
    const pulseAmt = Math.min(1, 0.28 + bassEnv * 0.92)
    vjBeatTiltPulse = Math.max(vjBeatTiltPulse, pulseAmt)
  }

  vjBeatInBar = (vjBeatInBar % VJ_BEATS_PER_BAR) + 1
  if (vjBeatInBar === VJ_BEATS_PER_BAR) onVjBarDownbeat()
}

function defaultVjChannelAngles(): [number, number, number] {
  return [...VJ_CHANNEL_ANGLE_DEFAULT]
}

function loadVjChannelAngles(): [number, number, number] {
  try {
    const raw = localStorage.getItem(VJ_ANGLES_STORAGE_KEY)
    if (!raw) return defaultVjChannelAngles()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed) || parsed.length !== 3) return defaultVjChannelAngles()
    const angles = parsed.map((n) => Number(n))
    if (!angles.every((n) => Number.isFinite(n))) return defaultVjChannelAngles()
    return [angles[0], angles[1], angles[2]]
  } catch {
    return defaultVjChannelAngles()
  }
}

let vjChannelAngles: [number, number, number] = loadVjChannelAngles()

function saveVjChannelAngles() {
  try {
    localStorage.setItem(VJ_ANGLES_STORAGE_KEY, JSON.stringify(vjChannelAngles))
  } catch {
    // private browsing
  }
}

function vjChannelAngleDeg(index: 0 | 1 | 2) {
  const deg = (vjChannelAngles[index] * 180) / Math.PI
  return `${Math.round(deg)}°`
}

function nudgeVjChannelAngle(index: 0 | 1 | 2, dir: -1 | 1) {
  vjChannelAngles[index] += dir * VJ_ANGLE_NUDGE_RAD
  saveVjChannelAngles()
  updateVjAngleUi()
}

function teardownVjAudioTap() {
  try {
    audioTapSource?.disconnect()
    audioAnalyser?.disconnect()
  } catch {
    // already disconnected
  }
  void audioCtx?.close()
  audioCtx = null
  audioAnalyser = null
  audioFreqBuf = null
  audioTapSource = null
  audioTapUsesCaptureStream = false
  streamAudioWired = false
}

function createBrowserAudioContext() {
  const w = window as Window &
    typeof globalThis & { webkitAudioContext?: typeof AudioContext }
  const Ctor = window.AudioContext ?? w.webkitAudioContext
  return Ctor ? new Ctor() : null
}

type MediaElementWithCapture = HTMLMediaElement & {
  captureStream?: () => MediaStream
  mozCaptureStream?: () => MediaStream
}

function tryCaptureStreamAudioSource(
  ctx: AudioContext,
  el: HTMLAudioElement,
): AudioNode | null {
  const cap = el as MediaElementWithCapture
  const stream = cap.captureStream?.() ?? cap.mozCaptureStream?.()
  if (!stream || stream.getAudioTracks().length === 0) return null
  try {
    return ctx.createMediaStreamSource(stream)
  } catch {
    return null
  }
}

function currentStreamPlaybackUrl() {
  return customStreamInput.value.trim() || bgAudio.currentSrc
}

function swapBgAudioElement(options: { crossOrigin: boolean }) {
  const url = currentStreamPlaybackUrl()
  const wasPlaying = streamIsAudible()
  teardownVjAudioTap()
  bgAudioAbort?.abort()
  bgAudio.pause()
  bgAudio.remove()
  bgAudio = createBgAudioElement()
  if (options.crossOrigin) bgAudio.crossOrigin = 'anonymous'
  attachBgAudioListeners()
  if (url) {
    bgAudio.src = url
    bgAudio.load()
    if (wasPlaying && soundToggle.checked) soundPendingPlay = true
  }
  updateSoundHint()
}

function resetBgAudioForPlaybackOnly() {
  swapBgAudioElement({ crossOrigin: false })
  if (soundToggle.checked) attemptStreamPlay()
}

function prepareBgAudioForVj() {
  if (bgAudio.crossOrigin === 'anonymous') return
  swapBgAudioElement({ crossOrigin: true })
}

/**
 * Live VJ: element → speakers + analyser (needs running AudioContext while VJ on).
 * Fresh `<audio>` on VJ enable so MediaElementSource can attach once.
 */
function wireStreamAudioAnalyser(): boolean {
  if (!vjLive) return false
  if (streamAudioWired && audioAnalyser && audioCtx && audioTapSource) return true
  teardownVjAudioTap()
  try {
    audioCtx = createBrowserAudioContext()
    if (!audioCtx) return false
    const captureSrc = tryCaptureStreamAudioSource(audioCtx, bgAudio)
    if (captureSrc) {
      audioTapSource = captureSrc
      audioTapUsesCaptureStream = true
    } else {
      try {
        audioTapSource = audioCtx.createMediaElementSource(bgAudio)
      } catch {
        return false
      }
      audioTapUsesCaptureStream = false
    }
    audioAnalyser = audioCtx.createAnalyser()
    audioAnalyser.fftSize = VJ_FFT_SIZE
    audioAnalyser.smoothingTimeConstant = VJ_ANALYSER_SMOOTHING
    audioAnalyser.minDecibels = -90
    audioAnalyser.maxDecibels = -10
    audioFreqBuf = new Uint8Array(audioAnalyser.frequencyBinCount)
    audioTapSource.connect(audioAnalyser)
    // iOS Safari often returns zero FFT when analyser is only a parallel tap.
    if (audioTapUsesCaptureStream) {
      const silent = audioCtx.createGain()
      silent.gain.value = 0
      audioAnalyser.connect(silent)
      silent.connect(audioCtx.destination)
    } else {
      audioAnalyser.connect(audioCtx.destination)
    }
    streamAudioWired = true
    return true
  } catch {
    teardownVjAudioTap()
    return false
  }
}

async function resumeStreamAudioContext() {
  if (!soundToggle.checked || !vjLive) return
  if (!wireStreamAudioAnalyser() || !audioCtx) return
  if (audioCtx.state === 'suspended') {
    try {
      await audioCtx.resume()
    } catch {
      // gesture / policy
    }
  }
}

/** Web Audio / CORS — call only from a click, toggle, or key gesture. */
async function ensureVjAudioFromUserGesture() {
  if (!vjLive || !soundToggle.checked) return
  prepareBgAudioForVj()
  if (bgAudio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
    bgAudio.load()
  }
  // iOS: start playback in the gesture, then attach the tap in the same turn.
  if (bgAudio.paused || bgAudio.ended) {
    try {
      await bgAudio.play()
      soundPendingPlay = false
    } catch {
      soundPendingPlay = true
      updateSoundHint()
      return
    }
  }
  if (!wireStreamAudioAnalyser() || !audioCtx) return
  if (audioCtx.state === 'suspended') {
    try {
      await audioCtx.resume()
    } catch {
      // gesture / policy
    }
  }
}

function bandEnergyHz(
  data: Uint8Array<ArrayBuffer>,
  f0: number,
  f1: number,
  sampleRate: number,
): number {
  const binCount = data.length
  const nyquist = sampleRate * 0.5
  const i0 = Math.max(0, Math.floor((f0 / nyquist) * binCount))
  const i1 = Math.min(binCount - 1, Math.ceil((f1 / nyquist) * binCount))
  if (i1 < i0) return 0
  let peak = 0
  let sum = 0
  for (let i = i0; i <= i1; i++) {
    const v = data[i] / 255
    sum += v
    if (v > peak) peak = v
  }
  const avg = sum / (i1 - i0 + 1)
  return avg * 0.3 + peak * 0.7
}

function readVjBands() {
  const idle = { bass: 0, lowMid: 0, highMid: 0, high: 0 }
  if (!audioAnalyser || !audioFreqBuf || !audioCtx) return idle
  audioAnalyser.getByteFrequencyData(audioFreqBuf)
  const sr = audioCtx.sampleRate
  return {
    bass: bandEnergyHz(audioFreqBuf, 32, 140, sr),
    lowMid: bandEnergyHz(audioFreqBuf, 140, 520, sr),
    highMid: bandEnergyHz(audioFreqBuf, 520, 2400, sr),
    high: bandEnergyHz(audioFreqBuf, 2400, 11000, sr),
  }
}

function followEnvelope(current: number, target: number, attack: number, release: number) {
  const k = target > current ? attack : release
  return current + (target - current) * k
}

function updateVjToggleUi() {
  const soundOn = soundToggle.checked
  vjToggle.disabled = !soundOn
  vjToggleLabel.classList.toggle('disabled', !soundOn)
  vjAngleRow.classList.toggle('disabled', !vjLive)
  for (const btn of vjAngleButtons) btn.disabled = !vjLive
  if (!soundOn && vjLive) setVjLive(false)
}

function loadVjLive() {
  try {
    return localStorage.getItem(VJ_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function setVjLive(on: boolean) {
  vjLive = on && soundToggle.checked
  vjToggle.checked = vjLive
  try {
    localStorage.setItem(VJ_STORAGE_KEY, vjLive ? '1' : '0')
  } catch {
    // private browsing
  }
  if (!vjLive) {
    teardownVjAudioTap()
    resetBgAudioForPlaybackOnly()
    vjZoomMul = 1
    vjPanOffset[0] = 0
    vjPanOffset[1] = 0
    vjPanPolarR = 0
    vjPanPolarTheta = 0
    vjTiltOffsetDeg = 0
    vjBeatTiltPulse = 0
    resetVjBeatTracker()
    updateVjToggleUi()
    return
  }
  resetVjBeatTracker()
  vjBandEnv.bass = 0
  vjBandEnv.lowMid = 0
  vjBandEnv.highMid = 0
  vjBandEnv.high = 0
  vjZoomMul = 1
  vjPanOffset[0] = 0
  vjPanOffset[1] = 0
  vjPanAngle = 0
  vjPanPolarR = 0
  vjPanPolarTheta = 0
  vjTiltOffsetDeg = 0
  vjBeatTiltPulse = 0
  updateVjToggleUi()
}

function feedbackTiltDeg() {
  const base =
    Math.abs(params.tiltDeg) <= TILT_SNAP_DEG ? 0 : params.tiltDeg
  let extra = 0
  if (isMobileMotionDevice() && gyroPermissionGranted) {
    extra += deviceTiltOffsetDeg
  } else if (vjLive) {
    extra += vjTiltOffsetDeg
  }
  return clampTilt(base + extra)
}

/** Angle from center: three bands placed 120° apart; radius follows their level. */
function vjPanWeight(level: number, floor: number, gain: number) {
  const x = Math.max(0, level - floor)
  return Math.pow(x, VJ_PAN_BAND_CONTRAST) * gain
}

function vjSteerAngleFromWeights(w0: number, w1: number, w2: number) {
  const k = VJ_ANGLE_SHARPNESS
  const e0 = Math.exp(w0 * k)
  const e1 = Math.exp(w1 * k)
  const e2 = Math.exp(w2 * k)
  const sum = e0 + e1 + e2
  if (sum < 1e-8) return vjPanAngle
  const sinSum =
    e0 * Math.sin(vjChannelAngles[0]) +
    e1 * Math.sin(vjChannelAngles[1]) +
    e2 * Math.sin(vjChannelAngles[2])
  const cosSum =
    e0 * Math.cos(vjChannelAngles[0]) +
    e1 * Math.cos(vjChannelAngles[1]) +
    e2 * Math.cos(vjChannelAngles[2])
  return Math.atan2(sinSum / sum, cosSum / sum)
}

function vjCenterPanTarget(lowMid: number, highMid: number, high: number) {
  const floor = VJ_PAN_BAND_FLOOR
  const w0 = vjPanWeight(lowMid, floor, VJ_LOW_MID_STEER_GAIN)
  const w1 = vjPanWeight(highMid, floor, VJ_HIGH_MID_STEER_GAIN)
  const w2 = vjPanWeight(high, floor, VJ_HIGH_STEER_GAIN)
  vjPanAngle = vjSteerAngleFromWeights(w0, w1, w2)
  const vecLen = w0 + w1 + w2
  const highAmt = Math.max(0, high - floor)
  const strength = Math.min(1, vecLen / 0.42)
  const bandSpread =
    Math.max(lowMid, highMid, high) - Math.min(lowMid, highMid, high)
  const level = Math.max(
    0,
    (lowMid + highMid + high * VJ_HIGH_STEER_GAIN) / (2 + VJ_HIGH_STEER_GAIN) -
      floor,
  )
  const drive = Math.min(
    1,
    strength *
      Math.min(1, level / 0.42) *
      (0.58 + highAmt * 0.48) *
      (0.68 + bandSpread * 0.62),
  )
  const radius = drive * VJ_PAN_OFFSET_MAX
  const cornerBoost =
    1 /
    Math.max(
      Math.SQRT1_2,
      Math.max(Math.abs(Math.cos(vjPanAngle)), Math.abs(Math.sin(vjPanAngle))),
    )
  const rawReach = radius * cornerBoost
  const minReach = VJ_PAN_OFFSET_MAX * VJ_STEER_MIN_RADIUS_RATIO
  const bandHot =
    Math.max(lowMid, highMid, high) > floor + 0.02
  const reach = bandHot ? Math.max(minReach, rawReach) : 0
  return {
    x: Math.cos(vjPanAngle) * reach,
    y: Math.sin(vjPanAngle) * reach,
  }
}

function feedbackZoom() {
  const z = params.zoom * (vjLive ? vjZoomMul : 1)
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
}

function feedbackLookAt(): [number, number] {
  if (!vjLive) return params.lookAt
  const pan: [number, number] = [
    params.lookAt[0] + vjPanOffset[0],
    params.lookAt[1] + vjPanOffset[1],
  ]
  clampPan(pan)
  return pan
}

function clampVjPanOffset() {
  const headroomX = Math.min(
    PAN_MAX - params.lookAt[0],
    params.lookAt[0] - PAN_MIN,
  )
  const headroomY = Math.min(
    PAN_MAX - params.lookAt[1],
    params.lookAt[1] - PAN_MIN,
  )
  vjPanOffset[0] = Math.min(headroomX, Math.max(-headroomX, vjPanOffset[0]))
  vjPanOffset[1] = Math.min(headroomY, Math.max(-headroomY, vjPanOffset[1]))
}

/** Audio layers on user zoom / pan — manual mouse / wheel / keys unchanged. */
function applyLiveVjMotion(dtSec: number) {
  const decay = Math.min(1, dtSec * 12)
  const decayTilt = 1 - Math.pow(0.05, dtSec * 60)

  if (!vjLive || !streamFeedsVj()) {
    vjZoomMul += (1 - vjZoomMul) * decay
    vjPanOffset[0] += (0 - vjPanOffset[0]) * decay
    vjPanOffset[1] += (0 - vjPanOffset[1]) * decay
    vjBeatTiltPulse *= 1 - decay
    vjTiltOffsetDeg += (0 - vjTiltOffsetDeg) * decayTilt
    return
  }

  if (!audioAnalyser || !audioCtx || !audioFreqBuf) return

  if (audioCtx.state === 'suspended') {
    const nowMs = performance.now()
    if (nowMs >= vjAudioResumeAttemptMs) {
      vjAudioResumeAttemptMs = nowMs + 450
      void audioCtx.resume()
    }
    return
  }

  const raw = readVjBands()
  const frameRate = 1 / Math.max(dtSec, 1 / 240)

  const bassAttack = Math.min(0.62, 0.26 * frameRate)
  const bassRelease = Math.min(0.16, 0.06 * frameRate)
  vjBandEnv.bass = followEnvelope(
    vjBandEnv.bass,
    raw.bass,
    bassAttack,
    bassRelease,
  )
  const panAttack = Math.min(0.68, 0.24 * frameRate)
  const panRelease = Math.min(0.16, 0.055 * frameRate)
  vjBandEnv.lowMid = followEnvelope(
    vjBandEnv.lowMid,
    raw.lowMid,
    panAttack,
    panRelease,
  )
  vjBandEnv.highMid = followEnvelope(
    vjBandEnv.highMid,
    raw.highMid,
    panAttack,
    panRelease,
  )
  vjBandEnv.high = followEnvelope(
    vjBandEnv.high,
    raw.high,
    panAttack,
    panRelease,
  )

  const bass = Math.max(0, vjBandEnv.bass - VJ_BASS_FLOOR)
  const span = VJ_BASS_ZOOM_SPAN * VJ_BASS_REACTIVITY * VJ_AUDIO_LAYER_GAIN
  const targetMul = 1 - span + bass * (2 * span)
  const cappedMul = Math.min(
    ZOOM_MAX / Math.max(ZOOM_MIN, params.zoom),
    Math.max(ZOOM_MIN / params.zoom, targetMul),
  )
  const zoomSmooth = 1 - Math.pow(0.028, dtSec * 60)
  vjZoomMul += (cappedMul - vjZoomMul) * zoomSmooth

  const mix = VJ_STEER_RAW_MIX
  const steerLow = vjBandEnv.lowMid * (1 - mix) + raw.lowMid * mix
  const steerMid = vjBandEnv.highMid * (1 - mix) + raw.highMid * mix
  const steerHigh = vjBandEnv.high * (1 - mix) + raw.high * mix
  const panTarget = vjCenterPanTarget(steerLow, steerMid, steerHigh)
  const targetR = Math.hypot(panTarget.x, panTarget.y)
  const targetTheta = Math.atan2(panTarget.y, panTarget.x)
  const angleSmooth = 1 - Math.pow(0.14, dtSec * 60)
  const radiusSmooth = 1 - Math.pow(0.02, dtSec * 60)
  let deltaTheta = targetTheta - vjPanPolarTheta
  deltaTheta = Math.atan2(Math.sin(deltaTheta), Math.cos(deltaTheta))
  vjPanPolarTheta +=
    deltaTheta * angleSmooth * Math.min(2.4, VJ_STEER_ANGLE_GAIN)
  const spreadSpin =
    (steerMid - steerLow) * 1.35 + (steerHigh - steerMid) * 0.95
  vjPanPolarTheta += spreadSpin * dtSec * 2.4
  vjPanPolarR += (targetR - vjPanPolarR) * radiusSmooth
  const panLayer = vjPanPolarR * VJ_AUDIO_LAYER_GAIN
  vjPanOffset[0] = Math.cos(vjPanPolarTheta) * panLayer
  vjPanOffset[1] = Math.sin(vjPanPolarTheta) * panLayer
  clampVjPanOffset()

  updateVjBeatTracker(performance.now(), raw.bass, vjBandEnv.bass)

  if (!isMobileMotionDevice()) {
    const pulseRelease = 1 - Math.pow(0.035, dtSec * 60)
    vjBeatTiltPulse *= pulseRelease

    const beatSign = vjBeatInBar <= 2 ? 1 : -1
    const targetTilt =
      beatSign *
      vjBeatTiltPulse *
      VJ_TILT_BEAT_SPAN_DEG *
      VJ_BASS_REACTIVITY *
      VJ_AUDIO_LAYER_GAIN
    const tiltSmooth = 1 - Math.pow(0.07, dtSec * 60)
    vjTiltOffsetDeg += (targetTilt - vjTiltOffsetDeg) * tiltSmooth
  }
}

let soundPendingPlay = false

function defaultSoundOn() {
  return false
}

function loadSoundOn() {
  try {
    const saved = localStorage.getItem(SOUND_STORAGE_KEY)
    if (saved === null) return defaultSoundOn()
    return saved === '1'
  } catch {
    return defaultSoundOn()
  }
}

function streamIsAudible() {
  return (
    !bgAudio.paused &&
    bgAudio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
    !bgAudio.error
  )
}

/** Looser than audible — mobile can buffer with HAVE_METADATA while FFT is valid. */
function streamFeedsVj() {
  if (bgAudio.error) return false
  if (bgAudio.paused || bgAudio.ended) return false
  return bgAudio.readyState >= HTMLMediaElement.HAVE_METADATA
}

function loadSavedStreamUrl() {
  try {
    const saved = localStorage.getItem(STREAM_URL_STORAGE_KEY)?.trim()
    if (saved) return saved
    const legacy = localStorage.getItem('crt-stream-custom-url')?.trim()
    if (legacy) return legacy
    return DEFAULT_STREAM_URL
  } catch {
    return DEFAULT_STREAM_URL
  }
}

const resolvedPlsCache = new Map<string, string>()

function parsePlsFirstStream(text: string) {
  const entries = [...text.matchAll(/^File\d+=(.+)$/gim)].map((m) => m[1].trim())
  if (entries.length === 0) {
    const http = text.match(/^(https?:\/\/\S+)/m)
    if (http) return http[1].trim()
    throw new Error('PLS has no stream entries')
  }
  return entries[0]
}

function parseM3uFirstStream(text: string) {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t && !t.startsWith('#')) return t
  }
  throw new Error('M3U has no stream entries')
}

function isPlaylistStreamUrl(url: string) {
  return /\.(pls|m3u8?)(\?.*)?$/i.test(url)
}

async function resolveStreamPlaybackUrl(url: string) {
  if (!isPlaylistStreamUrl(url)) return url
  const cached = resolvedPlsCache.get(url)
  if (cached) return cached
  const res = await fetch(url)
  if (!res.ok) throw new Error(`playlist HTTP ${res.status}`)
  const body = await res.text()
  const stream = /\.m3u8?(\?.*)?$/i.test(url)
    ? parseM3uFirstStream(body)
    : parsePlsFirstStream(body)
  const absolute = new URL(stream, url).href
  resolvedPlsCache.set(url, absolute)
  return absolute
}

function setStreamSource(url: string) {
  if (!url) return
  const wasPlaying = streamIsAudible()
  bgAudio.pause()
  bgAudio.removeAttribute('src')
  bgAudio.load()
  bgAudio.src = url
  bgAudio.load()
  if (soundToggle.checked) {
    soundPendingPlay = true
    updateSoundHint()
    attemptStreamPlay()
  } else if (wasPlaying) {
    bgAudio.pause()
  }
}

function saveStreamUrl(url: string) {
  try {
    localStorage.setItem(STREAM_URL_STORAGE_KEY, url)
  } catch {
    // private browsing
  }
}

async function applyPastedStream(options?: { reloadAudio?: boolean }) {
  const url = customStreamInput.value.trim()
  if (!url) {
    soundHint.textContent = 'paste a stream URL, then load or Enter'
    soundHint.hidden = !soundToggle.checked
    return false
  }
  saveStreamUrl(url)
  if (isPlaylistStreamUrl(url) && soundToggle.checked) {
    soundHint.textContent = 'resolving playlist…'
    soundHint.hidden = false
  }
  let playUrl: string
  try {
    playUrl = await resolveStreamPlaybackUrl(url)
  } catch {
    soundHint.textContent = 'stream blocked or unavailable — check the URL'
    soundHint.hidden = !soundToggle.checked
    return false
  }
  if (options?.reloadAudio !== false) setStreamSource(playUrl)
  soundHint.textContent = 'click anywhere to start radio'
  updateSoundHint()
  return true
}

async function applyInitialStreamUrl() {
  customStreamInput.value = loadSavedStreamUrl()
  if (customStreamInput.value) {
    await applyPastedStream({ reloadAudio: true })
  }
  updateSoundHint()
}

function updateSoundHint() {
  if (!soundToggle.checked) {
    soundHint.hidden = true
    return
  }
  if (streamIsAudible()) {
    soundHint.hidden = true
    return
  }
  const hasUrl = Boolean(customStreamInput.value.trim() || bgAudio.currentSrc)
  if (!hasUrl) {
    soundHint.textContent = 'paste a stream URL, then load'
  } else if (!bgAudio.error && soundPendingPlay) {
    soundHint.textContent = 'tap canvas or load to start radio'
  }
  soundHint.hidden = false
}

function attemptStreamPlay() {
  if (!soundToggle.checked) {
    updateSoundHint()
    return
  }
  if (!customStreamInput.value.trim() && !bgAudio.currentSrc) {
    soundHint.textContent = 'paste a stream URL and load'
    soundHint.hidden = false
    return
  }
  if (streamIsAudible()) {
    soundPendingPlay = false
    updateSoundHint()
    return
  }
  if (bgAudio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
    bgAudio.load()
  }
  const playPromise = bgAudio.play()
  if (playPromise === undefined) return
  void playPromise
    .then(() => {
      soundPendingPlay = !streamIsAudible()
      updateSoundHint()
    })
    .catch((err: unknown) => {
      soundPendingPlay = true
      const blocked =
        err instanceof DOMException &&
        (err.name === 'NotAllowedError' || err.name === 'AbortError')
      if (blocked) {
        soundHint.textContent = 'click canvas or toggle sound again to start radio'
        soundHint.hidden = !soundToggle.checked
      }
      updateSoundHint()
    })
}

async function attemptStreamPlayFromUserGesture() {
  if (isMobileMotionDevice()) void ensureGyroFromUserGesture()
  if (!soundToggle.checked) return
  if (vjLive) {
    await ensureVjAudioFromUserGesture()
    updateSoundHint()
    return
  }
  attemptStreamPlay()
}

function attachBgAudioListeners() {
  bgAudioAbort?.abort()
  bgAudioAbort = new AbortController()
  const { signal } = bgAudioAbort
  bgAudio.addEventListener(
    'playing',
    () => {
      soundPendingPlay = false
      updateSoundHint()
      if (vjLive && soundToggle.checked && !streamAudioWired) {
        void resumeStreamAudioContext()
      }
    },
    { signal },
  )
  bgAudio.addEventListener(
    'pause',
    () => {
      if (soundToggle.checked) soundPendingPlay = true
      updateSoundHint()
    },
    { signal },
  )
  bgAudio.addEventListener(
    'error',
    () => {
      soundPendingPlay = true
      const code = bgAudio.error?.code
      if (code === MediaError.MEDIA_ERR_NETWORK) {
        soundHint.textContent = 'stream network error — check URL or connection'
      } else if (code === MediaError.MEDIA_ERR_DECODE) {
        soundHint.textContent = 'stream format not supported in this browser'
      } else if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
        soundHint.textContent =
          'stream URL not supported — use direct .mp3 / icecast (live VJ needs CORS)'
      } else if (code != null) {
        soundHint.textContent = 'stream failed — check the URL'
      }
      soundHint.hidden = !soundToggle.checked
      updateSoundHint()
    },
    { signal },
  )
}

attachBgAudioListeners()

function tryAutoplaySoundIfEnabled() {
  if (!soundToggle.checked) return
  attemptStreamPlay()
}

function applyInitialSoundState() {
  const on = loadSoundOn()
  soundToggle.checked = on
  if (on) {
    soundPendingPlay = true
  } else {
    soundPendingPlay = false
    bgAudio.pause()
  }
  updateSoundHint()
}

function setStreamSound(on: boolean) {
  soundToggle.checked = on
  try {
    localStorage.setItem(SOUND_STORAGE_KEY, on ? '1' : '0')
  } catch {
    // private browsing
  }
  if (!on) {
    soundPendingPlay = false
    bgAudio.pause()
    setVjLive(false)
    updateVjToggleUi()
    updateSoundHint()
    return
  }
  updateVjToggleUi()
  attemptStreamPlay()
  updateSoundHint()
}

soundToggleLabel.addEventListener('pointerdown', (e) => e.stopPropagation())
vjToggleLabel.addEventListener('pointerdown', (e) => e.stopPropagation())
customStreamLabel.addEventListener('pointerdown', (e) => e.stopPropagation())
customStreamInput.addEventListener('pointerdown', (e) => e.stopPropagation())
customStreamApply.addEventListener('pointerdown', (e) => e.stopPropagation())
customStreamApply.addEventListener('click', (e) => {
  e.preventDefault()
  e.stopPropagation()
  void (async () => {
    const url = customStreamInput.value.trim()
    if (!url) {
      soundHint.textContent = 'paste a stream URL, then load or Enter'
      soundHint.hidden = !soundToggle.checked
      return
    }
    const ok = await applyPastedStream()
    if (ok) await attemptStreamPlayFromUserGesture()
  })()
})
customStreamInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return
  e.preventDefault()
  void (async () => {
    const ok = await applyPastedStream()
    if (ok) await attemptStreamPlayFromUserGesture()
  })()
})
customStreamInput.addEventListener('paste', () => {
  requestAnimationFrame(() => {
    void (async () => {
      if (!customStreamInput.value.trim()) return
      const ok = await applyPastedStream()
      if (ok) await attemptStreamPlayFromUserGesture()
    })()
  })
})
soundToggle.addEventListener('change', () => {
  setStreamSound(soundToggle.checked)
})
vjToggle.addEventListener('change', () => {
  const turningOn = vjToggle.checked
  setVjLive(turningOn)
  if (turningOn) {
    prepareBgAudioForVj()
    void attemptStreamPlayFromUserGesture()
  }
})
soundToggle.addEventListener('click', () => {
  if (soundToggle.checked) void attemptStreamPlayFromUserGesture()
})

buildVjAngleRow()
void (async () => {
  await applyInitialStreamUrl()
  applyInitialSoundState()
  updateVjToggleUi()
  if (soundToggle.checked && loadVjLive()) {
    setVjLive(true)
  }
})()
setupInstalledPwaFullscreen()

window.addEventListener('load', () => {
  tryAutoplaySoundIfEnabled()
  if (isInstalledPwa()) void requestAppFullscreen()
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) tryAutoplaySoundIfEnabled()
})

const soundGestureUnlockOpts = { capture: true, passive: true } as const
window.addEventListener('pointerdown', attemptStreamPlayFromUserGesture, soundGestureUnlockOpts)
window.addEventListener('click', attemptStreamPlayFromUserGesture, soundGestureUnlockOpts)
window.addEventListener('keydown', attemptStreamPlayFromUserGesture, soundGestureUnlockOpts)

const shaderDownload = document.createElement('p')
shaderDownload.id = 'shader-download'
shaderDownload.append('Download shader ')

function shaderDownloadLink(label: string, file: string) {
  const link = document.createElement('a')
  link.href = `${import.meta.env.BASE_URL}${file}`
  link.download = file
  link.textContent = label
  link.addEventListener('pointerdown', (e) => e.stopPropagation())
  return link
}

shaderDownload.append(
  shaderDownloadLink('GLSL', 'CRT_Video_Feedback.fs'),
  ' / ',
  shaderDownloadLink('Metal', 'CRT_Video_Feedback_Metal.fs'),
)
hud.appendChild(shaderDownload)

const creditLink = document.createElement('a')
creditLink.id = 'monitor-credit'
creditLink.className = 'monitor-link'
creditLink.href = 'https://huba.sk/work/video-feedback'
creditLink.target = '_blank'
creditLink.rel = 'noopener noreferrer'
creditLink.textContent = 'created by huba'
hud.appendChild(creditLink)

document.body.appendChild(hud)

function cycleColorMode(step = 1) {
  const n = COLOR_MODE_LABELS.length
  colorMode = (((colorMode + step) % n) + n) % n
  updateMonitor()
}

viewModeBtn.addEventListener('click', (e) => {
  e.preventDefault()
  e.stopPropagation()
  cycleColorMode(1)
})

const monitorToggle = document.createElement('button')
monitorToggle.id = 'monitor-toggle'
monitorToggle.type = 'button'
monitorToggle.setAttribute('aria-label', 'Show or hide info panel')
monitorToggle.title = 'Info panel (I)'
monitorToggle.textContent = 'ℹ'

let monitorVisible = true
hud.classList.add('visible')

function syncMonitorToggleUi() {
  monitorToggle.setAttribute('aria-pressed', monitorVisible ? 'true' : 'false')
  monitorToggle.classList.toggle('active', monitorVisible)
}

function toggleMonitorPanel() {
  monitorVisible = !monitorVisible
  hud.classList.toggle('visible', monitorVisible)
  syncMonitorToggleUi()
  if (monitorVisible) updateMonitor()
}

monitorToggle.addEventListener('click', (e) => {
  e.preventDefault()
  e.stopPropagation()
  toggleMonitorPanel()
})
monitorToggle.addEventListener('pointerdown', (e) => e.stopPropagation())
document.body.appendChild(monitorToggle)
syncMonitorToggleUi()

const glContext = canvas.getContext('webgl2', { alpha: false, antialias: false })
if (!glContext) throw new Error('WebGL2 is required')
const gl: WebGL2RenderingContext = glContext

const feedbackProgram = createProgram(gl, quadVert, feedbackFrag)
const blitProgram = createProgram(gl, quadVert, blitFrag)
const seedProgram = createProgram(gl, quadVert, seedFrag)

const uSeed = {
  texSize: gl.getUniformLocation(seedProgram, 'uTexSize'),
}

const uFeedback = {
  prev: gl.getUniformLocation(feedbackProgram, 'uPrev'),
  zoom: gl.getUniformLocation(feedbackProgram, 'uZoom'),
  tiltRad: gl.getUniformLocation(feedbackProgram, 'uTiltRad'),
  lookAt: gl.getUniformLocation(feedbackProgram, 'uLookAt'),
  decay: gl.getUniformLocation(feedbackProgram, 'uDecay'),
  contrast: gl.getUniformLocation(feedbackProgram, 'uContrast'),
  hueShift: gl.getUniformLocation(feedbackProgram, 'uHueShift'),
  rgbSplit: gl.getUniformLocation(feedbackProgram, 'uRgbSplit'),
  rgbSplitAmt: gl.getUniformLocation(feedbackProgram, 'uRgbSplitAmt'),
  phosphorSplit: gl.getUniformLocation(feedbackProgram, 'uPhosphorSplit'),
  noise: gl.getUniformLocation(feedbackProgram, 'uNoise'),
  gain: gl.getUniformLocation(feedbackProgram, 'uGain'),
  time: gl.getUniformLocation(feedbackProgram, 'uTime'),
}

const uBlit = {
  tex: gl.getUniformLocation(blitProgram, 'uTex'),
  colorMode: gl.getUniformLocation(blitProgram, 'uColorMode'),
  destAspect: gl.getUniformLocation(blitProgram, 'uDestAspect'),
}

const vao = gl.createVertexArray()
gl.bindVertexArray(vao)

let fbos: [Fbo, Fbo]
let resizeScratch: Fbo | null = null
let width = 0
let height = 0
let simSize = 0
let readIdx = 0

function sampleFboLuminance(target: Fbo, ux: number, uy: number, side: number) {
  const x = Math.max(0, Math.min(target.w - side, Math.floor(ux * target.w - side * 0.5)))
  const y = Math.max(0, Math.min(target.h - side, Math.floor(uy * target.h - side * 0.5)))
  gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo)
  gl.readPixels(x, y, side, side, gl.RGBA, gl.UNSIGNED_BYTE, blackLoopPixels)
  return meanRgbFromBlackLoopPixels(side * side)
}

function feedbackBufferPeakLuminance(target: Fbo) {
  const side = BLACK_LOOP_SAMPLE
  const spots: [number, number][] = [
    [0.5, 0.5],
    [0.22, 0.5],
    [0.78, 0.5],
    [0.5, 0.22],
    [0.5, 0.78],
    [0.22, 0.22],
    [0.78, 0.78],
  ]
  gl.finish()
  let peak = 0
  for (const [ux, uy] of spots) {
    peak = Math.max(peak, sampleFboLuminance(target, ux, uy, side))
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  return peak
}

function canvasPeakLuminance() {
  if (width < 1 || height < 1) return 1
  const side = BLACK_LOOP_SAMPLE
  const x = Math.max(0, Math.min(width - side, Math.floor(width * 0.5 - side * 0.5)))
  const y = Math.max(0, Math.min(height - side, Math.floor(height * 0.5 - side * 0.5)))
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.readPixels(x, y, side, side, gl.RGBA, gl.UNSIGNED_BYTE, blackLoopPixels)
  return meanRgbFromBlackLoopPixels(side * side)
}

function maybeRecoverBlackFeedbackLoop(sampleTarget: Fbo) {
  if (!fbos) return
  if (blackLoopCooldown > 0) {
    blackLoopCooldown--
    return
  }
  if (runFrame < BLACK_LOOP_MIN_RUN_FRAME) return

  blackLoopCheckTimer++
  if (blackLoopCheckTimer < BLACK_LOOP_CHECK_INTERVAL) return
  blackLoopCheckTimer = 0

  const bufPeak = feedbackBufferPeakLuminance(sampleTarget)
  const screenPeak = canvasPeakLuminance()
  const loopIsBlack =
    bufPeak < BLACK_LOOP_BUF_LUM_MAX && screenPeak < BLACK_LOOP_SCREEN_LUM_MAX

  if (loopIsBlack) {
    blackLoopStreak++
    if (blackLoopStreak >= BLACK_LOOP_STREAK_NEEDED) {
      levelCamera()
      blackLoopStreak = 0
      blackLoopCooldown = BLACK_LOOP_COOLDOWN_FRAMES
    }
  } else {
    blackLoopStreak = 0
  }
}

function viewCssSize() {
  const vv = window.visualViewport
  return {
    w: vv?.width ?? window.innerWidth,
    h: vv?.height ?? window.innerHeight,
    top: vv?.offsetTop ?? 0,
    left: vv?.offsetLeft ?? 0,
  }
}

function blitTexToFbo(dest: Fbo, tex: WebGLTexture, destAspect = 0) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fbo)
  gl.viewport(0, 0, dest.w, dest.h)
  gl.useProgram(blitProgram)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.uniform1i(uBlit.tex, 0)
  gl.uniform1f(uBlit.colorMode, 0)
  gl.uniform1f(uBlit.destAspect, destAspect)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
}

function ensureResizeScratch(w: number, h: number) {
  if (!resizeScratch || resizeScratch.w !== w || resizeScratch.h !== h) {
    resizeScratch = createFbo(gl, w, h)
  }
  return resizeScratch
}

function layout() {
  const { w: cssW, h: cssH, top, left } = viewCssSize()
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
  const nextW = Math.max(1, Math.floor(cssW * dpr))
  const nextH = Math.max(1, Math.floor(cssH * dpr))
  const nextSim = Math.max(1, Math.floor(Math.min(cssW, cssH) * dpr))

  canvas.style.width = `${cssW}px`
  canvas.style.height = `${cssH}px`
  canvas.style.top = `${top}px`
  canvas.style.left = `${left}px`
  canvas.style.position = 'fixed'

  if (!fbos) {
    width = nextW
    height = nextH
    simSize = nextSim
    canvas.width = width
    canvas.height = height
    fbos = [createFbo(gl, simSize, simSize), createFbo(gl, simSize, simSize)]
    seedFeedbackBuffers()
    return
  }

  const canvasChanged = nextW !== width || nextH !== height
  const simChanged = nextSim !== simSize
  if (!canvasChanged && !simChanged) return

  if (canvasChanged) {
    width = nextW
    height = nextH
    canvas.width = width
    canvas.height = height
  }

  if (!simChanged) return

  const scratch = ensureResizeScratch(simSize, simSize)
  blitTexToFbo(scratch, fbos[readIdx].tex)

  simSize = nextSim
  resizeFbo(gl, fbos[0], simSize, simSize)
  resizeFbo(gl, fbos[1], simSize, simSize)
  blitTexToFbo(fbos[0], scratch.tex)
  blitTexToFbo(fbos[1], scratch.tex)
}

layout()
window.addEventListener('resize', layout)
window.visualViewport?.addEventListener('resize', layout)
window.visualViewport?.addEventListener('scroll', layout)

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    const sens = e.deltaY < 0 ? 0.0024 : 0.0016
    const factor = Math.exp(-e.deltaY * sens)
    params.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, params.zoom * factor))
  },
  { passive: false },
)

let pointerDown = false
let didTiltDrag = false
let downX = 0
let downY = 0
let dragStartTilt = 0
let dragStartColorMode = colorMode
let pinching = false
let pinchStartDist = 0
let pinchStartZoom = params.zoom
let pinchDriver: 'none' | 'pointer' | 'touch' = 'none'
let longPressTimer: ReturnType<typeof setTimeout> | null = null
let longPressHandled = false

const pointers = new Map<number, { x: number; y: number }>()

function clearLongPressTimer() {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
}

function scheduleLongPress(pointerType: string) {
  clearLongPressTimer()
  if (pointerType === 'mouse') return
  longPressTimer = setTimeout(() => {
    longPressTimer = null
    longPressHandled = true
    didTiltDrag = true
    toggleMonitorPanel()
  }, LONG_PRESS_MS)
}

function setZoom(zoom: number) {
  params.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
}

function pointerSpan() {
  const pts = [...pointers.values()]
  if (pts.length < 2) return 0
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)
}

function touchSpan(touches: TouchList) {
  return Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  )
}

function startPinch(dist: number, driver: 'pointer' | 'touch') {
  pinching = true
  didTiltDrag = true
  pinchDriver = driver
  pinchStartDist = dist
  pinchStartZoom = params.zoom
  canvas.style.cursor = 'grab'
}

function zoomByPinch(dist: number) {
  if (pinchStartDist < 1) {
    pinchStartDist = dist
    pinchStartZoom = params.zoom
    return
  }
  setZoom(pinchStartZoom * (dist / pinchStartDist))
}

function finishGesture(clientX: number, clientY: number) {
  clearLongPressTimer()
  const consumed = didTiltDrag || pinching || longPressHandled
  pointerDown = false
  pinching = false
  pinchDriver = 'none'
  longPressHandled = false
  if (!consumed) {
    panFromPointer(clientX, clientY)
  } else {
    snapTiltIfLevel()
  }
  canvas.style.cursor = 'grab'
}

canvas.addEventListener('pointerdown', (e) => {
  attemptStreamPlayFromUserGesture()
  if (e.pointerType === 'mouse' && e.button !== 0) return
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

  if (pointers.size >= 2) {
    clearLongPressTimer()
    if (pinchDriver !== 'touch') startPinch(pointerSpan(), 'pointer')
  } else {
    pointerDown = true
    didTiltDrag = false
    longPressHandled = false
    pinching = false
    pinchDriver = 'none'
    downX = e.clientX
    downY = e.clientY
    dragStartTilt = params.tiltDeg
    dragStartColorMode = colorMode
    scheduleLongPress(e.pointerType)
  }

  try {
    canvas.setPointerCapture(e.pointerId)
  } catch {
    // Synthetic events and already-ended touches have nothing to capture.
  }
})

canvas.addEventListener('pointermove', (e) => {
  const point = pointers.get(e.pointerId)
  if (!point) return
  point.x = e.clientX
  point.y = e.clientY

  if (pinchDriver === 'pointer' && pointers.size >= 2) {
    zoomByPinch(pointerSpan())
    return
  }
  if (pinching || !pointerDown) return

  const dx = e.clientX - downX
  const dy = e.clientY - downY
  if (!didTiltDrag && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
    clearLongPressTimer()
    didTiltDrag = true
    canvas.style.cursor = 'grabbing'
  }
  if (didTiltDrag) {
    params.tiltDeg = clampTilt(dragStartTilt + dx * TILT_DRAG_SENS)
    const colorSteps = Math.trunc(-dy / COLOR_DRAG_STEP_PX)
    const nextMode = dragStartColorMode + colorSteps
    const n = COLOR_MODE_LABELS.length
    const next = ((nextMode % n) + n) % n
    if (next !== colorMode) {
      colorMode = next
      viewModeBtn.textContent = `view ${COLOR_MODE_LABELS[colorMode]}`
    }
  }
})

canvas.addEventListener('dblclick', (e) => {
  e.preventDefault()
  levelCamera()
})

const endPointer = (e: PointerEvent) => {
  if (!pointers.has(e.pointerId)) return
  clearLongPressTimer()
  pointers.delete(e.pointerId)
  if (canvas.hasPointerCapture(e.pointerId)) {
    canvas.releasePointerCapture(e.pointerId)
  }

  // A touch-driven pinch owns its own end. Pointerup still fires for the
  // first finger on browsers that never emit a second pointer.
  if (pinchDriver === 'touch') {
    if (pointers.size === 0) pointerDown = false
    return
  }

  if (pointers.size >= 2) {
    startPinch(pointerSpan(), 'pointer')
    return
  }

  if (pointers.size === 1) {
    const remaining = [...pointers.values()][0]
    pointerDown = true
    pinching = false
    didTiltDrag = true
    downX = remaining.x
    downY = remaining.y
    dragStartTilt = params.tiltDeg
    dragStartColorMode = colorMode
    canvas.style.cursor = 'grab'
    return
  }

  finishGesture(e.clientX, e.clientY)
}

canvas.addEventListener('pointerup', endPointer)
canvas.addEventListener('pointercancel', endPointer)

canvas.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length < 2) return
    // Touch events carry both fingers even when the second pointer never arrives.
    clearLongPressTimer()
    e.preventDefault()
    startPinch(touchSpan(e.touches), 'touch')
  },
  { passive: false },
)

canvas.addEventListener(
  'touchmove',
  (e) => {
    if (e.touches.length < 2) return
    e.preventDefault()
    if (pinchDriver !== 'touch') startPinch(touchSpan(e.touches), 'touch')
    zoomByPinch(touchSpan(e.touches))
  },
  { passive: false },
)

canvas.addEventListener(
  'touchend',
  (e) => {
    if (pinchDriver === 'pointer' && pointers.size >= 2) return
    if (e.touches.length >= 2) {
      if (pinchDriver === 'touch') {
        pinchStartDist = touchSpan(e.touches)
        pinchStartZoom = params.zoom
      }
      return
    }
    if (e.touches.length === 1) {
      if (pinchDriver === 'touch' || pinching) {
        pinching = false
        pinchDriver = 'none'
        pointerDown = true
        didTiltDrag = true
        downX = e.touches[0].clientX
        downY = e.touches[0].clientY
        dragStartTilt = params.tiltDeg
        dragStartColorMode = colorMode
      }
      return
    }
    if (pinchDriver === 'touch') {
      const t = e.changedTouches[0]
      finishGesture(t ? t.clientX : 0, t ? t.clientY : 0)
    }
  },
  { passive: false },
)

canvas.addEventListener('touchcancel', () => {
  if (pinchDriver !== 'touch') return
  pinching = false
  pinchDriver = 'none'
  pointerDown = false
  canvas.style.cursor = 'grab'
})

canvas.addEventListener('contextmenu', (e) => e.preventDefault())
canvas.style.cursor = 'grab'
canvas.style.touchAction = 'none'

window.addEventListener('keydown', (e) => {
  if (e.key === '0' || e.key === 'r' || e.key === 'R') {
    levelCamera()
    return
  }
  if (e.key === 'i' || e.key === 'I') {
    toggleMonitorPanel()
    return
  }
  if (e.key === 'c' || e.key === 'C') {
    cycleColorMode(1)
    return
  }
  if (vjLive && e.shiftKey) {
    if (e.key === 'ArrowLeft') {
      nudgeVjChannelAngle(0, -1)
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowRight') {
      nudgeVjChannelAngle(0, 1)
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowUp') {
      nudgeVjChannelAngle(1, -1)
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowDown') {
      nudgeVjChannelAngle(1, 1)
      e.preventDefault()
      return
    }
    if (e.key === '[') {
      nudgeVjChannelAngle(2, -1)
      e.preventDefault()
      return
    }
    if (e.key === ']') {
      nudgeVjChannelAngle(2, 1)
      e.preventDefault()
      return
    }
  }
  switch (e.key) {
    case 'ArrowLeft':
      nudgePan(-PAN_STEP, 0)
      e.preventDefault()
      break
    case 'ArrowRight':
      nudgePan(PAN_STEP, 0)
      e.preventDefault()
      break
    case 'ArrowUp':
      nudgePan(0, PAN_STEP)
      e.preventDefault()
      break
    case 'ArrowDown':
      nudgePan(0, -PAN_STEP)
      e.preventDefault()
      break
  }
})

let hueShift = 0
let frame = 0
const start = performance.now()
let lastDrawTime = performance.now()

function updateMonitor() {
  const focal = zoomToFocalMm(feedbackZoom())
  const tiltVal = feedbackTiltDeg()
  const tilt = tiltVal === 0 ? '0.00' : tiltVal.toFixed(2)
  const beams = starBeamsEstimate(tiltVal)
  const beamLine =
    beams > 0 ? `\nbeams ~${beams}` : ''
  const pan = feedbackLookAt()
  const lines = [
    `focal ${focal.toFixed(1)} mm`,
    `tilt ${tilt}°`,
    `pan ${pan[0].toFixed(4)}, ${pan[1].toFixed(4)}`,
  ]
  if (vjLive) {
    let meter: string
    if (!streamFeedsVj()) meter = 'start radio'
    else if (!streamAudioWired) meter = 'tap canvas to wire'
    else if (audioCtx?.state === 'running') {
      meter = `${Math.round(vjBandEnv.bass * 100)}%`
    } else {
      meter =
        audioCtx?.state === 'suspended' ? 'tap canvas for audio' : (audioCtx?.state ?? 'off')
    }
    lines.push(`vj bass ${meter}`)
    lines.push(`vj bpm ~${Math.round(vjBpm)} · bar beat ${vjBeatInBar}/${VJ_BEATS_PER_BAR}`)
  }
  monitorStats.textContent = lines.join('\n') + beamLine
  viewModeBtn.textContent = `view ${COLOR_MODE_LABELS[colorMode]}`
}

updateMonitor()

function draw() {
  const now = performance.now()
  const dtSec = Math.min(0.05, (now - lastDrawTime) * 0.001)
  lastDrawTime = now

  updateGyroTiltOffset(dtSec)
  applyLiveVjMotion(dtSec)

  const writeIdx = 1 - readIdx
  const read = fbos[readIdx]
  const write = fbos[writeIdx]

  hueShift = (hueShift + params.hueRate) % 1
  const t = (now - start) * 0.001

  const tiltDeg = feedbackTiltDeg()
  const tiltRad = (tiltDeg * Math.PI) / 180
  const rgbSplitAmt = tiltRad === 0 ? 0 : Math.min(1, Math.abs(tiltDeg) / 8)

  gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo)
  gl.viewport(0, 0, write.w, write.h)
  gl.useProgram(feedbackProgram)

  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, read.tex)
  gl.uniform1i(uFeedback.prev, 0)
  gl.uniform1f(uFeedback.zoom, feedbackZoom())
  gl.uniform1f(uFeedback.tiltRad, tiltRad)
  const lookAt = feedbackLookAt()
  gl.uniform2f(uFeedback.lookAt, lookAt[0], lookAt[1])
  gl.uniform1f(uFeedback.decay, params.decay)
  gl.uniform1f(uFeedback.contrast, params.contrast)
  gl.uniform1f(uFeedback.hueShift, hueShift)
  gl.uniform1f(uFeedback.rgbSplit, params.rgbSplit)
  gl.uniform1f(uFeedback.rgbSplitAmt, rgbSplitAmt)
  gl.uniform1f(uFeedback.phosphorSplit, params.phosphorSplit)
  gl.uniform1f(uFeedback.noise, frame < 200 ? params.noise : params.noise * 0.25)
  gl.uniform1f(uFeedback.gain, params.gain)
  gl.uniform1f(uFeedback.time, t)

  gl.drawArrays(gl.TRIANGLES, 0, 3)

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, width, height)
  gl.useProgram(blitProgram)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, write.tex)
  gl.uniform1i(uBlit.tex, 0)
  gl.uniform1f(uBlit.colorMode, colorMode)
  gl.uniform1f(uBlit.destAspect, width / height)
  gl.drawArrays(gl.TRIANGLES, 0, 3)

  readIdx = writeIdx
  frame++
  runFrame++
  maybeRecoverBlackFeedbackLoop(write)

  if (monitorVisible) updateMonitor()

  requestAnimationFrame(draw)
}

requestAnimationFrame(draw)