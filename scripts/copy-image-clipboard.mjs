#!/usr/bin/env node
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyImageToClipboard, mergeImagesVertically } from '../lib/clipboard-image.mjs';

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.log('用法:');
  console.log('  node scripts/copy-image-clipboard.mjs <图片路径>');
  console.log('  node scripts/copy-image-clipboard.mjs --merge <图1> <图2> [--out <输出PNG>]');
  process.exit(0);
}

try {
  if (args[0] === '--merge') {
    let outPath = join(tmpdir(), `nut-merged-${Date.now()}.png`);
    const inputs = [];
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === '--out' && args[i + 1]) {
        outPath = args[i + 1];
        i += 1;
      } else {
        inputs.push(args[i]);
      }
    }
    const merged = mergeImagesVertically(inputs, outPath);
    const copied = copyImageToClipboard(merged.outputPath);
    console.log(JSON.stringify({ merged, copied }, null, 2));
  } else {
    const copied = copyImageToClipboard(args[0]);
    console.log(JSON.stringify(copied, null, 2));
  }
} catch (err) {
  console.error('执行失败:', err.message);
  process.exit(1);
}
