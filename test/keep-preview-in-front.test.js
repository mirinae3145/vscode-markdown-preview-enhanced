/* global suite, test, suiteSetup, suiteTeardown, setup, teardown */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');
const {
  recorder,
  stubPlugin,
  setWorkspaceFolderResolver,
  setMarkdownEngine,
  setConfiguration,
  setActiveTabGroup,
} = require('./vscode-stub');

/**
 * `keepPreviewInFront`: a markdown editor that becomes active in the editor
 * group showing the single preview stays behind the preview, which switches
 * to that file instead.
 */
const PREVIEW_COLUMN = 2;

let bundle;
let tmpFile;
let provider;
let activeEditorHandlers;
let openExternalEditor;
let openPanels;

suite('keepPreviewInFront', function () {
  this.timeout(30000);

  suiteSetup(async function () {
    const result = await esbuild.build({
      stdin: {
        contents: [
          "export { initExtensionCommon } from './src/extension-common';",
          "export { PreviewProvider } from './src/preview-provider';",
        ].join('\n'),
        resolveDir: path.join(__dirname, '..'),
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      write: false,
      logLevel: 'silent',
      plugins: [stubPlugin()],
    });
    tmpFile = path.join(__dirname, '.keep-preview-in-front.bundle.cjs');
    fs.writeFileSync(tmpFile, result.outputFiles[0].text);
    bundle = require(tmpFile);

    setWorkspaceFolderResolver(() => ({ uri: makeUri('/ws') }));
    // Other suites register handlers on the shared recorder too; keep only
    // the ones this bundle registers.
    const handlersBefore = recorder.activeEditorHandlers.length;
    await bundle.initExtensionCommon(makeExtensionContext());
    activeEditorHandlers = recorder.activeEditorHandlers.slice(handlersBefore);
    openExternalEditor = recorder.commands.get('_crossnote.openExternalEditor');
    assert.ok(activeEditorHandlers.length > 0);
    assert.ok(openExternalEditor);
    provider = await bundle.PreviewProvider.getPreviewContentProvider(
      makeUri('/ws/a.md'),
      makeExtensionContext(),
    );
  });

  suiteTeardown(function () {
    if (tmpFile && fs.existsSync(tmpFile)) {
      fs.unlinkSync(tmpFile);
    }
  });

  setup(function () {
    openPanels = [];
    setConfiguration({
      previewMode: 'Single Preview',
      keepPreviewInFront: true,
    });
    setMarkdownEngine(() => ({
      generateHTMLTemplateForPreview: async ({ inputString }) =>
        `<html>${inputString}</html>`,
    }));
  });

  teardown(function () {
    // Disposing the shared panel also clears the single-preview lock.
    openPanels.forEach((panel) => panel.dispose());
    setConfiguration({});
    setActiveTabGroup(undefined);
  });

  test('a file opened in the preview group switches the preview and keeps it in front', async function () {
    const panel = await openSinglePreview('/ws/a.md', 'a');

    await activateEditor('/ws/b.md', 'b', PREVIEW_COLUMN);

    assert.strictEqual(panel.webview.html, '<html>b</html>');
    assert.deepStrictEqual(panel.reveals, [[PREVIEW_COLUMN, false]]);
  });

  test('selecting the tab of the previewed file brings the preview back', async function () {
    const panel = await openSinglePreview('/ws/a.md', 'a');

    await activateEditor('/ws/a.md', 'a', PREVIEW_COLUMN);

    assert.deepStrictEqual(panel.reveals, [[PREVIEW_COLUMN, false]]);
  });

  test('an editor in another group is left in front', async function () {
    const panel = await openSinglePreview('/ws/a.md', 'a');

    await activateEditor('/ws/b.md', 'b', 1);

    // The default single-preview behavior still follows the editor.
    assert.strictEqual(panel.webview.html, '<html>b</html>');
    assert.deepStrictEqual(panel.reveals, []);
  });

  test('is off by default', async function () {
    setConfiguration({ previewMode: 'Single Preview' });
    const panel = await openSinglePreview('/ws/a.md', 'a');

    await activateEditor('/ws/b.md', 'b', PREVIEW_COLUMN);

    assert.deepStrictEqual(panel.reveals, []);
  });

  test('a locked single preview neither switches nor comes to the front', async function () {
    const panel = await openSinglePreview('/ws/a.md', 'a');
    provider.lockSinglePreview();

    await activateEditor('/ws/b.md', 'b', PREVIEW_COLUMN);

    assert.strictEqual(panel.webview.html, '<html>a</html>');
    assert.deepStrictEqual(panel.reveals, []);
  });

  test('files excluded from auto preview are left in front', async function () {
    setConfiguration({
      previewMode: 'Single Preview',
      keepPreviewInFront: true,
      disableAutoPreviewForFilePatterns: ['*.note.md'],
    });
    const panel = await openSinglePreview('/ws/a.md', 'a');

    await activateEditor('/ws/b.note.md', 'b', PREVIEW_COLUMN);

    assert.strictEqual(panel.webview.html, '<html>a</html>');
    assert.deepStrictEqual(panel.reveals, []);
  });

  test('a source opened on purpose stays in front until another editor becomes active', async function () {
    const panel = await openSinglePreview('/ws/a.md', 'a');

    // The stubbed openTextDocument resolves every URI to /ws/a.md.
    await openExternalEditor('file:///ws/a.md');
    await activateEditor('/ws/a.md', 'a', PREVIEW_COLUMN);
    assert.deepStrictEqual(panel.reveals, []);

    // Selecting the preview tab ends the exemption.
    await fireActiveEditor(undefined);
    await activateEditor('/ws/a.md', 'a', PREVIEW_COLUMN);
    assert.deepStrictEqual(panel.reveals, [[PREVIEW_COLUMN, false]]);
  });

  test('a source opened from the preview targets the preview group by number', async function () {
    // `ViewColumn.Active` would be subject to editor group locking and could
    // open the source in another, possibly new, group.
    setActiveTabGroup({ viewColumn: PREVIEW_COLUMN });

    await openExternalEditor('file:///ws/a.md');

    const shown = recorder.shownDocuments[recorder.shownDocuments.length - 1];
    assert.strictEqual(shown.options.viewColumn, PREVIEW_COLUMN);
  });
});

async function openSinglePreview(fsPath, text) {
  const panel = makePanel();
  const sourceUri = makeUri(fsPath);
  await provider.initPreview({
    sourceUri,
    document: { uri: sourceUri, getText: () => text },
    webviewPanel: panel,
    viewOptions: { viewColumn: PREVIEW_COLUMN },
  });
  assert.strictEqual(provider.getSinglePreviewPanel(), panel);
  panel.reveals.length = 0;
  return panel;
}

async function activateEditor(fsPath, text, viewColumn) {
  const uri = makeUri(fsPath);
  await fireActiveEditor({
    document: {
      uri,
      languageId: 'markdown',
      fileName: fsPath,
      getText: () => text,
    },
    viewColumn,
    selections: [{ active: { line: 0 } }],
  });
}

async function fireActiveEditor(editor) {
  for (const handler of activeEditorHandlers) {
    await handler(editor);
  }
}

function makeExtensionContext() {
  return {
    subscriptions: [],
    extensionUri: makeUri('/ext'),
    extensionPath: '/ext',
    extensionMode: 1,
    globalState: {
      get: (_key, defaultValue) => defaultValue,
      update: async () => {},
    },
    workspaceState: {
      get: (_key, defaultValue) => defaultValue,
      update: async () => {},
    },
  };
}

function makeUri(fsPath) {
  return {
    scheme: 'file',
    authority: '',
    path: fsPath,
    query: '',
    fragment: '',
    fsPath,
    with() {
      return this;
    },
    toString() {
      return `file://${fsPath}`;
    },
  };
}

function makePanel() {
  const disposeHandlers = [];
  const panel = {
    active: true,
    viewColumn: PREVIEW_COLUMN,
    title: '',
    iconPath: null,
    options: {},
    reveals: [],
    webview: {
      html: '',
      options: {},
      asWebviewUri: (uri) => uri,
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
    reveal(viewColumn, preserveFocus) {
      panel.reveals.push([viewColumn, preserveFocus]);
    },
    onDidDispose(handler) {
      disposeHandlers.push(handler);
      return { dispose() {} };
    },
    dispose() {
      disposeHandlers.forEach((handler) => handler());
      disposeHandlers.length = 0;
    },
  };
  openPanels.push(panel);
  return panel;
}
