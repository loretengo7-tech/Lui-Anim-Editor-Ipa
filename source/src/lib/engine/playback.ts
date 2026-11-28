/**
 * ANIME STUDIO — Playback Engine
 *
 * Coordinates the compositor, media elements and audio graph:
 *  - Realtime playback (constant-speed clips play natively with drift correction)
 *  - Seek-based playback for time-remapped / extreme-speed clips
 *  - Frame-accurate stepping and scrubbing
 *  - Time subscription for UI (playhead, timecode) without re-render storms
 */
import { ofxPending, ofxPrepare } from './ofx'
import type { ProjectDoc, VideoClip } from './types'
import { projectDuration } from './types'
import { Compositor, setCompositorFps } from './compositor'
import { clipSourceTime, clipAverageSpeed } from './speed'
import { audioEngine } from './audio'
import { mediaManager, mediaTime } from '../media/mediaManager'
import { flattenForMedia } from './precomp'

export interface PlaybackState {
  playing: boolean
  time: number
  rate: number
  loop: boolean
  inPoint: number | null
  outPoint: number | null
}

type Listener = (time: number) => void

class PlaybackEngine {
  compositor = new Compositor()
  doc: ProjectDoc | null = null
  state: PlaybackState = { playing: false, time: 0, rate: 1, loop: false, inPoint: null, outPoint: null }
  muted = false
  // phones/tablets start at Quarter: the GPU and decoder budget there is far smaller
  previewQuality: 'quarter' | 'half' | 'full' =
    isMobilePreview() ? 'quarter' : 'half'
  compareMode = false
  private listeners = new Set<Listener>()
  private rafId = 0
  private lastFrameTime = 0
  private seekInFlight = new Set<HTMLVideoElement>()
  private activeVideos = new Set<HTMLVideoElement>()
  private nativeVideos = new Set<HTMLVideoElement>()
  private nativePreviewHost: HTMLDivElement | null = null
  private nativePreviewVideo: HTMLVideoElement | null = null
  private rNativeClip: VideoClip | null = null
  private ramPlayback = false
  private bufferingSince: number | null = null
  private statsFrames = 0
  private statsStart = 0
  private lastTrim = 0
  fps = 30
  /**
   * While true the preview loop does NOTHING (no seeks, no play(), no render).
   * The export engines share the same <video> elements as the preview; if the
   * preview keeps seeking them back to the playhead, export frames randomly
   * show the wrong source time (micro-shake), seeks never settle (freeze) and
   * readyState drops mid-seek (black frames).
   */
  suspended = false

  setSuspended(v: boolean) {
    this.suspended = v
    if (v) {
      this.pause()
      this.showNativeVideo(null)
    } else {
      this.lastFrameTime = 0
    }
  }

  get currentTime(): number {
    return this.state.time
  }

