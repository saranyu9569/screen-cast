import { useRef, useState, type ReactNode } from 'react'
import { useElementSize } from './hooks'

// children are drawn over the slide at exactly its size (used for ink).
type Props = { url: string; page: number; children?: ReactNode }

/** A slide as the server-rendered picture, so viewers on smart TVs and old phones don't need to run pdf.js. */
export function SlideImage({ url, page, children }: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  const box = useElementSize(boxRef)
  const [natural, setNatural] = useState({ w: 0, h: 0 })
  const scale = natural.w && box.w ? Math.min(box.w / natural.w, box.h / natural.h) : 0

  return (
    <div ref={boxRef} className="slide-box">
      <div className="slide-wrap">
        <img
          src={`${url}/${page}.jpg`}
          alt={`สไลด์ ${page}`}
          onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          // Hidden until its size is known, so it never flashes at full resolution.
          style={scale ? { width: natural.w * scale, height: natural.h * scale } : { visibility: 'hidden' }}
        />
        {children}
      </div>
    </div>
  )
}
