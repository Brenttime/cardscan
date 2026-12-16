// Scan Lab harness: mounts ONLY the production FastScanner (same component,
// same clientScan worker, same telemetry) without the rest of the app, so
// scanner changes can be built and tried in seconds. Not part of the app build.
import { useState } from 'react';
import ReactDOM from 'react-dom/client';
import FastScanner from '../components/FastScanner.jsx';
import { I18nProvider } from '../utils/i18n.jsx';
import '../index.css';
import './printing.css';
import { scanTelemetry } from '../utils/scanTelemetry';

window.__scanLabWarm = true;
window.flushLab = () => scanTelemetry.flush();

export default function Harness() {
  const [toast, setToast] = useState(null);
  const showToast = (msg, type) => { setToast({ msg, type }); setTimeout(() => setToast(null), 3000); };
  return (
    <div style={{ padding: 8 }}>
      <div style={{ fontSize: 12, paddingBottom: 6, color: '#83dab5' }}>
        Device only · Temporary tray · {import.meta.env.VITE_SCAN_BUILD}
      </div>
      <FastScanner labOnly onAddSuccess={() => {}} showToast={showToast} />
      {toast && <div className="toast" role="status">{toast.msg}</div>}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <I18nProvider><Harness /></I18nProvider>,
);