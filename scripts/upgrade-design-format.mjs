import { resolve } from 'node:path';
import { Store } from '../lib/store.mjs';
import { upgradeDesignFormat } from '../lib/workflow-upgrade.mjs';

const args = process.argv.slice(2);
if (args.some(arg => arg.startsWith('--') && arg !== '--apply') || args.filter(arg => !arg.startsWith('--')).length > 1) {
  throw new Error('用法：node scripts/upgrade-design-format.mjs [数据库路径] [--apply]；默认仅预览。');
}
const store = new Store(resolve(args.find(arg => !arg.startsWith('--')) || '.local/workbench.sqlite'));
try { console.log(JSON.stringify(upgradeDesignFormat(store, { apply: args.includes('--apply') }), null, 2)); }
finally { store.close(); }