  setDoc(doc: ProjectDoc | null) {
    const old = this.doc
    this.doc = doc
    if (doc) {
      this.fps = doc.composition.fps
      setCompositorFps(doc.composition.fps)
    }
    if (old && doc && old.id !== doc.id) {
      // project switch: release all media elements
      this.showNativeVideo(null)
      mediaManager.dispose()
      this.compositor.disposeAllTextures()
    }
    if (!doc) this.showNativeVideo(null)
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit() {
    for (const fn of this.listeners) fn(this.state.time)
  }

  /**
   * Like subscribe(), but while playing the callback runs at most every `ms`.
   * Use it for React state (inspector values, timecode, transport): re-rendering
   * big React trees 60x/s is what made the whole UI (and the preview) lag.
   */
  subscribeThrottled(fn: Listener, ms = 100): () => void {
    let last = 0
    return this.subscribe(t => {
      const n = now0()
      if (this.state.playing && n - last < ms) return
      last = n
      fn(t)
    })
  }

  // idle-render / emit gating (see tick)
  private rDoc: ProjectDoc | null = null
  private rTime = NaN
  private rPlaying = false
  private rSources = -1
  private rCompare = false
  private rW = 0
  private rH = 0
  private rLast = 0
  private rFrame = -1
  private rChanged = 0
  private eTime = NaN
  private ePlaying = false
  private eLast = 0

  attach(canvas: HTMLCanvasElement) {
    this.compositor.attach(canvas)
    this.rDoc = null
    this.ensureLoop()
  }

  attachNativePreview(host: HTMLDivElement | null) {
    this.showNativeVideo(null)
    this.nativePreviewHost = isMobilePreview() ? host : null
    this.rDoc = null
  }

  private showNativeVideo(video: HTMLVideoElement | null) {
    const host = this.nativePreviewHost
    if (!host) return
    if (video !== this.nativePreviewVideo) {
      this.nativePreviewVideo?.remove()
      this.nativePreviewVideo = video
      host.style.visibility = 'hidden'
      if (video) {
        Object.assign(video.style, { display: 'block', width: '100%', height: '100%', objectFit: 'contain' })
        video.setAttribute('aria-hidden', 'true')
        host.append(video)
      }
    }
    if (video && video.readyState >= 2 && !video.seeking) {
      if (host.style.visibility !== 'visible') host.style.visibility = 'visible'
    }
  }

  private nativeTimelineTime(doc: ProjectDoc): number | undefined {
    const video = this.nativePreviewVideo
    const clip = this.rNativeClip
    const time = this.state.time
    // Scrubs, edits and source swaps must drive the decoder from the timeline.
    // Between them, the playing video drives the clock so loading a frame
    // does not create drift corrections in the middle of the shot.
    if (!video || !clip || video.error || video.paused || video.seeking || video.readyState < 1 ||
        doc !== this.rDoc || this.eTime !== time || mediaManager.revision !== this.rSources) return
    return Math.max(time, clip.start + (video.currentTime - clip.inPoint) / clipAverageSpeed(clip))
  }

  private renderScaleForQuality(): number {
    if (!this.doc) return 0.5
    const q = this.previewQuality
    const maxDim = q === 'quarter' ? 480 : q === 'half' ? 960 : 1920
    const srcMax = Math.max(this.doc.composition.width, this.doc.composition.height)
    return Math.min(1, maxDim / srcMax)
  }

  syncCanvasSize(canvas: HTMLCanvasElement) {
    if (!this.doc) return
    const scale = this.renderScaleForQuality()
    const w = Math.max(2, Math.round(this.doc.composition.width * scale))
    const h = Math.max(2, Math.round(this.doc.composition.height * scale))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
      this.compositor.resize()
    }
  }

