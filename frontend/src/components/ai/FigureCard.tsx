import { useId, useLayoutEffect, useRef, useState } from 'react';
import { layoutFigure, type FigurePrim, type FigureSpec } from '@/lib/figure';

// Asistanın çizdiği grafik / geometri şekli. Tarif backend'de doğrulanır; burada lib/figure.ts ile piksel
// parçalarına çevrilip SVG olarak çizilir (mobilde aynı parçaları react-native-svg çizer).
export default function FigureCard({ figure }: { figure: FigureSpec }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const clipId = `fig${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

  // Kartın genişliği ölçülür; şekil o genişliğe göre yeniden yerleşir (ekran döndürme / pencere boyutu).
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(560, Math.round(el.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layout = width ? layoutFigure(figure, width) : null;
  const clipped = layout?.prims.filter((p) => p.k !== 'text' && p.clip) ?? [];
  const rest = layout?.prims.filter((p) => p.k === 'text' || !p.clip) ?? [];

  return (
    <figure className="mt-3 w-full max-w-[592px] rounded-xl border border-gray-200 bg-white p-4">
      {figure.title && <figcaption className="mb-2 text-sm font-semibold text-gray-800">{figure.title}</figcaption>}
      <div ref={boxRef} className="w-full">
        {layout && (
          <svg
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            role="img"
            aria-label={figure.title ?? (figure.kind === 'graph' ? 'Function graph' : 'Geometry figure')}
            className="block max-w-full"
            fontFamily="inherit"
          >
            <defs>
              <clipPath id={clipId}>
                <rect x={0} y={0} width={layout.width} height={layout.height} />
              </clipPath>
            </defs>
            {rest.filter((p) => p.k !== 'text').map((p, i) => <Prim key={`b${i}`} p={p} />)}
            <g clipPath={`url(#${clipId})`}>
              {clipped.map((p, i) => <Prim key={`c${i}`} p={p} />)}
            </g>
            {rest.filter((p) => p.k === 'text').map((p, i) => <Prim key={`t${i}`} p={p} />)}
          </svg>
        )}
      </div>
    </figure>
  );
}

function Prim({ p }: { p: FigurePrim }) {
  const dash = 'dashed' in p && p.dashed ? '6 4' : undefined;
  switch (p.k) {
    case 'line':
      return <line x1={p.x1} y1={p.y1} x2={p.x2} y2={p.y2} stroke={p.color} strokeWidth={p.width} strokeDasharray={dash} strokeLinecap="round" />;
    case 'path':
      return <path d={p.d} stroke={p.color} strokeWidth={p.width} fill={p.fill ?? 'none'} strokeDasharray={dash} strokeLinejoin="round" strokeLinecap="round" />;
    case 'circle':
      return <circle cx={p.cx} cy={p.cy} r={p.r} stroke={p.color} strokeWidth={p.width} fill={p.fill ?? 'none'} />;
    case 'ellipse':
      return <ellipse cx={p.cx} cy={p.cy} rx={p.rx} ry={p.ry} stroke={p.color} strokeWidth={p.width} fill={p.fill ?? 'none'} />;
    case 'text':
      return (
        <text
          x={p.x}
          y={p.y}
          fill={p.color}
          fontSize={p.size}
          fontWeight={p.bold ? 600 : 400}
          textAnchor={p.anchor}
          stroke="#ffffff"
          strokeWidth={3}
          paintOrder="stroke"
        >
          {p.text}
        </text>
      );
  }
}
