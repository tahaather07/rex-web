import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GripHorizontal, Minus, PictureInPicture2, X } from 'lucide-react';
import type { BlockSummary, LayerView, PreviewTarget, TerminalBlockMeta, WindowView } from '../rex/types';
import {
  FULL_RECT,
  GUTTER_PX,
  computeLayout,
  findSplitRatio,
  pointerToRatio,
  rectToStyle,
  resolveRect,
  type DividerPlacement,
  type PaneRect,
} from '../rex/paneLayout';
import type { RexControlClient } from '../rex/controlClient';
import type { LocalEchoMode } from '../rex/localEcho';
import type { ModifierLatchLike, TermInput } from '../rex/termKeys';
import { TerminalPane } from './TerminalPane';
import { Tooltip } from './Tooltip';
import type { ThemeName } from '../rex/themes';

interface SplitLayoutProps {
  hostId: string;
  sessionId: string;
  windowView: WindowView;
  blockMeta: Record<string, TerminalBlockMeta>;
  theme: ThemeName;
  fontSize: number;
  rttMs?: number;
  localEchoMode: LocalEchoMode;
  gatewayUrl: string;
  authToken: string;
  control: RexControlClient;
  ticketMap: Record<string, string>;
  directEndpoint?: string;
  isMobile: boolean;
  visible?: boolean;
  modifierLatchRef?: { readonly current: ModifierLatchLike };
  onConsumeModifiers?: () => void;
  onRegisterFocusedInput?: (fn: ((input: TermInput) => void) | null) => void;
  onOpenPreview?: (target: PreviewTarget, blockId: string) => void;
  onCopyCapture?: (text: string, source: 'local' | 'paste') => void;
  onUploadStatus?: (message: string, detail?: string, tone?: 'default' | 'success' | 'error') => void;
  onPaneClosed?: (blockLabel: string) => void;
}

export function collectWindowBlocks(win: WindowView): BlockSummary[] {
  const out: BlockSummary[] = [];
  for (const layer of win.layers || []) {
    for (const b of layer.blocks || []) {
      out.push(b);
    }
  }
  return out;
}

const CLOSE_GHOST_MS = 240;

interface Ghost {
  block: BlockSummary;
  rect: PaneRect;
  until: number;
}