  private ensureLoop() {
    if (this.rafId) return
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick)
      const dt = this.lastFrameTime ? (now - this.lastFrameTime) / 1000 : 0
      this.lastFrameTime = now
      this.tick(dt)
    }
    this.rafId = requestAnimationFrame(tick)
  }

  private tick(dt: number) {
    if (this.suspended) return
    const doc = this.doc
    if (!doc) return
    const canvas = (this.compositor as unknown as { canvas: HTMLCanvasElement | null }).canvas
    if (!canvas) return
    this.syncCanvasSize(canvas)

    const nowT = now0()
    const mediaDoc = flattenForMedia(doc)
    const fps = Math.max(1, doc.composition.fps)
    const currentFrame = Math.floor(this.state.time * fps + 1e-6)
    let jumped = this.state.time !== this.eTime
    this.validateCache(doc, canvas)
    // Give active decoders a chance to open or seek before moving the clock
    // away from the requested frame. A broken source must not stall the editor.
    const waiting = this.state.playing && !this.cache.has(currentFrame) &&
      [...this.nativeVideos].some(el => !el.error && el.dataset.playBlocked !== '1' && (el.seeking || el.readyState < 2))
    if (waiting) this.bufferingSince ??= nowT
    else this.bufferingSince = null
    if (this.state.playing && (this.bufferingSince === null || nowT - this.bufferingSince > 800)) {
      const next = this.nativeTimelineTime(doc) ?? this.state.time + dt * this.state.rate
      const end = this.state.outPoint ?? projectDuration(doc)
      const start = this.state.inPoint ?? 0
      if (next >= end) {
        if (this.state.loop) {
          this.state.time = start
          jumped = true
        } else {
          this.state.time = end
          this.pause()
        }
      } else {
        this.state.time = Math.max(start, next)
      }
    }

    const { playing, time, rate } = this.state
    const nativeClip = this.nativePreviewHost && !this.ramPlayback &&
        !this.compositor.compLutEnabled && !mediaManager.synthesisHook
      ? nativePreviewClip(doc, time, rate)
      : null
    const compFrame = Math.floor(time * fps + 1e-6)
    const newFrame = compFrame !== this.rFrame
    const dirty = (jumped && nativeClip !== null) || (playing ? newFrame : time !== this.rTime) ||
      playing !== this.rPlaying || doc !== this.rDoc || nativeClip !== this.rNativeClip ||
      this.compareMode !== this.rCompare || mediaManager.revision !== this.rSources ||
      canvas.width !== this.rW || canvas.height !== this.rH
    if (dirty) this.rChanged = nowT
    const cached = this.cache.get(compFrame)
    const settling = !playing && (nowT - this.rChanged < 600 || this.seekInFlight.size > 0)
    if (dirty || settling || (waiting && nowT - this.rLast > 50) || nowT - this.rLast > 250) {
      const previousClip = this.rNativeClip
      this.rLast = nowT
      this.rFrame = compFrame
      this.rDoc = doc
      this.rTime = time
      this.rPlaying = playing
      this.rNativeClip = nativeClip
      this.rCompare = this.compareMode
      this.rSources = mediaManager.revision
      this.rW = canvas.width
      this.rH = canvas.height
      // Wire the audio graph before starting its video elements. Unmuting an
      // already-running muted video outside a user gesture can pause it on iOS.
      audioEngine.sync(mediaDoc, time, playing, this.muted, rate)
      const decoder = nativeClip ? mediaManager.getElement(nativeClip) : null
      const native = decoder && !decoder.error ? decoder : null
      if (playing && jumped && nativeClip && native && native.readyState >= 1) {
        // Even a short loop or a small jump needs a seek, not drift correction.
        void mediaManager.seek(native, clipSourceTime(nativeClip, time - nativeClip.start), { tolerance: 0.02 })
      }
      const clock = native === this.nativePreviewVideo && nativeClip && previousClip &&
        nativeClip.start === previousClip.start && nativeClip.inPoint === previousClip.inPoint &&
        nativeClip.speed === previousClip.speed ? native : null
      this.driveMedia(mediaDoc, time, playing, false, clock)
      this.showNativeVideo(native)
      if (native) {
        if (this.showingCache) this.leaveCachedMode()
      } else if (cached) {
        if (newFrame || !this.showingCache) {
          if (!this.showingCache) this.enterCachedMode()
          this.drawCached(cached)
        }
      } else if (!waiting || nowT - (this.bufferingSince ?? nowT) > 800) {
        if (this.showingCache) this.leaveCachedMode()
        this.compositor.render(doc, mediaManager, { time, bypassEffects: this.compareMode })
        // A canvas readback on every live frame is expensive on mobile.
        // The RAM button still prepares frames explicitly on either layout.
        if (this.cacheEnabled && !(playing && isMobilePreview()) && this.seekInFlight.size === 0 &&
            !ofxPending() && this.mediaSettled(doc, time) && (playing || nowT - this.rChanged > 300)) {
          this.captureFrame(compFrame, canvas)
        }
      }
      if (newFrame && playing && (!waiting || cached)) this.statsFrames++
    }
    // mobile memory guard: every ~2s release GPU textures of clips far from the playhead
    const nowMs = now0()
    if (nowMs - this.lastTrim > 2000) {
      this.lastTrim = nowMs
      const active = new Set<string>()
      for (const c of doc.clips) {
        if (this.state.time >= c.start - 3 && this.state.time <= c.start + c.duration + 3) active.add(c.id)
      }
      this.compositor.trimUnusedTextures(active)
    }
    if (now0() - this.statsStart > 1000) {
      this.fpsMeasured = Math.round((this.statsFrames * 1000) / (now0() - this.statsStart))
      this.statsFrames = 0
      this.statsStart = now0()
    }
    // only notify when something observable changed (was: every frame, even idle)
    if (this.state.playing || this.state.time !== this.eTime || this.state.playing !== this.ePlaying || now0() - this.eLast > 500) {
      this.eTime = this.state.time
      this.ePlaying = this.state.playing
      this.eLast = now0()
      this.emit()
    }
  }

  fpsMeasured = 0

  // ================= RAM preview (frame cache) =================
  /** comp frame index → rendered frame at preview resolution */
  private cache = new Map<number, HTMLCanvasElement>()
  private cacheDoc: ProjectDoc | null = null
  private cacheSig = ''
  private cacheBytes = 0
  private pending = new Set<number>()
  cacheEnabled = true
  private overlay: HTMLCanvasElement | null = null
  private showingCache = false
  private cacheEvtT = 0
  ramBuilding = false

  /** Budget: AE stops caching when RAM is full. iOS Safari kills tabs early. */
  get cacheBudget(): number {
    const nav = (typeof navigator !== 'undefined' ? navigator : {}) as Navigator & { deviceMemory?: number }
    if (isMobilePreview()) return 64 * 1024 * 1024
    // desktop app (Electron): no tab memory cap → let the RAM preview hold minutes of frames
    if (typeof window !== 'undefined' && (window as unknown as { animeStudioDesktop?: unknown }).animeStudioDesktop) return 3072 * 1024 * 1024
    const gb = nav.deviceMemory ?? 4
    return Math.min(2048, Math.max(256, gb * 160)) * 1024 * 1024
  }

  attachCacheOverlay(cv: HTMLCanvasElement | null) {
    this.overlay = cv
    if (cv) cv.style.visibility = 'hidden'
    this.showingCache = false
  }

  private enterCachedMode() {
    this.showingCache = true
    if (this.overlay) this.overlay.style.visibility = 'visible'
    // FIX (flicker + choppy audio): the media elements used to be PAUSED here.
    // With passive caching, cached and live frames alternate during playback:
    // every live frame then found its element paused and out of position →
    // seek → readyState < 2 → black frame, and the audio (which comes out of
    // the same elements) was cut on every switch. Elements keep running now;
    // the cache only skips the GPU compositing work.
  }
  private leaveCachedMode() {
    this.showingCache = false
    if (this.overlay) this.overlay.style.visibility = 'hidden'
  }
  private drawCached(bmp: HTMLCanvasElement) {
    const ov = this.overlay
    if (!ov) return
    if (ov.width !== bmp.width || ov.height !== bmp.height) { ov.width = bmp.width; ov.height = bmp.height }
    const ctx = ov.getContext('2d')
    ctx?.drawImage(bmp, 0, 0)
  }

  private validateCache(doc: ProjectDoc, canvas: HTMLCanvasElement) {
    const sig = `${canvas.width}x${canvas.height}|${this.compareMode ? 1 : 0}|${mediaManager.revision}`
    if (doc !== this.cacheDoc || sig !== this.cacheSig) {
      // any edit invalidates (whole-comp granularity keeps this simple and correct)
      if (this.cacheDoc && (this.cache.size || this.pending.size)) this.clearCache()
      this.cacheDoc = doc
      this.cacheSig = sig
    }
  }

  clearCache() {
    for (const frame of this.cache.values()) frame.width = frame.height = 0
    this.cache.clear()
    this.pending.clear()
    this.cacheBytes = 0
    if (this.showingCache) this.leaveCachedMode()
    this.notifyCache(true)
  }

  private mediaSettled(doc: ProjectDoc, t: number): boolean {
    const md = flattenForMedia(doc)
    for (const c of md.clips) {
      if (c.kind !== 'video' || t < c.start || t >= c.start + c.duration) continue
      const el = mediaManager.peekElement(c as VideoClip)
      if (!el || el.readyState < 2 || el.seeking) return false
    }
    return true
  }

  /** Phones keep smaller cache frames: more seconds fit in Safari's memory limit. */
  private get cacheMaxDim(): number {
    return isMobilePreview() ? 480 : 4096
  }

  private captureFrame(frame: number, canvas: HTMLCanvasElement) {
    if (this.cache.has(frame) || this.pending.has(frame)) return true
    const k = Math.min(1, this.cacheMaxDim / Math.max(canvas.width, canvas.height))
    const w = Math.max(2, Math.round(canvas.width * k)), h = Math.max(2, Math.round(canvas.height * k))
    const bytes = w * h * 4
    if (this.cacheBytes + bytes > this.cacheBudget) return false
    // Synchronous copy right after render: works on every engine. (createImageBitmap
    // of a WebGL canvas is unreliable on iOS Safari — the cached frames came out blank.)
    const c = document.createElement('canvas')
    c.width = w; c.height = h
    const ctx = c.getContext('2d', { alpha: false })
    if (!ctx) return false
    try { ctx.drawImage(canvas, 0, 0, w, h) } catch { return false }
    this.cache.set(frame, c)
    this.cacheBytes += bytes
    this.notifyCache()
    return true
  }

  private notifyCache(force = false) {
    const n = now0()
    if (!force && n - this.cacheEvtT < 200) return
    this.cacheEvtT = n
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('as-cache'))
  }

  /** Cached frames as merged [start, end) ranges in seconds (green bar). */
  cacheRanges(): [number, number][] {
    const fps = Math.max(1, this.doc?.composition.fps ?? 30)
    const fr = [...this.cache.keys()].sort((a, b) => a - b)
    const out: [number, number][] = []
    for (const f of fr) {
      const last = out[out.length - 1]
      if (last && Math.abs(last[1] - f / fps) < 1e-6) last[1] = (f + 1) / fps
      else out.push([f / fps, (f + 1) / fps])
    }
    return out
  }

  get cacheStats() { return { frames: this.cache.size, mb: Math.round(this.cacheBytes / 1048576), budgetMb: Math.round(this.cacheBudget / 1048576) } }

  /**
   * RAM Preview (Numpad 0): render every frame of the work area frame-accurately
   * into the cache, then play it back in real time from RAM, looping.
   */
  async ramPreview(onProgress?: (p: number) => void): Promise<void> {
    const doc = this.doc
    const canvas = (this.compositor as unknown as { canvas: HTMLCanvasElement | null }).canvas
    if (!doc || !canvas || this.ramBuilding) return
    void audioEngine.unlock()
    this.pause()
    this.syncCanvasSize(canvas)
    this.validateCache(doc, canvas)
    const fps = Math.max(1, doc.composition.fps)
    const start = this.state.inPoint ?? 0
    const end = this.state.outPoint ?? projectDuration(doc)
    const f0 = Math.floor(start * fps + 1e-6), f1 = Math.max(f0 + 1, Math.ceil(end * fps - 1e-6))
    this.ramBuilding = true
    this.suspended = true
    this.showNativeVideo(null)
    if (this.showingCache) this.leaveCachedMode()
    try {
      for (let f = f0; f < f1; f++) {
        if (!this.ramBuilding || this.doc !== doc) break
        if (this.cache.has(f)) continue
        const t = f / fps
        // frame-accurate seeks of every active video (incl. inside pre-comps)
        const md = flattenForMedia(doc)
        const seeks: Promise<unknown>[] = []
        for (const c of md.clips) {
          if (c.kind !== 'video' || t < c.start || t >= c.start + c.duration) continue
          const el = mediaManager.getElement(c as VideoClip)
          if (!el) continue
          if (!el.paused) el.pause()
          seeks.push(mediaManager.seek(el, clipSourceTime(c as VideoClip, t - c.start), { exact: true, capMs: 1500 }))
        }
        await Promise.all(seeks)
        if (!this.compareMode) await ofxPrepare(doc, t, mediaManager)
        this.state.time = t
        this.compositor.render(doc, mediaManager, { time: t, bypassEffects: this.compareMode })
        if (!this.captureFrame(f, canvas)) break
        this.emit()
        onProgress?.((f - f0 + 1) / (f1 - f0))
        window.dispatchEvent(new CustomEvent('as-ramprogress', { detail: (f - f0 + 1) / (f1 - f0) }))
        if ((f - f0) % 4 === 0) await new Promise(r => setTimeout(r, 0))
      }
      // wait for the last bitmaps
      for (let i = 0; i < 50 && this.pending.size; i++) await new Promise(r => setTimeout(r, 10))
    } finally {
      this.suspended = false
      this.lastFrameTime = 0
    }
    window.dispatchEvent(new CustomEvent('as-ramprogress', { detail: -1 }))
    if (!this.ramBuilding) return // cancelled
    this.ramBuilding = false
    this.notifyCache(true)
    this.state.time = start
    this.state.loop = true
    window.dispatchEvent(new Event('as-loop'))
    this.play()
    this.ramPlayback = true
  }

  cancelRamPreview() { this.ramBuilding = false }

  /** Public so the realtime export can drive the shared video elements itself. */
  driveMedia(doc: ProjectDoc, time: number, playing: boolean, gesture = false, clock: HTMLVideoElement | null = null) {
    const tracks = new Set(doc.tracks.filter(track => track.kind === 'video' && track.visible).map(track => track.id))
    const active = new Set<HTMLVideoElement>()
    const native = new Set<HTMLVideoElement>()
    for (const clip of doc.clips) {
      if (clip.kind !== 'video' || !tracks.has(clip.trackId) || time < clip.start || time >= clip.start + clip.duration) continue
      const el = mediaManager.getElement(clip)
      if (!el || el.error || active.has(el)) continue
      active.add(el)
      if (gesture) delete el.dataset.playBlocked
      const sourceTime = clipSourceTime(clip, time - clip.start)
      const rate = clipAverageSpeed(clip) * this.state.rate
      const nativeRate = !clip.timeRemap && !clip.reverse && rate >= 0.25 && rate <= 4
      if (playing && nativeRate && el.dataset.playBlocked !== '1') {
        native.add(el)
        if (el === clock && !el.paused) {
          // This decoder already drives the timeline. Re-seeking it to a
          // predicted time would flush frames and cut audio while it catches up.
          if (Math.abs(el.playbackRate - rate) > 0.004) { try { el.playbackRate = rate } catch { } }
        } else {
          void mediaManager.playAt(el, sourceTime, rate)
        }
      } else {
        mediaManager.pause(el)
        const target = mediaTime(el, sourceTime)
        const tolerance = playing ? 0.12 : Math.min(0.02, 0.45 / this.fps)
        if (el.readyState >= 1 && !el.seeking && !this.seekInFlight.has(el) && Math.abs(el.currentTime - target) > tolerance) {
          this.seekInFlight.add(el)
          void mediaManager.seek(el, target, { tolerance }).finally(() => this.seekInFlight.delete(el))
        }
      }
    }
    for (const el of this.activeVideos) if (!active.has(el)) mediaManager.pause(el)
    this.activeVideos = active
    this.nativeVideos = native
  }

  // ---- public controls ----

  play() {
    const doc = this.doc
    if (!doc || this.suspended) return
    const start = this.state.inPoint ?? 0
    const end = this.state.outPoint ?? projectDuration(doc)
    if (this.state.time >= end || this.state.time < start) this.state.time = start
    this.state.playing = true
    this.lastFrameTime = 0
    this.bufferingSince = null
    // Keep the first native play() and Web Audio resume() in the tap handler.
    void audioEngine.unlock()
    const mediaDoc = flattenForMedia(doc)
    audioEngine.sync(mediaDoc, this.state.time, true, this.muted, this.state.rate, true)
    this.driveMedia(mediaDoc, this.state.time, true, true)
    this.emit()
  }

  pause() {
    this.state.playing = false
    this.ramPlayback = false
    this.bufferingSince = null
    audioEngine.stopAll()
    mediaManager.pauseAll()
    this.nativeVideos.clear()
    this.emit()
  }

  toggle() {
    if (this.ramBuilding) { this.cancelRamPreview(); return }
    if (this.state.playing) this.pause(); else this.play()
  }

  seek(time: number) {
    const doc = this.doc
    if (!doc) return
    this.bufferingSince = null
    this.state.time = Math.max(0, Math.min(projectDuration(doc), time))
    this.emit()
  }

  stepFrame(frames: number) {
    const fps = this.doc?.composition.fps ?? 30
    this.pause()
    this.seek(this.state.time + frames / fps)
  }

  goToStart() {
    this.seek(this.state.inPoint ?? 0)
  }

  goToEnd() {
    const doc = this.doc
    if (!doc) return
    this.seek(this.state.outPoint ?? projectDuration(doc))
  }

  setRate(rate: number) {
    this.state.rate = Math.min(4, Math.max(0.1, rate))
  }

  setQuality(q: 'quarter' | 'half' | 'full') {
    this.previewQuality = q
    const canvas = (this.compositor as unknown as { canvas: HTMLCanvasElement | null }).canvas
    if (canvas && this.doc) {
      this.syncCanvasSize(canvas)
      this.compositor.resize()
    }
  }

  toggleCompare(): boolean {
    this.compareMode = !this.compareMode
    return this.compareMode
  }

  setLoop(loop: boolean) {
    this.state.loop = loop
  }

  toggleMute(): boolean {
    this.muted = !this.muted
    if (!this.muted) void audioEngine.unlock()
    if (this.doc && this.state.playing && !this.suspended) {
      const mediaDoc = flattenForMedia(this.doc)
      audioEngine.sync(mediaDoc, this.state.time, true, this.muted, this.state.rate, true)
      if (!this.muted) this.driveMedia(mediaDoc, this.state.time, true, true)
    }
    this.rDoc = null
    return this.muted
  }

  dispose() {
    if (this.rafId) cancelAnimationFrame(this.rafId)
    this.rafId = 0
    this.showNativeVideo(null)
    audioEngine.dispose()
    mediaManager.dispose()
    this.compositor.disposeAllTextures()
  }
}

