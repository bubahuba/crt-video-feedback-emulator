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
  clearFeedbackBuffers()
}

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
monitorKeys.textContent =
  'C color · I panel · hold panel · drag ↔ tilt ↕ color'
hud.appendChild(monitorKeys)

const BG_STREAM_URL = 'https://giss.tv:667/dfm_1.mp3'
const SOUND_STORAGE_KEY = 'crt-sound-on'

const bgAudio = document.createElement('audio')
bgAudio.preload = 'none'
bgAudio.src = BG_STREAM_URL
bgAudio.setAttribute('playsinline', '')
document.body.appendChild(bgAudio)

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

const dfmLink = document.createElement('a')
dfmLink.className = 'monitor-sound-source'
dfmLink.href = 'https://dfm.nu'
dfmLink.target = '_blank'
dfmLink.rel = 'noopener noreferrer'
dfmLink.textContent = 'DFM.nu'

const soundHint = document.createElement('span')
soundHint.className = 'monitor-sound-hint'
soundHint.hidden = true
soundHint.textContent = 'click anywhere to start radio'

soundToggleLabel.append(soundLabel, soundToggle)
soundRow.append(soundToggleLabel, dfmLink, soundHint)
hud.appendChild(soundRow)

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

function updateSoundHint() {
  soundHint.hidden = !(soundToggle.checked && soundPendingPlay)
}

function attemptStreamPlay() {
  if (!soundToggle.checked) {
    updateSoundHint()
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
    .catch(() => {
      soundPendingPlay = true
      updateSoundHint()
    })
}

function attemptStreamPlayFromUserGesture() {
  if (!soundToggle.checked) return
  attemptStreamPlay()
}

bgAudio.addEventListener('playing', () => {
  soundPendingPlay = false
  updateSoundHint()
})
bgAudio.addEventListener('pause', () => {
  if (soundToggle.checked) soundPendingPlay = true
  updateSoundHint()
})
bgAudio.addEventListener('error', () => {
  soundPendingPlay = true
  updateSoundHint()
})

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
    updateSoundHint()
    return
  }
  attemptStreamPlay()
}

soundToggleLabel.addEventListener('pointerdown', (e) => e.stopPropagation())
dfmLink.addEventListener('pointerdown', (e) => e.stopPropagation())
soundToggle.addEventListener('change', () => {
  setStreamSound(soundToggle.checked)
})
soundToggle.addEventListener('click', () => {
  if (soundToggle.checked) attemptStreamPlay()
})

applyInitialSoundState()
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

let monitorVisible = true
hud.classList.add('visible')

function toggleMonitorPanel() {
  monitorVisible = !monitorVisible
  hud.classList.toggle('visible', monitorVisible)
  if (monitorVisible) updateMonitor()
}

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

function updateMonitor() {
  const focal = zoomToFocalMm(params.zoom)
  const tilt =
    params.tiltDeg === 0 ? '0.00' : params.tiltDeg.toFixed(2)
  const beams = starBeamsEstimate(params.tiltDeg)
  const beamLine =
    beams > 0 ? `\nbeams ~${beams}` : ''
  monitorStats.textContent = [
    `focal ${focal.toFixed(1)} mm`,
    `tilt ${tilt}°`,
    `pan ${params.lookAt[0].toFixed(4)}, ${params.lookAt[1].toFixed(4)}`,
  ].join('\n') + beamLine
  viewModeBtn.textContent = `view ${COLOR_MODE_LABELS[colorMode]}`
}

updateMonitor()

function draw() {
  const writeIdx = 1 - readIdx
  const read = fbos[readIdx]
  const write = fbos[writeIdx]

  hueShift = (hueShift + params.hueRate) % 1
  const t = (performance.now() - start) * 0.001

  const tiltDeg =
    Math.abs(params.tiltDeg) <= TILT_SNAP_DEG ? 0 : params.tiltDeg
  const tiltRad = (tiltDeg * Math.PI) / 180
  const rgbSplitAmt = tiltRad === 0 ? 0 : Math.min(1, Math.abs(tiltDeg) / 8)

  gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo)
  gl.viewport(0, 0, write.w, write.h)
  gl.useProgram(feedbackProgram)

  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, read.tex)
  gl.uniform1i(uFeedback.prev, 0)
  gl.uniform1f(uFeedback.zoom, params.zoom)
  gl.uniform1f(uFeedback.tiltRad, tiltRad)
  gl.uniform2f(uFeedback.lookAt, params.lookAt[0], params.lookAt[1])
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
  if (monitorVisible) updateMonitor()

  requestAnimationFrame(draw)
}

requestAnimationFrame(draw)