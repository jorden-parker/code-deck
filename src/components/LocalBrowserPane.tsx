import { useCallback, useEffect, useId, useState } from "react";
import {
  ExternalLink,
  Globe,
  Monitor,
  RefreshCw,
  RotateCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import { discoverLocalPorts, formatError, openExternalUrl, validatePreviewUrl } from "../api";
import type { LocalPortInfo } from "../types";

type ViewportMode = "full" | "tablet" | "mobile";

export function LocalBrowserPane() {
  const [ports, setPorts] = useState<LocalPortInfo[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [rawUrl, setRawUrl] = useState("http://localhost:3000");
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<ViewportMode>("full");
  const [reloadNonce, setReloadNonce] = useState(0);

  const urlInputId = useId();
  const urlErrorId = useId();

  const refreshPorts = useCallback(async () => {
    setDiscovering(true);
    try {
      const discovered = await discoverLocalPorts();
      setPorts(discovered);
    } catch {
      setPorts([]);
    } finally {
      setDiscovering(false);
    }
  }, []);

  useEffect(() => {
    void refreshPorts();
  }, [refreshPorts]);

  const navigateTo = async (candidate: string) => {
    setUrlError(null);
    try {
      const validated = await validatePreviewUrl(candidate);
      setRawUrl(validated);
      setActiveUrl(validated);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setUrlError(formatError(err));
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void navigateTo(rawUrl);
  };

  return (
    <section className="panel preview-pane" aria-label="Localhost browser preview">
      <header className="panel-header">
        <div className="panel-title-row">
          <Globe size={15} aria-hidden="true" />
          <h2 className="panel-title">Localhost Preview</h2>
        </div>

        <div className="panel-header-actions">
          <div className="segmented-control" role="group" aria-label="Preview viewport width">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "full"}
              onClick={() => setViewport("full")}
            >
              <Monitor size={13} aria-hidden="true" />
              Full
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "tablet"}
              onClick={() => setViewport("tablet")}
            >
              <Tablet size={13} aria-hidden="true" />
              768px
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "mobile"}
              onClick={() => setViewport("mobile")}
            >
              <Smartphone size={13} aria-hidden="true" />
              390px
            </button>
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Reload preview"
            title="Reload preview"
            onClick={() => setReloadNonce((n) => n + 1)}
            disabled={!activeUrl}
          >
            <RotateCw size={13} aria-hidden="true" />
            Reload
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Open in System Browser"
            title="Open in System Browser"
            onClick={() => {
              if (activeUrl) void openExternalUrl(activeUrl);
            }}
            disabled={!activeUrl}
          >
            <ExternalLink size={13} aria-hidden="true" />
            Open
          </button>
        </div>
      </header>

      <div className="preview-controls">
        <div className="ports-bar">
          <span className="ports-label">Local ports:</span>
          {ports.length === 0 ? (
            <span className="muted-text">No dev servers detected</span>
          ) : (
            <div className="ports-pills">
              {ports.map((item) => (
                <button
                  key={`${item.port}-${item.pid}`}
                  type="button"
                  className={`pill-btn ${activeUrl?.startsWith(item.url) ? "is-highlighted" : ""}`}
                  onClick={() => void navigateTo(item.url)}
                >
                  :{item.port} ({item.process})
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Refresh local ports"
            onClick={() => void refreshPorts()}
            disabled={discovering}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>

        <form className="preview-url-form" onSubmit={handleSubmit}>
          <label htmlFor={urlInputId} className="visually-hidden">
            Localhost Preview URL
          </label>
          <input
            id={urlInputId}
            type="text"
            value={rawUrl}
            onChange={(e) => setRawUrl(e.target.value)}
            aria-invalid={Boolean(urlError)}
            aria-describedby={urlError ? urlErrorId : undefined}
            placeholder="http://localhost:5173"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            Go
          </button>
        </form>

        {urlError && (
          <p id={urlErrorId} className="inline-error" role="alert">
            {urlError}
          </p>
        )}
      </div>

      <div className="preview-frame-stage">
        {activeUrl ? (
          <iframe
            key={`${activeUrl}-${reloadNonce}`}
            title="Localhost application preview"
            className={`preview-iframe is-${viewport}`}
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
            src={activeUrl}
          />
        ) : (
          <div className="preview-empty">
            <Globe size={28} aria-hidden="true" />
            <p>Select a detected local port above or enter a localhost URL to preview.</p>
            <p className="muted-text">
              Strictly restricted to http://localhost and http://127.0.0.1 with zero Tauri IPC
              access.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
