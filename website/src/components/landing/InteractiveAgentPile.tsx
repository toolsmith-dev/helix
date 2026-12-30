import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { ACP_AGENT_CATALOG, type AcpAgentProfile } from '../../lib/landing';
import {
  createPileBody,
  stepAgentPilePhysics,
  triggerTilePop,
  type PileBody,
  type PilePointer,
} from '../../lib/agentPilePhysics';
import { withBase } from '../../lib/media';

interface PileLayoutSpec {
  agent: AcpAgentProfile;
  homeX: number;
  homeY: number;
  size: number;
  rot: number;
}

const STAGE_WIDTH = 480;
const STAGE_HEIGHT = 248;

function catalogAgent(id: string): AcpAgentProfile {
  const agent = ACP_AGENT_CATALOG.find((item) => item.id === id);
  if (!agent) {
    throw new Error(`Unknown ACP agent catalog id: ${id}`);
  }
  return agent;
}

const PILE_SPECS: readonly PileLayoutSpec[] = [
  { agent: catalogAgent('claude-code'), homeX: 62, homeY: 192, size: 86, rot: -11 },
  { agent: catalogAgent('codex'), homeX: 152, homeY: 196, size: 78, rot: 7 },
  { agent: catalogAgent('antigravity'), homeX: 244, homeY: 188, size: 90, rot: -6 },
  { agent: catalogAgent('gemini-cli'), homeX: 336, homeY: 194, size: 80, rot: 11 },
  { agent: catalogAgent('devin-cloud'), homeX: 422, homeY: 190, size: 82, rot: -12 },
  { agent: catalogAgent('opencode'), homeX: 108, homeY: 108, size: 72, rot: 13 },
  { agent: catalogAgent('hermes'), homeX: 294, homeY: 104, size: 74, rot: -8 },
  { agent: catalogAgent('deepseek'), homeX: 386, homeY: 110, size: 68, rot: 14 },
];

