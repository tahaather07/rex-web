import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { getGhostty } from './rex/ghosttyInit';
import './styles/rex.css';

// Preload and compile Ghostty WASM right at app boot in the background
void getGhostty().catch(() => {});

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="rex-login-screen">
          <div className="rex-login-card">
            <div style={{ fontWeight: 600, fontSize: 15 }}>Rex Web encountered an error</div>
            <div className="rex-error-banner">{this.state.error.message}</div>
            <button
              type="button"
              className="rex-btn-primary"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
