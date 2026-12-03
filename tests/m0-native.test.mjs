import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHeadlessSession, loadProject } from '@mpcore/simulator';
import { createTestProject, createWxMock } from '@mpcore/test';

const NATIVE_FIXTURE = path.resolve('fixtures/native-demo');

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(from, to);
    } else {
      await fs.copyFile(from, to);
    }
  }
}

test('E01/M0: native fixture runs on real @mpcore/simulator + @mpcore/test without IDE', async () => {
  const project = createTestProject({
    artifact: { projectPath: NATIVE_FIXTURE },
    host: createWxMock({
      request: {
        url: /api\.example\.test\/items/,
        response: { title: '真实引擎 Mock 响应' }
      }
    })
  });

  try {
    const { screen, user } = await project.renderPage('/pages/index/index');
    assert.equal(screen.getByTestId('counter').textContent, '0');
    assert.equal(screen.getByTestId('sentinel').textContent, 'SENTINEL:native-clean-v1:7');
    assert.equal(screen.getByTestId('remote').textContent, '未加载');

    await user.tap(screen.getByRole('button', { name: '增加' }));
    assert.equal(screen.getByTestId('counter').textContent, '1');

    await user.tap(screen.getByRole('button', { name: '拉取数据' }));
    await screen.findByText('真实引擎 Mock 响应', 2000);
    assert.equal(screen.getByTestId('remote').textContent, '真实引擎 Mock 响应');
  } finally {
    await project.close();
  }
});

test('E01/M0: native fixture navigation and request logs via HeadlessSession', async () => {
  const session = createHeadlessSession({ project: loadProject(NATIVE_FIXTURE) });
  try {
    session.mockRequest({
      url: /api\.example\.test\/items/,
      response: { title: 'Session Mock 标题' }
    });
    session.reLaunch('/pages/index/index');
    const app = session.getApp();
    assert.equal(app.globalData.buildNonce, 'native-clean-v1');
    assert.equal(app.globalData.sentinelCheck(3), 'SENTINEL:native-clean-v1:7');

    const p1 = session.getCurrentPages()[0];
    p1.onInc();
    p1.onFetch();
    assert.equal(p1.data.count, 1);
    assert.equal(p1.data.remoteTitle, 'Session Mock 标题');

    const logs = session.getRequestLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].matched, true);
    assert.match(logs[0].url, /tab=all/);

    p1.onOpenDetail();
    await new Promise((r) => setTimeout(r, 20));
    const stack = session.getCurrentPages();
    assert.equal(stack.length, 2);
    assert.equal(stack[1].route, 'pages/detail/detail');
    assert.equal(stack[1].data.itemId, 'item-42');
    assert.equal(stack[1].data.fromCount, '1');

    stack[1].onBack();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(session.getCurrentPages().length, 1);
    assert.equal(session.getCurrentPages()[0].data.count, 1);
  } finally {
    session.close();
  }
});

test('E01/M0: native fixture clean -> mutation -> restored verifies real behavioral change', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-m0-mut-'));
  await copyDir(NATIVE_FIXTURE, tmp);

  const runCounterCheck = async (dir) => {
    const project = createTestProject({ artifact: { projectPath: dir } });
    try {
      const { screen, user } = await project.renderPage('/pages/index/index');
      const sentinel = screen.getByTestId('sentinel').textContent;
      await user.tap(screen.getByRole('button', { name: '增加' }));
      return { count: screen.getByTestId('counter').textContent, sentinel };
    } finally {
      await project.close();
    }
  };

  try {
    // Clean A
    const clean = await runCounterCheck(tmp);
    assert.equal(clean.count, '1');
    assert.equal(clean.sentinel, 'SENTINEL:native-clean-v1:7');

    // Mutate B: increment by 2 & change buildNonce
    const indexJsPath = path.join(tmp, 'pages/index/index.js');
    const appJsPath = path.join(tmp, 'app.js');
    const origIndexJs = await fs.readFile(indexJsPath, 'utf8');
    const origAppJs = await fs.readFile(appJsPath, 'utf8');

    await fs.writeFile(indexJsPath, origIndexJs.replace('this.data.count + 1', 'this.data.count + 2'));
    await fs.writeFile(appJsPath, origAppJs.replace('native-clean-v1', 'native-mutated-v2'));

    const mutated = await runCounterCheck(tmp);
    assert.equal(mutated.count, '2');
    assert.equal(mutated.sentinel, 'SENTINEL:native-mutated-v2:7');

    // Restore A
    await fs.writeFile(indexJsPath, origIndexJs);
    await fs.writeFile(appJsPath, origAppJs);

    const restored = await runCounterCheck(tmp);
    assert.equal(restored.count, '1');
    assert.equal(restored.sentinel, 'SENTINEL:native-clean-v1:7');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
