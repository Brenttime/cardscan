// Scan Lab build: the app's vite config, but only the scanner harness entry.
import { fileURLToPath } from 'node:url';
import base from './vite.config.js';

export default {
  ...base,
  define: { ...base.define, 'import.meta.env.SCAN_LAB': 'true' },
  worker: {
    format: 'es',
    plugins: () => [{
      name: 'scanlab-imaging',
      enforce: 'pre',
      resolveId(id, importer) {
        const primary = id === './imaging.mjs' && importer?.endsWith('/shared/clientScan/pipeline.mjs');
        const regional = id === '../../../shared/clientScan/imaging.mjs' && importer?.endsWith('/scanlab/recovery.mjs');
        if (primary || regional) {
          return fileURLToPath(new URL('./src/scanlab/imaging.mjs', import.meta.url));
        }
      },
    }],
  },
  build: {
    ...base.build,
    outDir: 'dist-scanlab',
    emptyOutDir: true,
    rolldownOptions: { ...base.build.rolldownOptions, input: { scanlab: fileURLToPath(new URL('./scanlab.html', import.meta.url)) } },
  },
};