/** Only use direct video when the compositor would draw the same fitted frame. */
function nativePreviewClip(doc: ProjectDoc, time: number, rate: number): VideoClip | null {
  if (doc.clips.some(c => c.solo && !c.hidden && c.kind !== 'audio')) return null
  let video: VideoClip | null = null
  for (const clip of doc.clips) {
    if (clip.hidden || time < clip.start - 1e-6 || time >= clip.start + clip.duration - 1e-6) continue
    if (!doc.tracks.some(t => t.id === clip.trackId && t.visible && t.kind !== 'audio')) continue
    if (video || clip.kind !== 'video') return null
    video = clip
  }
  if (!video) return null
  const speed = clipAverageSpeed(video) * rate
  if (video.timeRemap || video.reverse || speed < 0.25 || speed > 4 ||
      video.blendMode !== 'normal' || video.mask || video.trackMatte || video.parentId ||
      video.threeD || video.motionBlur || video.effects.some(e => e.enabled) ||
      video.keyframes.length || Object.keys(video.expressions ?? {}).length ||
      video.x !== 0 || video.y !== 0 || video.scale !== 1 || video.rotation !== 0 ||
      video.anchorX !== 0 || video.anchorY !== 0 || video.opacity !== 1) return null
  return video
}

function isMobilePreview(): boolean {
  return typeof navigator !== 'undefined' && (
    /iP(hone|ad|od)|Android/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent)) ||
    (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches)
  )
}

function now0(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export const playbackEngine = new PlaybackEngine()