export function InteractiveAgentPile() {
  const stageRef = useRef<HTMLDivElement>(null);
  const tileRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const bodiesRef = useRef<PileBody[]>(
    PILE_SPECS.map((s) => createPileBody(s.agent.id, s.homeX, s.homeY, s.size, s.rot))
  );
  const pointerRef = useRef<PilePointer>({
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    draggingId: null,
  });
  const lastPointerTimeRef = useRef<number>(0);
  const draggedDistanceRef = useRef<number>(0);
  const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rafRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);

  const [activeAgent, setActiveAgent] = useState<AcpAgentProfile | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);

  const applyTransforms = useCallback(() => {
    const bodies = bodiesRef.current;
    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i];
      const el = tileRefs.current[i];
      if (!el) continue;
      const spec = PILE_SPECS[i];
      const isDragged = pointerRef.current.draggingId === body.id;
      const scale = isDragged ? 1.12 : 1 + body.glow * 0.08;
      const tx = body.x - body.size / 2;
      const ty = body.y - body.size / 2;
      el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${body.angle.toFixed(4)}rad) scale(${scale.toFixed(3)})`;
      el.style.zIndex = isDragged ? '35' : body.glow > 0.2 ? '25' : String(10 + i);
      el.style.borderColor =
        body.glow > 0.08 ? `${spec.agent.color}cc` : `${spec.agent.color}48`;
      el.style.boxShadow =
        body.glow > 0.08
          ? `0 20px 44px -10px rgba(0,0,0,0.92), 0 0 ${Math.round(24 + body.glow * 26)}px ${spec.agent.color}66`
          : `0 16px 36px -12px rgba(0,0,0,0.9), 0 0 22px ${spec.agent.color}22`;
    }
  }, []);

  const wakeLoop = useCallback(() => {
    if (reducedMotionRef.current || rafRef.current) return;
    lastFrameTimeRef.current = performance.now();

    const step = (now: number) => {
      const dt = (now - lastFrameTimeRef.current) / 1000;
      lastFrameTimeRef.current = now;

      // Decay cursor velocity gently if mouse pauses inside the stage
      if (now - lastPointerTimeRef.current > 48) {
        pointerRef.current.vx *= 0.72;
        pointerRef.current.vy *= 0.72;
      }

      const keepRunning = stepAgentPilePhysics(
        bodiesRef.current,
        pointerRef.current,
        { width: STAGE_WIDTH, height: STAGE_HEIGHT },
        dt
      );
      applyTransforms();

      if (keepRunning) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = 0;
      }
    };

    rafRef.current = requestAnimationFrame(step);
  }, [applyTransforms]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    reducedMotionRef.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    applyTransforms();
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [applyTransforms]);

  const toLocalCoords = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * STAGE_WIDTH,
      y: ((clientY - rect.top) / rect.height) * STAGE_HEIGHT,
    };
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = toLocalCoords(e.clientX, e.clientY);
    if (!pt) return;
    const now = performance.now();
    const dt = Math.max(0.008, (now - (lastPointerTimeRef.current || now - 16)) / 1000);
    const prev = pointerRef.current;

    if (prev.active) {
      prev.vx = (pt.x - prev.x) / dt;
      prev.vy = (pt.y - prev.y) / dt;
    } else {
      prev.vx = 0;
      prev.vy = 0;
    }
    prev.active = true;
    prev.x = pt.x;
    prev.y = pt.y;
    if (prev.draggingId !== null) {
      draggedDistanceRef.current = Math.hypot(
        pt.x - dragStartRef.current.x,
        pt.y - dragStartRef.current.y
      );
    }
    lastPointerTimeRef.current = now;

    if (!hasInteracted) setHasInteracted(true);
    wakeLoop();
  };

  const handleStagePointerLeave = () => {
    pointerRef.current.active = false;
    pointerRef.current.vx = 0;
    pointerRef.current.vy = 0;
    pointerRef.current.draggingId = null;
    setActiveAgent(null);
    wakeLoop();
  };

  const handleTilePointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
    spec: PileLayoutSpec
  ) => {
    if (e.button !== 0) return;
    const pt = toLocalCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointerRef.current.active = true;
    pointerRef.current.x = pt.x;
    pointerRef.current.y = pt.y;
    pointerRef.current.draggingId = spec.agent.id;
    dragStartRef.current = { x: pt.x, y: pt.y };
    draggedDistanceRef.current = 0;
    lastPointerTimeRef.current = performance.now();
    setActiveAgent(spec.agent);
    setHasInteracted(true);
    wakeLoop();
  };

  const handleTilePointerUp = (
    e: React.PointerEvent<HTMLButtonElement>,
    index: number
  ) => {
    const body = bodiesRef.current[index];
    if (pointerRef.current.draggingId === body.id) {
      pointerRef.current.draggingId = null;
      wakeLoop();
    }
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      ref={stageRef}
      onPointerMove={handleStagePointerMove}
      onPointerLeave={handleStagePointerLeave}
      style={{
        width: `${STAGE_WIDTH}px`,
        height: `${STAGE_HEIGHT}px`,
      }}
      className="pointer-events-auto absolute bottom-0 left-1/2 max-w-[96vw] -translate-x-1/2 origin-bottom scale-[0.76] select-none touch-none sm:scale-[0.92] lg:left-auto lg:right-8 lg:translate-x-0 lg:scale-100"
      aria-label="Interactive ACP agent icons. Sweep your cursor over them, click to bounce, or drag and fling."
    >
      {/* Floating Live Telemetry Pill or Subtle Interactive Hint */}
      <div className="pointer-events-none absolute right-2 top-2 z-40 flex justify-end">
        {activeAgent ? (
          <div
            className="inline-flex items-center gap-2 rounded-full border bg-[#070c19]/92 px-3 py-1 font-mono text-[11px] text-zinc-100 shadow-lg backdrop-blur-md transition-all duration-150"
            style={{
              borderColor: `${activeAgent.color}77`,
              boxShadow: `0 0 22px ${activeAgent.color}28`,
            }}
          >
            <span
              className="h-2 w-2 rounded-full"
              style={{
                backgroundColor: activeAgent.color,
                boxShadow: `0 0 8px ${activeAgent.color}`,
              }}
            />
            <span className="font-semibold text-white">{activeAgent.name}</span>
            <span className="text-zinc-500">·</span>
            <span style={{ color: activeAgent.color }}>{activeAgent.transport}</span>
          </div>
        ) : (
          <div
            className={`inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#070c19]/75 px-2.5 py-1 font-mono text-[10px] text-zinc-400 backdrop-blur-sm transition-opacity duration-300 ${
              hasInteracted ? 'opacity-40' : 'opacity-85'
            }`}
          >
            <Sparkles className="h-3 w-3 text-cyan-400" aria-hidden="true" />
            <span>Sweep or toss the agents</span>
          </div>
        )}
      </div>

      {/* Physics-Driven Interactive ACP Agent Tiles */}
      {PILE_SPECS.map((spec, i) => {
        const initX = spec.homeX - spec.size / 2;
        const initY = spec.homeY - spec.size / 2;
        const initRad = (spec.rot * Math.PI) / 180;
        return (
          <button
            key={`pile-${spec.agent.id}`}
            ref={(el) => {
              tileRefs.current[i] = el;
            }}
            type="button"
            onPointerEnter={() => {
              setActiveAgent(spec.agent);
              setHasInteracted(true);
              if (reducedMotionRef.current) return;
              const body = bodiesRef.current[i];
              body.glow = 1;
              wakeLoop();
            }}
            onPointerDown={(e) => handleTilePointerDown(e, spec)}
            onPointerUp={(e) => handleTilePointerUp(e, i)}
            onClick={() => {
              setActiveAgent(spec.agent);
              if (!reducedMotionRef.current && draggedDistanceRef.current < 8) {
                triggerTilePop(bodiesRef.current[i], i % 2 === 0 ? 1 : -1);
                wakeLoop();
              }
            }}
            style={{
              left: 0,
              top: 0,
              width: `${spec.size}px`,
              height: `${spec.size}px`,
              transform: `translate3d(${initX.toFixed(1)}px, ${initY.toFixed(1)}px, 0) rotate(${initRad.toFixed(4)}rad)`,
              borderColor: `${spec.agent.color}48`,
              boxShadow: `0 16px 36px -12px rgba(0,0,0,0.9), 0 0 22px ${spec.agent.color}22`,
              willChange: 'transform',
            }}
            className="absolute grid cursor-grab place-items-center rounded-[26%] border bg-[#0c1120]/95 backdrop-blur-md transition-[border-color,box-shadow] duration-150 active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
            aria-label={`${spec.agent.name} (${spec.agent.transport}): drag or click to bounce`}
            title={`${spec.agent.name} · ${spec.agent.transport}`}
          >
            <img
              src={withBase(spec.agent.icon)}
              alt=""
              width={Math.round(spec.size * 0.52)}
              height={Math.round(spec.size * 0.52)}
              draggable={false}
              className={`pointer-events-none h-[52%] w-[52%] object-contain ${
                spec.agent.monochrome ? 'invert' : ''
              }`}
            />
          </button>
        );
      })}
    </div>
  );
}
