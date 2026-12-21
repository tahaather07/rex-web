import React from 'react';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';

export interface ToastItem {
  id: string;
  message: string;
  detail?: string;
  tone?: 'default' | 'success' | 'error';
  actionLabel?: string;
  onAction?: () => void;
}

export interface ToastBarProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  isMobile?: boolean;
}

export const ToastBar: React.FC<ToastBarProps> = ({
  toasts,
  onDismiss,
  isMobile = false,
}) => {
  if (toasts.length === 0) return null;

  return (
    <div
      className={`rex-toast-stack${isMobile ? ' is-mobile' : ''}`}
      role="status"
      aria-live="polite"
      aria-atomic="false"
      style={{
        position: 'fixed',
        right: isMobile ? 12 : 18,
        left: isMobile ? 12 : undefined,
        bottom: isMobile
          ? 'calc(76px + env(safe-area-inset-bottom, 0px))'
          : 'calc(18px + env(safe-area-inset-bottom, 0px))',
        zIndex: 85,
        display: 'flex',
        flexDirection: 'column',
        alignItems: isMobile ? 'stretch' : 'flex-end',
        gap: 8,
        pointerEvents: 'none',
        maxWidth: isMobile ? undefined : 380,
      }}
    >
      {toasts.map((toast) => {
        const tone = toast.tone ?? 'default';
        const borderColor =
          tone === 'error'
            ? 'rgba(242, 109, 117, 0.38)'
            : tone === 'success'
              ? 'rgba(52, 211, 153, 0.34)'
              : 'var(--rex-dock-border)';

        return (
          <div
            key={toast.id}
            className={`rex-toast rex-toast-${tone}`}
            role={tone === 'error' ? 'alert' : undefined}
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              minHeight: 38,
              padding: '7px 10px 7px 12px',
              borderRadius: 999,
              background: 'var(--rex-dock-bg)',
              border: `1px solid ${borderColor}`,
              boxShadow: 'var(--rex-dock-shadow)',
              backdropFilter: 'blur(22px) saturate(1.5)',
              WebkitBackdropFilter: 'blur(22px) saturate(1.5)',
              color: 'var(--rex-txt-1)',
              fontSize: 12.5,
              lineHeight: 1.35,
              letterSpacing: '-0.01em',
              maxWidth: '100%',
            }}
          >
            {tone === 'success' && (
              <CheckCircle2
                size={14}
                strokeWidth={2}
                style={{ color: 'var(--rex-green)', flexShrink: 0 }}
              />
            )}
            {tone === 'error' && (
              <AlertCircle
                size={14}
                strokeWidth={2}
                style={{ color: 'var(--rex-red)', flexShrink: 0 }}
              />
            )}

            <div
              className="rex-toast-body"
              style={{
                display: 'flex',
                flexDirection: 'column',
                minWidth: 0,
                flex: 1,
                gap: 1,
              }}
            >
              <span
                className="rex-toast-message"
                style={{
                  fontWeight: 540,
                  color: 'var(--rex-txt-1)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {toast.message}
              </span>
              {toast.detail && (
                <span
                  className="rex-toast-detail"
                  style={{
                    fontSize: 11,
                    color: 'var(--rex-txt-2)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {toast.detail}
                </span>
              )}
            </div>

            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                className="rex-toast-action"
                onClick={() => {
                  toast.onAction?.();
                  onDismiss(toast.id);
                }}
                style={{
                  height: 24,
                  padding: '0 9px',
                  borderRadius: 999,
                  background: 'var(--rex-pill-active)',
                  border: '1px solid var(--rex-border-strong)',
                  boxShadow: 'var(--rex-pill-shadow)',
                  color: 'var(--rex-txt-1)',
                  fontSize: 11.5,
                  fontWeight: 580,
                  letterSpacing: '-0.01em',
                  flexShrink: 0,
                  cursor: 'pointer',
                }}
              >
                {toast.actionLabel}
              </button>
            )}

            <button
              type="button"
              className="rex-toast-dismiss rex-icon-btn"
              aria-label="Dismiss notification"
              onClick={() => onDismiss(toast.id)}
              style={{
                width: 22,
                height: 22,
                borderRadius: 999,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--rex-txt-3)',
                flexShrink: 0,
              }}
            >
              <X size={13} strokeWidth={2} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
