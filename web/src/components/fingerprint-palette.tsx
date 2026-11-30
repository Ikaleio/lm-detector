import { useEffect, useRef, type ComponentProps } from 'react'
import { PALETTE_SIZE } from '@fingerpoint/shared/palette'
import { useMotionPreset } from '@/lib/motion'
import { cn } from '@/lib/utils'

type Rgb = [number, number, number]

/** Dither pixels per palette cell side; each cell holds one 4×4 Bayer tile. */
const DITHER = 4
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(value => (value + .5) / 16)
const DURATION = 1800
/** Stage lengths and held tone counts: a 1 bit sweep out of the paper, 4 and 8 tones, then the colours resolve. */
const STAGES = [{ length: .32, levels: 2 }, { length: .14, levels: 4 }, { length: .14, levels: 8 }, { length: .4, levels: 0 }]

const easeOut = (value: number) => 1 - (1 - value) ** 4

let probe: CanvasRenderingContext2D | null | undefined
/** Any computed CSS colour (oklch, color-mix results) as sRGB bytes. */
function cssRgb(value: string): Rgb {
  probe ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!probe) return [0, 0, 0]
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = '#000'
  probe.fillStyle = value
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
  return [r, g, b]
}

/** OKLab lightness, so the mono stages keep the palette's perceived values. */
function lightness(rgb: Rgb) {
  const [r, g, b] = rgb.map(value => {
    const c = value / 255
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
  })
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b)
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b)
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b)
  return .2104542553 * l + .7936177850 * m - .0040720468 * s
}

/**
 * Draws progress `t` (0–1): ordered-dither tones between ink and paper, then a blend into the cell colours.
 * The image is in device pixels; cell and dither edges fall on whole pixels at any CSS size.
 */
function paint(image: ImageData, colors: Rgb[], tones: number[], ink: Rgb, paper: Rgb, t: number) {
  const side = image.width, dots = PALETTE_SIZE * DITHER
  const paperIsLight = lightness(paper) > lightness(ink)
  const [light, dark] = paperIsLight ? [paper, ink] : [ink, paper]
  let stage = 0, local = t
  while (stage < STAGES.length - 1 && local > STAGES[stage].length) local -= STAGES[stage++].length
  local = Math.min(1, local / STAGES[stage].length)
  const { levels } = STAGES[stage]
  // The sweep starts with every cell on the paper side of the threshold and ends at the true tone.
  const bias = stage === 0 ? (paperIsLight ? 1 : -1) * (1 - easeOut(local)) : 0
  const color = stage === STAGES.length - 1 ? easeOut(local) : 0
  for (let y = 0; y < side; y++) {
    const dy = Math.floor(y * dots / side)
    for (let x = 0; x < side; x++) {
      const dx = Math.floor(x * dots / side)
      const cell = Math.floor(dy / DITHER) * PALETTE_SIZE + Math.floor(dx / DITHER), tone = tones[cell]
      const q = levels
        ? Math.min(1, Math.max(0, Math.floor(tone * (levels - 1) + BAYER[(dy % DITHER) * DITHER + dx % DITHER] + bias) / (levels - 1)))
        : tone
      const offset = (y * side + x) * 4
      for (let c = 0; c < 3; c++) {
        const mono = dark[c] + (light[c] - dark[c]) * q
        image.data[offset + c] = Math.round(mono + (colors[cell][c] - mono) * color)
      }
      image.data[offset + 3] = 255
    }
  }
}

type FingerprintPaletteProps = Omit<ComponentProps<'canvas'>, 'children' | 'width' | 'height'> & {
  /** Hex colours from `paletteCells`, row by row. */
  cells: string[]
  /** Accessible name of the picture. */
  label: string
}

/**
 * The fingerprint palette, revealed once through an ordered dither when it first comes into view.
 * Ink is the canvas's `color` and paper its `background-color`; give it the surface's token classes.
 * The host sets the square's size; any CSS size works because the canvas draws in device pixels.
 */
export function FingerprintPalette({ cells, label, className, ...props }: FingerprintPaletteProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  const { reduced } = useMotionPreset()
  const key = cells.join('')
  useEffect(() => {
    const canvas = ref.current!, context = canvas.getContext('2d')
    if (!context) return
    const colors = cells.map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as Rgb)
    const values = colors.map(lightness), low = Math.min(...values), range = Math.max(Math.max(...values) - low, 1e-6)
    const tones = values.map(value => (value - low) / range)
    const style = getComputedStyle(canvas), ink = cssRgb(style.color), paper = cssRgb(style.backgroundColor)
    let image: ImageData | null = null, t = reduced ? 1 : 0, frame = 0, start = 0
    const draw = () => {
      const side = Math.round(canvas.getBoundingClientRect().width * devicePixelRatio)
      if (!side) return
      if (image?.width !== side) {
        canvas.width = canvas.height = side
        image = context.createImageData(side, side)
      }
      paint(image, colors, tones, ink, paper, t)
      context.putImageData(image, 0, 0)
    }
    // A resize redraws the current frame; the reveal itself plays once.
    const resize = new ResizeObserver(draw)
    resize.observe(canvas)
    const tick = (now: number) => {
      start ||= now
      t = Math.min(1, (now - start) / DURATION)
      draw()
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    const visible = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      visible.disconnect()
      frame = requestAnimationFrame(tick)
    }, { threshold: .5 })
    if (!reduced) visible.observe(canvas)
    return () => {
      resize.disconnect()
      visible.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [key, reduced])
  return (
    <canvas ref={ref} role="img" aria-label={label}
      className={cn('block shrink-0 rounded-[var(--radius-badge)] text-foreground', className)} {...props} />
  )
}
