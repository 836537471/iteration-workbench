import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyImageToClipboard, mergeImagesVertically } from '../lib/clipboard-image.mjs';
import { runWbCommand } from '../lib/wb-cli.mjs';

test('copyImageToClipboard passes raw PNG flag for PNG files and converts non-PNG via AppKit JXA', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-clip-'));
  const pngPath = join(dir, 'sample.png');
  const jpgPath = join(dir, 'sample.jpg');
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));
  writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  const calls = [];
  const fakeExec = (bin, args) => {
    calls.push({ bin, args });
    return JSON.stringify({ ok: true, bytes: 12345, width: 800, height: 600 });
  };
  try {
    const r1 = copyImageToClipboard(pngPath, { platform: 'darwin', execFileFn: fakeExec });
    assert.equal(r1.ok, true);
    assert.equal(r1.bytes, 12345);
    assert.equal(r1.format, 'image/png');
    assert.equal(calls[0].bin, 'osascript');
    assert.equal(calls[0].args[calls[0].args.length - 1], '1');

    const r2 = copyImageToClipboard(jpgPath, { platform: 'darwin', execFileFn: fakeExec });
    assert.equal(r2.ok, true);
    assert.equal(calls[1].args[calls[1].args.length - 1], '0');

    assert.throws(() => copyImageToClipboard(join(dir, 'missing.png'), { platform: 'darwin', execFileFn: fakeExec }), /找不到图片文件/);
    assert.throws(() => copyImageToClipboard(pngPath, { platform: 'linux', execFileFn: fakeExec }), /暂不支持/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeImagesVertically and wb copy-image CLI work cleanly on macOS', async () => {
  if (process.platform !== 'darwin') return;
  const dir = mkdtempSync(join(tmpdir(), 'wb-merge-'));
  const outPath = join(dir, 'merged.png');
  const img1 = '/Users/caimin/workspace/iteration-workbench/public/assets/scene-island.png';
  const img2 = '/Users/caimin/workspace/iteration-workbench/public/assets/scene-orbit.png';
  try {
    const merged = mergeImagesVertically([img1, img2], outPath);
    assert.equal(merged.ok, true);
    assert.equal(merged.count, 2);
    assert.ok(merged.bytes > 0);
    assert.ok(existsSync(outPath));

    const cliRes = await runWbCommand(['copy-image', outPath], { rootDir: '/Users/caimin/workspace/iteration-workbench' });
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.result.format, 'image/png');
    assert.equal(cliRes.result.bytes, merged.bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
