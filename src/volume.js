import { statfsSync } from 'node:fs';
import { apiRequest } from './openshift.js';

// Grows the data PVC (TopoLVM expands it online) before it fills: a full /data makes every settings save fail.
const UNITS = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 };
const MI = 2 ** 20;

export function parseQuantity(value) {
  const m = /^(\d+(?:\.\d+)?)([kMGT]i?)?$/.exec(String(value || '').trim());
  if (!m) return 0;
  return Math.round(Number(m[1]) * UNITS[m[2] || '']);
}

/** Next requested size in bytes, or 0 when no grow is due. */
export function nextSize({ used, total, current, max, threshold }) {
  if (!total || used / total < threshold || current >= max) return 0;
  return Math.min(max, Math.ceil((current * 2) / MI) * MI);
}

export function startVolumeAutogrow(config, env = process.env, deps = {}) {
  const pvc = env.DATA_PVC;
  if (!pvc || !config.dataDir || !env.KUBERNETES_SERVICE_HOST) return null;
  const api = deps.apiRequest || apiRequest;
  const statfs = deps.statfs || statfsSync;
  const namespace = env.POD_NAMESPACE || 'ajmcp';
  const max = parseQuantity(env.DATA_PVC_MAX || '10Gi');
  const threshold = Number(env.DATA_PVC_GROW_AT || 0.8);
  const path = `/api/v1/namespaces/${encodeURIComponent(namespace)}/persistentvolumeclaims/${encodeURIComponent(pvc)}`;
  let busy = false;

  async function check() {
    if (busy) return;
    busy = true;
    try {
      const s = statfs(config.dataDir);
      const total = s.blocks * s.bsize;
      const used = total - s.bavail * s.bsize;
      if (!total || used / total < threshold) return;
      const claim = await api('GET', path);
      const current = parseQuantity(claim.spec?.resources?.requests?.storage);
      const capacity = parseQuantity(claim.status?.capacity?.storage);
      if (!current || capacity < current) return; // a resize is still in progress
      const size = nextSize({ used, total, current, max, threshold });
      if (!size) {
        console.error(JSON.stringify({ event: 'data_volume_at_max', pvc, used, total, max }));
        return;
      }
      await api('PATCH', path, { spec: { resources: { requests: { storage: `${size / MI}Mi` } } } });
      console.info(JSON.stringify({ event: 'data_volume_grow', pvc, from: current, to: size, used, total }));
    } catch (error) {
      console.error(JSON.stringify({ event: 'data_volume_grow_failed', pvc, error: error.message, status: error.status }));
    } finally {
      busy = false;
    }
  }

  check();
  const timer = setInterval(check, Number(env.DATA_PVC_CHECK_MS || 300_000));
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
