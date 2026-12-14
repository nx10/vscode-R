import * as assert from 'assert';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    HttpgdClient,
    HttpgdHttpError,
    HttpgdPlotResponse,
    HttpgdVersionError,
} from '../../plotViewer/httpgdClient';
import {
    HttpgdManager,
    HttpgdViewer,
    plotHtml,
    plotRequestSize,
} from '../../plotViewer/httpgdViewer';
import type { HttpgdPlot } from '../../plotViewer/httpgdTypes';
import { mockExtensionContext } from '../common/mockvscode';
import * as util from '../../util';
import * as session from '../../session';
import type { ViewerSessionContext } from '../../viewerSession';
import type { RSessionConnectionChange } from '../../api';

class LifecycleViewer extends HttpgdViewer {
    resizeTo(width: number, height: number): void {
        this.handleResize(height, width);
    }
    resizeNow(): void {
        this.handleResize(600, 900, true);
    }
    queueResize(): void {
        this.handleResize(600, 900);
    }
    queueRefresh(): Promise<void> {
        return this.refreshPlotsDelayed([{ id: '1' }]);
    }
}

class AutoViewer extends HttpgdViewer {
    receivePlots(ids: string[], changed?: ReadonlySet<string>): Promise<void> {
        return this.refreshPlots(
            ids.map((id) => ({ id })),
            false,
            false,
            undefined,
            changed,
        );
    }
    /** A webview resize, rendered at once. */
    resize(width: number, height: number, dpr: number): Promise<void> {
        this.handleResize(height, width, false, dpr);
        clearTimeout(this.resizeTimeout);
        this.resizeTimeout = undefined;
        return this.resizePlot();
    }
}

const svgPlot = (svg = '<svg/>'): HttpgdPlotResponse => ({
    body: Buffer.from(svg),
    contentType: 'image/svg+xml',
    renderer: 'svgp',
    storedSize: false,
});
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngPlot = (storedSize = false): HttpgdPlotResponse => ({
    body: pngBytes,
    contentType: 'image/png',
    renderer: 'png',
    storedSize,
});

class TestViewer extends HttpgdViewer {
    seedPlots(plots: HttpgdPlot<string>[]): void {
        this.setPlots(plots);
    }

    renderCount = 0;
    resize(height: number, width: number): void {
        this.handleResize(height, width);
    }
    protected override resizePlot(): Promise<void> {
        this.renderCount++;
        return Promise.resolve();
    }
    protected override refreshPlots(): Promise<void> {
        this.renderCount++;
        return Promise.resolve();
    }
}