export const SplitLayout: React.FC<SplitLayoutProps> = ({
  hostId,
  sessionId,
  windowView,
  blockMeta,
  theme,
  fontSize,
  rttMs,
  localEchoMode,
  gatewayUrl,
  authToken,
  control,
  ticketMap,
  directEndpoint,
  isMobile,
  visible = true,
  modifierLatchRef,
  onConsumeModifiers,
  onRegisterFocusedInput,
  onOpenPreview,
  onCopyCapture,
  onUploadStatus,
  onPaneClosed,
}) => {
  const allBlocks = collectWindowBlocks(windowView);
  const blockById = new Map<string, BlockSummary>();
  for (const b of allBlocks) {
    blockById.set(b.block_id, b);
  }

  const focusedBlockId = windowView.focused_block_id || allBlocks[0]?.block_id || null;
  const zoomedBlockId = windowView.zoomed_block_id || windowView.tiled_zoomed_block_id || null;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dragRatios, setDragRatios] = useState<Record<string, number>>({});
  const dragCleanupTimersRef = useRef<Map<string, number>>(new Map());
  const [, forceTick] = useState(0);
  // Panes that just left the layout stay mounted for a moment so they can animate out.
  const ghostsRef = useRef<Map<string, Ghost>>(new Map());
  const prevPanesRef = useRef<Map<string, { block: BlockSummary; rect: PaneRect }>>(new Map());

  // Mobile always renders the focused pane cleanly full-screen (pane chips in mobile header handle switching)
  const activeIdMobile = zoomedBlockId || focusedBlockId;
  const tiledLayer = windowView.layers.find((l) => l.kind === 'tiled') || windowView.layers[0];
  const floatingLayers = !isMobile
    ? (windowView.layers || []).filter((l) => l.kind === 'floating' && (l.blocks?.length ?? 0) > 0)
    : [];
  const layout = !isMobile && tiledLayer?.layout ? computeLayout(tiledLayer.layout, GUTTER_PX, dragRatios) : null;

  // Desktop placements: tiled layout, or the focused block alone when the server sent no layout tree.
  const placements: Array<{ blockId: string; rect: PaneRect }> = layout
    ? layout.panes.filter((p) => blockById.has(p.blockId))
    : focusedBlockId && blockById.has(focusedBlockId)
      ? [{ blockId: focusedBlockId, rect: FULL_RECT }]
      : [];
  const dividers: DividerPlacement[] = layout ? layout.dividers : [];
  const tiledBlockIds = placements.map((p) => p.blockId);

  const renderPane = (
    block: BlockSummary,
    opts: { hideHeader?: boolean; paneVisible?: boolean; focused?: boolean; isFloating?: boolean },
  ) => {
    const idx = tiledBlockIds.indexOf(block.block_id);
    const nextSwapId =
      !opts.isFloating && tiledBlockIds.length > 1 && idx >= 0
        ? tiledBlockIds[(idx + 1) % tiledBlockIds.length]
        : null;
    const blockLabel = blockMeta[block.block_id]?.title || block.label || 'pane';

    return (
      <TerminalPane
        key={`${hostId}:${block.block_id}`}
        hostId={hostId}
        sessionId={sessionId}
        block={block}
        meta={blockMeta[block.block_id]}
        focused={opts.focused ?? block.block_id === focusedBlockId}
        zoomed={zoomedBlockId === block.block_id}
        visible={opts.paneVisible ?? visible}
        theme={theme}
        fontSize={fontSize}
        rttMs={rttMs}
        localEchoMode={localEchoMode}
        gatewayUrl={gatewayUrl}
        authToken={authToken}
        control={control}
        initialTicket={ticketMap[block.block_id]}
        directEndpoint={directEndpoint}
        hideHeader={opts.hideHeader ?? false}
        isFloating={opts.isFloating ?? false}
        isResizing={Boolean(draggingKey)}
        canSwap={Boolean(nextSwapId)}
        modifierLatchRef={modifierLatchRef}
        onConsumeModifiers={onConsumeModifiers}
        onFocus={() => void control.focusBlock(sessionId, block.block_id).catch(() => {})}
        onSplitRight={() => void control.newSplit(sessionId, block.block_id, 'right').catch(() => {})}
        onSplitDown={() => void control.newSplit(sessionId, block.block_id, 'bottom').catch(() => {})}
        onSwapNext={
          nextSwapId
            ? () => void control.swapBlocks(sessionId, block.block_id, nextSwapId).catch(() => {})
            : undefined
        }
        onFloatToggle={
          !opts.isFloating
            ? () => void control.floatBlock(sessionId, block.block_id, [0.12, 0.1, 0.76, 0.76]).catch(() => {})
            : undefined
        }
        onRenameBlock={(label) => void control.renameBlock(sessionId, block.block_id, label).catch(() => {})}
        onOpenPreview={onOpenPreview ? (target) => onOpenPreview(target, block.block_id) : undefined}
        onCopyCapture={onCopyCapture}
        onUploadStatus={onUploadStatus}
        onToggleZoom={() => void control.zoomBlock(sessionId, block.block_id).catch(() => {})}
        onClose={() => {
          void control
            .closeBlock(sessionId, block.block_id, true)
            .then(() => onPaneClosed?.(blockLabel))
            .catch(() => {});
        }}
        onRegisterInput={visible && (opts.focused ?? block.block_id === focusedBlockId) ? onRegisterFocusedInput : undefined}
      />
    );
  };

  // Track panes that disappeared since the last commit and keep them around briefly as ghosts.
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  const currentIds = new Set(placements.map((p) => p.blockId));
  for (const [id, prev] of prevPanesRef.current) {
    if (!currentIds.has(id) && !ghostsRef.current.has(id)) {
      ghostsRef.current.set(id, { block: prev.block, rect: prev.rect, until: now + CLOSE_GHOST_MS });
    }
  }
  for (const [id, g] of ghostsRef.current) {
    if (currentIds.has(id) || g.until <= now) ghostsRef.current.delete(id);
  }

  useEffect(() => {
    const next = new Map<string, { block: BlockSummary; rect: PaneRect }>();
    for (const p of placements) {
      const block = blockById.get(p.blockId);
      if (block) next.set(p.blockId, { block, rect: p.rect });
    }
    prevPanesRef.current = next;
  });

  const hasGhosts = ghostsRef.current.size > 0;
  useEffect(() => {
    if (!hasGhosts) return;
    const t = window.setTimeout(() => forceTick((n) => n + 1), CLOSE_GHOST_MS + 30);
    return () => window.clearTimeout(t);
  }, [hasGhosts]);

  // Drop settled drag ratio overrides only once the server's session.view reflects the final
  // ratio (avoiding a 1-2 frame snap-back to the stale throttled ratio right after mouseup).
  useEffect(() => {
    if (draggingKey) return;
    const keys = Object.keys(dragRatios);
    if (keys.length === 0) return;
    const layoutRoot = tiledLayer?.layout;
    const matched: string[] = [];
    for (const k of keys) {
      const serverRatio = findSplitRatio(layoutRoot, k);
      if (serverRatio === null || Math.abs(serverRatio - dragRatios[k]) < 0.005) {
        matched.push(k);
      }
    }
    if (matched.length === 0) return;
    setDragRatios((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const k of matched) {
        if (k in next) {
          delete next[k];
          changed = true;
        }
        const timer = dragCleanupTimersRef.current.get(k);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          dragCleanupTimersRef.current.delete(k);
        }
      }
      return changed ? next : prev;
    });
  }, [draggingKey, dragRatios, tiledLayer?.layout]);

  useEffect(() => {
    const timers = dragCleanupTimersRef.current;
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      timers.clear();
    };
  }, []);

  const startDrag = useCallback(
    (d: DividerPlacement, key: string) => (e: React.MouseEvent) => {
      e.preventDefault();
      const stage = stageRef.current;
      if (!stage) return;
      const stageRect = stage.getBoundingClientRect();
      const parent = resolveRect(d.parent, stageRect.width, stageRect.height);
      const horizontal = d.direction === 'horizontal';

      const prevTimer = dragCleanupTimersRef.current.get(key);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
        dragCleanupTimersRef.current.delete(key);
      }

      setDraggingKey(key);
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize';
      document.body.style.userSelect = 'none';

      let lastRatio: number | null = null;
      let lastSentAt = 0;
      let rafId: number | null = null;

      const onMove = (ev: MouseEvent) => {
        const offset = horizontal
          ? ev.clientX - stageRect.left - parent.x
          : ev.clientY - stageRect.top - parent.y;
        const size = horizontal ? parent.w : parent.h;
        const ratio = pointerToRatio(offset, size);
        lastRatio = ratio;
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            if (lastRatio !== null) {
              const r = lastRatio;
              setDragRatios((prev) => (prev[key] === r ? prev : { ...prev, [key]: r }));
            }
          });
        }
        // Throttle server layout persistence during drag while local layout tracks at 60/120fps.
        const now = performance.now();
        if (now - lastSentAt >= 120) {
          lastSentAt = now;
          void control
            .resizePane(sessionId, d.direction, d.beforeBlockId, d.afterBlockId, ratio)
            .catch(() => {});
        }
      };
      const onUp = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        const finalRatio = lastRatio;
        if (finalRatio !== null) {
          setDragRatios((prev) => (prev[key] === finalRatio ? prev : { ...prev, [key]: finalRatio }));
        }
        setDraggingKey(null);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (finalRatio !== null) {
          void control
            .resizePane(sessionId, d.direction, d.beforeBlockId, d.afterBlockId, finalRatio)
            .catch(() => {});
          // Safety fallback: clear override if server never echoes matching ratio within 800ms.
          const fallback = window.setTimeout(() => {
            dragCleanupTimersRef.current.delete(key);
            setDragRatios((prev) => {
              if (!(key in prev)) return prev;
              const next = { ...prev };
              delete next[key];
              return next;
            });
          }, 800);
          dragCleanupTimersRef.current.set(key, fallback);
        } else {
          setDragRatios((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [control, sessionId],
  );

  const startFloatingDrag = useCallback(
    (layer: LayerView, mode: 'move' | 'resize') => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const stage = stageRef.current;
      if (!stage) return;
      const stageRect = stage.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const [bx, by, bw, bh] = layer.bounds || [0.12, 0.1, 0.76, 0.76];
      setDraggingKey(`float:${layer.layer_id}`);
      void control.raiseLayer(sessionId, layer.layer_id).catch(() => {});

      const onMove = (ev: MouseEvent) => {
        const dx = (ev.clientX - startX) / stageRect.width;
        const dy = (ev.clientY - startY) / stageRect.height;
        let nextBounds: [number, number, number, number];
        if (mode === 'move') {
          const nx = Math.min(Math.max(0, bx + dx), Math.max(0, 1 - bw));
          const ny = Math.min(Math.max(0, by + dy), Math.max(0, 1 - bh));
          nextBounds = [nx, ny, bw, bh];
        } else {
          const nw = Math.min(Math.max(0.22, bw + dx), 1 - bx);
          const nh = Math.min(Math.max(0.2, bh + dy), 1 - by);
          nextBounds = [bx, by, nw, nh];
        }
        void control.resizeLayer(sessionId, layer.layer_id, nextBounds).catch(() => {});
      };
      const onUp = () => {
        setDraggingKey(null);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [control, sessionId],
  );

  if (isMobile) {
    const block = activeIdMobile ? blockById.get(activeIdMobile) : undefined;
    return block ? renderPane(block, { hideHeader: true }) : null;
  }

  if (placements.length === 0 && ghostsRef.current.size === 0 && floatingLayers.length === 0) return null;

  const zoomed = zoomedBlockId && blockById.has(zoomedBlockId) ? zoomedBlockId : null;
  const rectFor = (id: string, rect: PaneRect): PaneRect => (zoomed ? (id === zoomed ? FULL_RECT : rect) : rect);

  // Stable DOM order (by id) so panes are never moved in the DOM, which could blur or reload them.
  const slots: Array<{ id: string; block: BlockSummary; rect: PaneRect; ghost: boolean }> = [];
  for (const p of placements) {
    const block = blockById.get(p.blockId);
    if (block) slots.push({ id: p.blockId, block, rect: rectFor(p.blockId, p.rect), ghost: false });
  }
  for (const [id, g] of ghostsRef.current) {
    slots.push({ id, block: g.block, rect: g.rect, ghost: true });
  }
  slots.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const focusSlot = slots.find((sl) => !sl.ghost && sl.id === (zoomed || focusedBlockId));
  const showRing = Boolean(focusSlot) && (placements.length > 1 || Boolean(zoomed));
  const visibleFloats = floatingLayers.filter((l) => l.state !== 'minimized');
  const minimizedFloats = floatingLayers.filter((l) => l.state === 'minimized');

  const hasActiveOrSettlingDrag = Boolean(draggingKey) || Object.keys(dragRatios).length > 0;

  return (
    <div className="rex-workspace-stage">
      <div ref={stageRef} className={`rex-flat-stage${hasActiveOrSettlingDrag ? ' dragging' : ''}`}>
        {slots.map((sl) => {
          const hiddenByZoom = Boolean(zoomed) && sl.id !== zoomed && !sl.ghost;
          return (
            <div
              key={`${hostId}:${sl.id}`}
              className={`rex-pane-slot${sl.ghost ? ' closing' : ''}${hiddenByZoom ? ' hidden' : ''}`}
              style={rectToStyle(sl.rect)}
              data-block-id={sl.id}
            >
              {renderPane(sl.block, {
                paneVisible: visible && !sl.ghost && !hiddenByZoom,
                focused: !sl.ghost && sl.id === focusedBlockId,
              })}
            </div>
          );
        })}
        {!zoomed &&
          dividers.map((d) => {
            const key = `${d.beforeBlockId}|${d.afterBlockId}`;
            return (
              <Tooltip
                key={key}
                label="Resize Split Panes"
                description="Drag to adjust pane sizes"
                side={d.direction === 'horizontal' ? 'top' : 'right'}
                disabled={Boolean(draggingKey)}
              >
                <div
                  className={`rex-split-divider absolute ${d.direction}${draggingKey === key ? ' dragging' : ''}`}
                  style={rectToStyle(d.rect)}
                  onMouseDown={startDrag(d, key)}
                />
              </Tooltip>
            );
          })}
        {showRing && focusSlot && <div className="rex-focus-ring" style={rectToStyle(focusSlot.rect)} />}

        {/* Floating overlay layers */}
        {visibleFloats.map((layer, zIdx) => {
          const block = layer.blocks[0];
          if (!block) return null;
          const [bx, by, bw, bh] = layer.bounds || [0.12, 0.1, 0.76, 0.76];
          const isFloatFocused = block.block_id === focusedBlockId;
          return (
            <div
              key={layer.layer_id}
              className={`rex-floating-layer${isFloatFocused ? ' focused' : ''}`}
              style={{
                left: `${bx * 100}%`,
                top: `${by * 100}%`,
                width: `${bw * 100}%`,
                height: `${bh * 100}%`,
                zIndex: 20 + zIdx,
              }}
              onMouseDown={() => void control.raiseLayer(sessionId, layer.layer_id).catch(() => {})}
            >
              <div
                className="rex-floating-drag-bar"
                onMouseDown={startFloatingDrag(layer, 'move')}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--rex-txt-2)' }}>
                  <GripHorizontal size={12} />
                  Floating Pane
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                  <Tooltip label="Minimize Floating Pane" side="bottom">
                    <button
                      type="button"
                      className="rex-icon-btn"
                      style={{ width: 20, height: 20 }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void control.setLayerState(sessionId, layer.layer_id, 'minimized').catch(() => {});
                      }}
                    >
                      <Minus size={11} />
                    </button>
                  </Tooltip>
                  <Tooltip label="Close Floating Pane" side="bottom">
                    <button
                      type="button"
                      className="rex-icon-btn"
                      style={{ width: 20, height: 20 }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void control.closeLayer(sessionId, layer.layer_id).catch(() => {});
                      }}
                    >
                      <X size={11} />
                    </button>
                  </Tooltip>
                </div>
              </div>
              <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                {renderPane(block, {
                  paneVisible: visible,
                  focused: isFloatFocused,
                  isFloating: true,
                })}
              </div>
              <div
                className="rex-floating-resize-handle"
                onMouseDown={startFloatingDrag(layer, 'resize')}
              />
            </div>
          );
        })}

        {/* Minimized floating panes dock */}
        {minimizedFloats.length > 0 && (
          <div className="rex-minimized-dock">
            {minimizedFloats.map((layer) => {
              const block = layer.blocks[0];
              const label =
                (block && (blockMeta[block.block_id]?.title || block.label)) || 'Floating';
              return (
                <Tooltip
                  key={layer.layer_id}
                  label={`Restore ${label}`}
                  description="Bring minimized floating pane back to front"
                  side="top"
                >
                  <button
                    type="button"
                    className="rex-minimized-pill"
                    onClick={() =>
                      void control.setLayerState(sessionId, layer.layer_id, 'normal', true).catch(() => {})
                    }
                  >
                    <PictureInPicture2 size={12} />
                    <span>{label}</span>
                  </button>
                </Tooltip>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export { GUTTER_PX };