suite('httpgd viewer requests', () => {
    let sandbox: sinon.SinonSandbox;
    let manager: HttpgdManager;
    let connect: sinon.SinonStub;
    const extensionRoot = path.resolve(__dirname, '../../..');
    setup(() => {
        sandbox = sinon.createSandbox();
        mockExtensionContext(extensionRoot, sandbox);
        connect = sandbox.stub(HttpgdClient.prototype, 'connect').resolves();
        sandbox.stub(vscode.commands, 'executeCommand').resolves();
        sandbox.stub(util, 'config').returns({
            get: (_key: string, fallback: unknown) => fallback,
        } as vscode.WorkspaceConfiguration);
        manager = new HttpgdManager();
    });
    teardown(async () => {
        try {
            manager.dispose();
            await manager.saveConnections();
        } finally {
            sandbox.restore();
        }
    });

    test('focusing a correctly sized non-square plot does not request another render', async () => {
        const viewer = new TestViewer('localhost:1234', manager.viewerOptions);
        manager.registerViewer(viewer);
        viewer.seedPlots([
            { id: '1', kind: 'svg', data: '<svg/>', width: 800, height: 600, zoom: 1, dpr: 1 },
        ]);
        await viewer.focusPlot('1');
        assert.strictEqual(viewer.renderCount, 0);
        viewer.viewWidth = 900;
        await viewer.focusPlot('1');
        assert.strictEqual(viewer.renderCount, 1);
        viewer.viewWidth = 800;
        viewer.viewDpr = 2;
        await viewer.focusPlot('1');
        assert.strictEqual(viewer.renderCount, 2, 'a new devicePixelRatio renders again');
    });

    test('resizing uses its configured interval independently of plot refresh', async () => {
        const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const viewer = new TestViewer('localhost:1234', {
            ...manager.viewerOptions,
            refreshTimeoutLength: 10,
            resizeTimeoutLength: 100,
        });
        manager.registerViewer(viewer);
        viewer.resize(600, 900);
        await clock.tickAsync(10);
        assert.strictEqual(viewer.renderCount, 0);
        await clock.tickAsync(90);
        assert.strictEqual(viewer.renderCount, 1);
    });

    test('HTTPS URLs stay HTTPS when opening the live viewer', async () => {
        await manager.showViewer('https://plots.example:8443/live?token=secret%26value');
        const open = sandbox.stub(vscode.env, 'openExternal').resolves(true);
        manager.viewers[0].openExternal();
        assert.strictEqual(
            open.firstCall.args[0].toString(true),
            'https://plots.example:8443/live?token=secret%26value',
        );
        assert.strictEqual(manager.viewers[0].origin, 'https://plots.example:8443');
    });

    test('a changed device token replaces the connection at the same origin', async () => {
        await manager.showViewer('http://localhost:1234/live?token=first');
        const old = manager.viewers[0];
        const show = sandbox.stub(old, 'show');
        await manager.showViewer('http://localhost:1234/live?token=first');
        sinon.assert.calledOnce(show);
        const disconnect = sandbox.spy(old.api, 'disconnect');
        await manager.showViewer('http://localhost:1234/live?token=second');
        sinon.assert.calledOnce(disconnect);
        assert.strictEqual(manager.viewers.length, 1);
        assert.notStrictEqual(manager.viewers[0], old);
        assert.strictEqual(manager.viewers[0].token, 'second');
    });

    for (const token of ['', '?token=fixed']) {
        for (const exited of [false, true]) {
            test(`a replacement session gets a new httpgd client (${token || 'no token'}, exited=${exited})`, async () => {
                const source = {
                    sessionId: 'original',
                    host: 'remote',
                    pid: '123',
                    rVer: '4.6.0',
                    processExited: false,
                };
                const url = `http://localhost:1234/live${token}`;
                await manager.showViewer(url, source);
                const old = manager.viewers[0];
                const disconnect = sandbox.spy(old.api, 'disconnect');
                const closePanel = sandbox.stub();
                old.webviewPanel = { dispose: closePanel } as unknown as vscode.WebviewPanel;
                manager.registerActiveViewer(old);
                if (exited) {
                    old.dispose();
                }
                const replacement = { ...source, sessionId: 'replacement', pid: '456' };
                await manager.showViewer(url, replacement);
                assert.strictEqual(manager.viewers.length, 1);
                assert.notStrictEqual(manager.viewers[0], old);
                assert.deepStrictEqual(manager.viewers[0].connection.source, replacement);
                assert.strictEqual(manager.viewers[0].isDisposed, false);
                assert.strictEqual(manager.recentlyActiveViewers.includes(old), false);
                sinon.assert.calledOnce(disconnect);
                sinon.assert.calledOnce(closePanel);
                sinon.assert.calledTwice(connect);
                old.webviewPanel = undefined;
            });
        }
    }

    test('a disposed httpgd client is replaced even when ownership and credentials match', async () => {
        const source = {
            sessionId: 'owner',
            host: 'remote',
            pid: '123',
            rVer: '4.6.0',
            processExited: false,
        };
        const url = 'http://localhost:1234/live?token=fixed';
        await manager.showViewer(url, source);
        const old = manager.viewers[0];
        const show = sandbox.stub(old, 'show');
        await manager.showViewer(url, { ...source });
        assert.strictEqual(manager.viewers[0], old, 'same live process still reuses its viewer');
        sinon.assert.calledOnce(show);
        old.dispose();
        await manager.showViewer(url, source);
        assert.notStrictEqual(manager.viewers[0], old);
        sinon.assert.calledTwice(connect);
    });

    function lifetime() {
        const source = {
            sessionId: 'owner',
            host: 'remote',
            pid: '123',
            rVer: '4.6.0',
            processExited: false,
        };
        let exited = false;
        let exit!: () => void;
        const released = sandbox.stub();
        const context: ViewerSessionContext = {
            sessionId: source.sessionId,
            source,
            get hasExited() {
                return exited;
            },
            observeExit: (callback) => {
                exit = callback;
                return { dispose: released };
            },
            getHtml: () => '',
            attach: () => {},
        };
        sandbox.stub(session, 'getViewerSessionContext').returns(context);
        const events = new vscode.EventEmitter<RSessionConnectionChange>();
        sandbox.stub(session, 'onDidChangeSessionConnection').callsFake(events.event);
        const resolve = sandbox
            .stub(session, 'resolvePlotSession')
            .returns(source as session.Session);
        const viewer = new LifecycleViewer('localhost:1234', {
            ...manager.viewerOptions,
            source,
            resizeTimeoutLength: 100,
            refreshTimeoutLength: 10,
        });
        viewer.activePlot = '1';
        manager.registerViewer(viewer);
        const disconnect = sandbox.spy(viewer.api, 'disconnect');
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        const fire = (kind: RSessionConnectionChange['kind'], sessionId = source.sessionId) =>
            events.fire({ kind, session: { sessionId, connectionId: 'connection' } });
        return {
            source,
            viewer,
            resolve,
            disconnect,
            errors,
            released,
            fire,
            exit: () => {
                exited = true;
                exit();
            },
        };
    }

    test('owning process exit deletes history and cancels queued work while leaving the rendered plot alone', async () => {
        const clock = sandbox.useFakeTimers();
        const state = lifetime();
        const request = sandbox.stub(state.viewer.api, 'getPlot').resolves(svgPlot());
        const closePanel = sandbox.stub();
        const panel = { dispose: closePanel, webview: { html: '<svg/>' } };
        state.viewer.webviewPanel = panel as unknown as vscode.WebviewPanel;
        manager.registerActiveViewer(state.viewer);
        state.viewer.queueResize();
        await state.viewer.queueRefresh();
        state.exit();
        await clock.tickAsync(200);
        state.viewer.resizeNow();
        await state.viewer.queueRefresh();
        await clock.tickAsync(200);
        sinon.assert.notCalled(request);
        sinon.assert.calledOnce(state.disconnect);
        sinon.assert.calledOnce(state.released);
        sinon.assert.notCalled(closePanel);
        assert.strictEqual(panel.webview.html, '<svg/>');
        assert.strictEqual(state.viewer.webviewPanel, undefined);
        assert.deepStrictEqual(state.viewer.plots, []);
        assert.strictEqual(state.viewer.activePlot, undefined);
        sinon.assert.notCalled(state.errors);
        assert.deepStrictEqual(manager.viewers, []);
        assert.deepStrictEqual(manager.recentlyActiveViewers, []);
        state.viewer.show();
        manager.registerActiveViewer(state.viewer);
        assert.deepStrictEqual(manager.recentlyActiveViewers, []);
        connect.resetHistory();
        state.fire('connected');
        await manager.showViewer('http://localhost:1234', { ...state.source });
        assert.strictEqual(await manager.restoreConnection({ ...state.source }), undefined);
        sinon.assert.notCalled(connect);
        state.viewer.webviewPanel = undefined;
    });

    test('reconnect renders at the viewport size received while disconnected despite a late old render', async () => {
        const clock = sandbox.useFakeTimers();
        const state = lifetime();
        let finish!: (plot: HttpgdPlotResponse) => void;
        const request = sandbox.stub(state.viewer.api, 'getPlot');
        request.onFirstCall().returns(
            new Promise<HttpgdPlotResponse>((resolve) => {
                finish = resolve;
            }),
        );
        request.onSecondCall().resolves(svgPlot());
        state.viewer.resizeNow();
        state.resolve.returns(undefined);
        state.fire('disconnected');
        state.viewer.resizeTo(1200, 700);
        finish(svgPlot());
        await clock.tickAsync(200);
        sinon.assert.calledOnce(request);

        state.resolve.returns(state.source as session.Session);
        state.fire('connected');
        await state.viewer.queueRefresh();
        await clock.tickAsync(10);
        sinon.assert.calledTwice(request);
        assert.deepStrictEqual(request.secondCall.args[0], {
            id: '1',
            width: 1200,
            height: 700,
            zoom: 1,
            renderer: 'svgp',
        });
        assert.strictEqual(
            state.viewer.webviewPanel,
            undefined,
            'reconnect must not reopen a closed panel',
        );
    });

    test('session disconnect suppresses in-flight refresh errors and reconnect resumes only its owner', async () => {
        const clock = sandbox.useFakeTimers();
        const state = lifetime();
        let fail!: (error: Error) => void;
        const request = sandbox.stub(state.viewer.api, 'getPlot').returns(
            new Promise<HttpgdPlotResponse>((_resolve, reject) => {
                fail = reject;
            }),
        );
        state.viewer.resizeNow();
        state.resolve.returns(undefined);
        state.fire('disconnected');
        fail(new Error('connect ECONNREFUSED'));
        await clock.tickAsync(0);
        sinon.assert.calledOnce(state.disconnect);
        sinon.assert.notCalled(state.errors);
        request.resetHistory();
        state.viewer.queueResize();
        await state.viewer.queueRefresh();
        await clock.tickAsync(200);
        sinon.assert.notCalled(request);
        connect.resetHistory();
        state.fire('connected', 'another-owner');
        sinon.assert.notCalled(connect);
        state.resolve.returns(state.source as session.Session);
        state.fire('connected');
        sinon.assert.calledOnce(connect);
        request.rejects(new Error('a real render error'));
        state.viewer.resizeNow();
        await clock.tickAsync(0);
        sinon.assert.calledOnce(state.errors);
    });

    function autoViewer(stripStyles: boolean): AutoViewer {
        const viewer = new AutoViewer('localhost:1234', {
            ...manager.viewerOptions,
            stripStyles,
            restoring: true,
            refreshTimeoutLength: 0,
            resizeTimeoutLength: 60000,
        });
        manager.registerViewer(viewer);
        return viewer;
    }

    test('requests renderer=auto in device pixels and keeps PNG plots as images', async () => {
        const viewer = autoViewer(false);
        const render = sandbox.stub(viewer.api, 'getPlot').resolves(pngPlot());
        await viewer.resize(800, 600, 2);
        await viewer.receivePlots(['1']);
        assert.deepStrictEqual(render.lastCall.args[0], {
            id: '1',
            renderer: 'auto',
            inline: true,
            width: 1600,
            height: 1200,
            zoom: 2,
        });
        const plot = viewer.plots[0];
        assert.deepStrictEqual(
            {
                kind: plot.kind,
                width: plot.width,
                height: plot.height,
                zoom: plot.zoom,
                dpr: plot.dpr,
            },
            { kind: 'png', width: 800, height: 600, zoom: 1, dpr: 2 },
        );
        assert.deepStrictEqual(Buffer.from(plot.data, 'base64'), pngBytes);
        assert.ok(plotHtml(plot).startsWith('<img class="plotImage"'));
        assert.ok(plotHtml(plot).includes(`src="data:image/png;base64,${plot.data}"`));

        // A devicePixelRatio change alone renders again.
        render.resolves(svgPlot('<svg>small</svg>'));
        await viewer.resize(800, 600, 1);
        assert.deepStrictEqual(render.lastCall.args[0], {
            id: '1',
            renderer: 'auto',
            inline: true,
            width: 800,
            height: 600,
            zoom: 1,
        });
        assert.strictEqual(viewer.plots[0].kind, 'svg');
        assert.strictEqual(plotHtml(viewer.plots[0]), '<svg>small</svg>');
    });

    test('the vscode color theme requests svgp, also when toggled at runtime', async () => {
        const viewer = autoViewer(true);
        sandbox.stub(viewer.api, 'getPlots').returns([{ id: '1' }, { id: '2' }]);
        const render = sandbox.stub(viewer.api, 'getPlot').resolves(svgPlot());
        await viewer.receivePlots(['1', '2']);
        assert.ok(render.getCalls().every((call) => call.args[0].renderer === 'svgp'));
        assert.ok(render.getCalls().every((call) => call.args[0].inline === undefined));

        render.resetHistory();
        render.resolves(pngPlot());
        viewer.toggleStyle(false);
        await viewer.receivePlots(['1', '2'], new Set());
        // Only the shown plot is fetched again; others follow when focused.
        sinon.assert.calledOnce(render);
        assert.strictEqual(render.lastCall.args[0].id, '2');
        assert.strictEqual(render.lastCall.args[0].renderer, 'auto');
        assert.deepStrictEqual(
            viewer.plots.map((plot) => plot.kind),
            ['svg', 'png'],
        );

        // The style overwrites cannot restyle PNG: every PNG plot comes back as SVG.
        render.resetHistory();
        render.resolves(svgPlot());
        viewer.toggleStyle(true);
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.calledOnce(render);
        assert.deepStrictEqual(render.lastCall.args[0], {
            id: '2',
            renderer: 'svgp',
            width: 800,
            height: 600,
            zoom: 1,
        });
        assert.deepStrictEqual(
            viewer.plots.map((plot) => plot.kind),
            ['svg', 'svg'],
        );
    });

    test('a theme toggle while reconnecting renders PNG plots as SVG once live', async () => {
        const viewer = autoViewer(false);
        sandbox.stub(viewer.api, 'getPlots').returns([{ id: '1' }, { id: '2' }]);
        const render = sandbox.stub(viewer.api, 'getPlot').resolves(pngPlot());
        await viewer.receivePlots(['1', '2']);
        const live = sandbox.stub(viewer.api, 'isLive').returns(false);
        render.resetHistory();
        render.resolves(svgPlot());
        viewer.toggleStyle(true);
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.notCalled(render);

        // The first snapshot after reconnecting has no new content.
        live.returns(true);
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.calledTwice(render);
        assert.ok(render.getCalls().every((call) => call.args[0].renderer === 'svgp'));
        assert.deepStrictEqual(
            viewer.plots.map((plot) => plot.kind),
            ['svg', 'svg'],
        );
    });

    test('a stored-size response is rendered again on the next update', async () => {
        const viewer = autoViewer(false);
        let busy = true;
        const render = sandbox
            .stub(viewer.api, 'getPlot')
            .callsFake(({ id }) => Promise.resolve(id === '1' ? pngPlot(busy) : svgPlot()));
        await viewer.receivePlots(['1', '2']);
        assert.strictEqual(viewer.plots[0].storedSize, true);
        assert.strictEqual(viewer.plots[1].storedSize, undefined);

        // R is idle again: httpgd notifies, and only the stale plot is fetched.
        render.resetHistory();
        busy = false;
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.calledOnce(render);
        assert.strictEqual(render.lastCall.args[0].id, '1');
        assert.strictEqual(viewer.plots[0].storedSize, undefined);
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.calledOnce(render);
    });

    test('keeps HiDPI requests within httpgd limits by lowering the pixel ratio', async () => {
        assert.deepStrictEqual(plotRequestSize(800, 600, 1, 2), {
            width: 1600,
            height: 1200,
            zoom: 2,
        });
        // A side over 10000 px.
        assert.deepStrictEqual(plotRequestSize(6000, 1000, 1, 2), {
            width: 10000,
            height: 1667,
            zoom: 10000 / 6000,
        });
        // An area over 50 MP: both sides shrink, the aspect stays.
        const area = plotRequestSize(5000, 5000, 1, 3);
        assert.ok(area.width * area.height <= 50_000_000);
        assert.strictEqual(area.width, area.height);
        assert.ok(Math.abs(area.width / area.zoom - 5000) < 1);
        // zoom times the pixel ratio over 100.
        assert.deepStrictEqual(plotRequestSize(800, 600, 80, 2), {
            width: 1000,
            height: 750,
            zoom: 100,
        });
        for (const [w, h, zoom, dpr] of [
            [9999, 9999, 1, 4],
            [12000, 30, 0.1, 1.25],
            [3333, 7777, 0.3, 2.5],
            [1, 1, 200, 3],
        ]) {
            const size = plotRequestSize(w, h, zoom, dpr);
            assert.ok(size.width >= 1 && size.width <= 10000, `${w}x${h}`);
            assert.ok(size.height >= 1 && size.height <= 10000, `${w}x${h}`);
            assert.ok(size.width * size.height <= 50_000_000, `${w}x${h}`);
            assert.ok(size.zoom >= 0.01 && size.zoom <= 100, `${w}x${h}`);
        }

        const viewer = autoViewer(false);
        const render = sandbox.stub(viewer.api, 'getPlot').resolves(pngPlot());
        await viewer.resize(6000, 4000, 2);
        await viewer.receivePlots(['1']);
        const request = render.lastCall.args[0];
        assert.ok(request.width! * request.height! <= 50_000_000);
        assert.ok(Math.abs(request.width! / request.zoom! - 6000) < 1);
        // The plot keeps the view's pixel ratio, so it is not rendered again.
        assert.strictEqual(viewer.plots[0].dpr, 2);
        render.resetHistory();
        await viewer.receivePlots(['1'], new Set());
        sinon.assert.notCalled(render);
    });

    test('a failed render keeps the plot in place; only the snapshot removes it', async () => {
        const viewer = autoViewer(false);
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        const forget = sandbox.spy(viewer.api, 'forgetPlot');
        let failing = false;
        let svg = '<svg>a</svg>';
        const render = sandbox
            .stub(viewer.api, 'getPlot')
            .callsFake(({ id }) =>
                id === '2' && failing
                    ? Promise.reject(new HttpgdHttpError(404))
                    : Promise.resolve(svgPlot(svg)),
            );
        await viewer.receivePlots(['1', '2']);
        const drawings = () => viewer.plots.map((plot) => [plot.id, plot.data]);

        // A 404 for a plot the snapshot still lists (e.g. a failed replay):
        // the drawing stays and the error is shown once.
        failing = true;
        await viewer.receivePlots(['1', '2'], new Set(['2']));
        await viewer.resize(900, 600, 1);
        await viewer.receivePlots(['1', '2'], new Set());
        sinon.assert.calledWithExactly(render, sinon.match({ id: '2', width: 900 }));
        assert.deepStrictEqual(drawings(), [
            ['1', '<svg>a</svg>'],
            ['2', '<svg>a</svg>'],
        ]);
        sinon.assert.calledOnce(errors);

        // It renders again in place, not as a new plot at the end.
        failing = false;
        svg = '<svg>b</svg>';
        await viewer.receivePlots(['1', '2'], new Set());
        assert.deepStrictEqual(drawings(), [
            ['1', '<svg>a</svg>'],
            ['2', '<svg>b</svg>'],
        ]);
        assert.strictEqual(viewer.activePlot, '2');
        // After a success, a new failure is reported again.
        failing = true;
        await viewer.resize(800, 600, 1);
        sinon.assert.calledTwice(errors);

        // Removal comes from the snapshot alone.
        await viewer.receivePlots(['1']);
        assert.deepStrictEqual(drawings(), [['1', '<svg>a</svg>']]);
        sinon.assert.notCalled(forget);
    });

    test('a plot httpgd lists but cannot render is not requested in a loop', async () => {
        const requests: string[] = [];
        const server = createServer((request, response) => {
            const url = new URL(request.url ?? '/', 'http://localhost');
            requests.push(url.pathname + url.search);
            const state = { upid: 1, hsize: 2, active: true };
            const json = (value: unknown) => {
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify(value));
            };
            if (url.pathname === '/info') {
                json({ id: 'server', version: 'httpgd 3.0.0' });
            } else if (url.pathname === '/renderers') {
                json({ renderers: [{ id: 'svgp', name: 'SVG', ext: '.svg', descr: 'SVG' }] });
            } else if (url.pathname === '/state') {
                json(state);
            } else if (url.pathname === '/plots') {
                json({ state, plots: [{ id: '1' }, { id: '2' }] });
            } else if (url.pathname === '/plot' && url.searchParams.get('id') === '1') {
                response.setHeader('Content-Type', 'image/svg+xml');
                response.setHeader('X-Httpgd-Renderer', 'svgp');
                response.end('<svg>1</svg>');
            } else {
                response.writeHead(404);
                response.end();
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            connect.callThrough();
            const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
            const viewer = new AutoViewer(`127.0.0.1:${(server.address() as AddressInfo).port}`, {
                ...manager.viewerOptions,
                stripStyles: false,
                refreshTimeoutLength: 10,
            });
            manager.registerViewer(viewer);
            const plotRequests = () => requests.filter((url) => url.startsWith('/plot?')).length;
            const deadline = Date.now() + 5000;
            while (
                !(viewer.plots.length && requests.includes('/plots') && plotRequests() >= 2) &&
                Date.now() < deadline
            ) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.deepStrictEqual(
                viewer.plots.map(({ id }) => id),
                ['1'],
            );
            await new Promise((resolve) => setTimeout(resolve, 1000));
            const count = requests.filter((url) => url.startsWith('/plot?id=2')).length;
            assert.ok(count >= 1 && count <= 2, `requested plot 2 ${count} times`);
            assert.ok(plotRequests() <= 4, `${plotRequests()} /plot requests`);
            assert.ok(requests.filter((url) => url === '/plots').length <= 4);
            // It stays in the timeline and the error is shown once.
            assert.ok(viewer.api.getPlots().some(({ id }) => id === '2'));
            sinon.assert.calledOnce(errors);
        } finally {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('focusing a plot of an inactive device retries a failed render', async () => {
        const viewer = autoViewer(false);
        sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        sandbox.stub(viewer.api, 'isActive').callsFake((id) => id !== '1');
        sandbox.stub(viewer.api, 'getPlots').returns([{ id: '1' }, { id: '2' }]);
        let busy = false;
        const render = sandbox
            .stub(viewer.api, 'getPlot')
            .callsFake(({ id }) =>
                id === '1' && busy
                    ? Promise.reject(new HttpgdHttpError(503))
                    : Promise.resolve(svgPlot()),
            );
        await viewer.receivePlots(['1', '2']);
        await viewer.focusPlot('1');
        busy = true;
        await viewer.resize(900, 600, 1);
        assert.strictEqual(viewer.plots[0].width, 800);
        busy = false;
        render.resetHistory();
        await viewer.focusPlot('1');
        sinon.assert.calledWithExactly(render, sinon.match({ id: '1', width: 900 }));
        assert.strictEqual(viewer.plots[0].width, 900);

        // Failed at the right size with stale content: focusing retries too.
        busy = true;
        await viewer.receivePlots(['1', '2'], new Set(['1']));
        busy = false;
        render.resetHistory();
        await viewer.focusPlot('1');
        sinon.assert.calledOnceWithExactly(render, sinon.match({ id: '1', width: 900 }));
    });

    test('an httpgd older than 3.0.0 is reported once with the update message', () => {
        const listeners: Array<(error: HttpgdVersionError) => void> = [];
        sandbox
            .stub(HttpgdClient.prototype, 'onVersionError')
            .callsFake((listener) => void listeners.push(listener));
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        const viewer = autoViewer(false);
        viewer.addDevice('http://localhost:1235');
        assert.strictEqual(listeners.length, 2);
        for (const listener of listeners) {
            listener(new HttpgdVersionError('httpgd 2.1.4'));
        }
        sinon.assert.calledOnce(errors);
        assert.strictEqual(
            errors.firstCall.args[0],
            'The httpgd plot viewer requires httpgd >= 3.0.0 (found 2.1.4). Update httpgd to use it.',
        );
    });

    test('closing a plot while R stays busy keeps it hidden without an error', async () => {
        const viewer = autoViewer(false);
        const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        sandbox.stub(viewer.api, 'getPlot').resolves(svgPlot());
        const remove = sandbox.stub(viewer.api, 'removePlot').rejects(new HttpgdHttpError(503));
        await viewer.receivePlots(['1', '2']);
        await viewer.closePlot('1');
        sinon.assert.calledOnce(remove);
        assert.deepStrictEqual(viewer.hiddenPlots, ['1']);
        assert.deepStrictEqual(
            viewer.plots.map((plot) => plot.id),
            ['2'],
        );
        remove.rejects(new HttpgdHttpError(500));
        await assert.rejects(viewer.closePlot('2'), /500/);
        sinon.assert.notCalled(errors);
    });
});
