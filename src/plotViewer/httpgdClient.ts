import { getHttpResponse, HttpResponse } from '../http';

export type HttpgdPlotId = string;
export type HttpgdRendererId = string;
export interface HttpgdIdResponse {
    id: HttpgdPlotId;
}
export interface HttpgdState {
    upid: number;
    hsize: number;
    active: boolean;
}
export interface HttpgdPlotsResponse {
    state: HttpgdState;
    plots: HttpgdIdResponse[];
}
export interface HttpgdRendererResponse {
    id: string;
    name: string;
    ext: string;
    descr: string;
}
export interface HttpgdPlotRequest {
    id?: string;
    renderer?: string;
    // Portable SVG for `renderer=auto` (httpgd >= 3.0.0).
    inline?: boolean;
    width?: number;
    height?: number;
    zoom?: number;
}
export interface HttpgdPlotResponse {
    body: Buffer;
    contentType?: string;
    // The renderer httpgd used, which `auto` resolves.
    renderer?: string;
    // R was busy: the plot has its stored size instead of the requested one.
    storedSize: boolean;
}

/** A non-200 httpgd response. 503: R is busy. 404: the plot or renderer does not exist. */
export class HttpgdHttpError extends Error {
    constructor(readonly status: number) {
        super(`httpgd request failed (${status})`);
        this.name = 'HttpgdHttpError';
    }
}

export function httpgdStatus(error: unknown): number | undefined {
    return error instanceof HttpgdHttpError ? error.status : undefined;
}

export const HTTPGD_MIN_VERSION = '3.0.0';

export class HttpgdVersionError extends Error {
    constructor(version: string) {
        super(
            `The httpgd plot viewer requires httpgd >= ${HTTPGD_MIN_VERSION} (found ${version.replace(/^httpgd /, '')}). Update httpgd to use it.`,
        );
        this.name = 'HttpgdVersionError';
    }
}
const REMOVE_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];

interface ClientOptions {
    pollIntervalMs?: number;
    retryIntervalMs?: number;
    webSocketTimeoutMs?: number;
    removeRetryDelaysMs?: number[];
}

function plotIds(value: unknown): HttpgdIdResponse[] {
    if (!record(value) || !Array.isArray(value.plots)) {
        throw new Error('Invalid httpgd plots');
    }
    return value.plots.map((plot: unknown) => {
        if (!record(plot) || typeof plot.id !== 'string') {
            throw new Error('Invalid httpgd plot ID');
        }
        return { id: plot.id };
    });
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function state(value: unknown): HttpgdState {
    if (
        !record(value) ||
        typeof value.upid !== 'number' ||
        !Number.isFinite(value.upid) ||
        typeof value.hsize !== 'number' ||
        !Number.isFinite(value.hsize) ||
        typeof value.active !== 'boolean'
    ) {
        throw new Error('Invalid httpgd state');
    }
    return { upid: value.upid, hsize: value.hsize, active: value.active };
}

// Protocol client only: rendering and viewer commands remain in HttpgdViewer.
export class HttpgdClient {
    private readonly base: URL;
    private readonly headers: Record<string, string>;
    private readonly pollInterval: number;
    private readonly retryInterval: number;
    private readonly webSocketTimeout: number;
    private readonly removeRetryDelays: number[];
    private controller?: AbortController;
    private socket?: WebSocket;
    private pollTimer?: NodeJS.Timeout;
    private polling = false;
    private socketTimer?: NodeJS.Timeout;
    private retryAt = 0;
    private snapshot?: HttpgdPlotsResponse;
    private renderers: HttpgdRendererResponse[] = [];
    private renderersLoaded = false;
    private refreshTask?: Promise<void>;
    private refreshPending = false;
    private unavailable = false;
    private readonly listeners = new Set<(value: HttpgdPlotsResponse) => void>();
    private readonly unavailableListeners = new Set<() => void>();
    private readonly versionListeners = new Set<(error: HttpgdVersionError) => void>();

    constructor(host: string, token?: string, options: ClientOptions = {}) {
        this.base = new URL(host.includes('://') ? host : `http://${host}`);
        this.headers = token ? { 'X-HTTPGD-TOKEN': token } : {};
        this.pollInterval = options.pollIntervalMs ?? 500;
        this.retryInterval = options.retryIntervalMs ?? 15000;
        this.webSocketTimeout = options.webSocketTimeoutMs ?? 5000;
        this.removeRetryDelays = options.removeRetryDelaysMs ?? REMOVE_RETRY_DELAYS_MS;
    }

    public async connect(): Promise<void> {
        if (this.controller) {
            return;
        }
        this.controller = new AbortController();
        try {
            await this.loadRenderers();
            await this.refreshPlots();
        } catch (error) {
            if (!(error instanceof HttpgdVersionError)) {
                throw error;
            }
            this.refuse(error);
        } finally {
            if (this.controller && !this.controller.signal.aborted) {
                this.openWebSocket();
                this.schedulePoll();
            }
        }
    }

    public disconnect(): void {
        this.controller?.abort();
        this.controller = undefined;
        clearTimeout(this.pollTimer);
        this.closeWebSocket();
    }

    public onPlotsChanged(listener: (value: HttpgdPlotsResponse) => void): void {
        this.listeners.add(listener);
    }

    public onUnavailable(listener: () => void): void {
        this.unavailableListeners.add(listener);
    }

    /** The server is older than httpgd 3.0.0; the client has disconnected. */
    public onVersionError(listener: (error: HttpgdVersionError) => void): void {
        this.versionListeners.add(listener);
    }

    private refuse(error: HttpgdVersionError): void {
        this.disconnect();
        for (const listener of this.versionListeners) {
            listener(error);
        }
    }

    /** Fetches the server's current plot IDs. Does not notify listeners: a
     * check must not trigger the refresh that asked for it. */
    public async listPlots(): Promise<HttpgdIdResponse[]> {
        if (!this.controller) {
            throw new Error('httpgd is not connected');
        }
        return plotIds(await this.json(this.url('/plots')));
    }

    public getPlots(): HttpgdIdResponse[] {
        return this.snapshot?.plots ?? [];
    }
    public getRenderers(): HttpgdRendererResponse[] {
        return this.renderers;
    }

    public async refreshState(): Promise<void> {
        await this.updateState(await this.json(this.url('/state')));
    }

    public async getPlot(request: HttpgdPlotRequest): Promise<HttpgdPlotResponse> {
        const url = this.url('/plot');
        for (const [name, value] of Object.entries(request) as [
            string,
            string | number | boolean | undefined,
        ][]) {
            if (value === undefined || value === false) {
                continue;
            }
            const parameter =
                name === 'width' || name === 'height' ? Math.round(Number(value)) : value;
            url.searchParams.set(name, String(parameter));
        }
        const response = await this.response(url);
        const header = (name: string) => {
            const value = response.headers[name];
            return Array.isArray(value) ? value[0] : value;
        };
        return {
            body: response.body,
            contentType: header('content-type'),
            renderer: header('x-httpgd-renderer'),
            storedSize: /\bno-store\b/i.test(header('cache-control') ?? ''),
        };
    }

    public async getPlotBytes(request: HttpgdPlotRequest): Promise<Buffer> {
        return (await this.getPlot(request)).body;
    }

    /** Retries quietly while R is busy (503). A plot that is already gone (404) counts as removed. */
    public async removePlot(request: { id: string }): Promise<void> {
        const url = this.url('/remove');
        url.searchParams.set('id', request.id);
        for (let attempt = 0; ; attempt++) {
            try {
                state(await this.json(url));
                break;
            } catch (error) {
                const status = httpgdStatus(error);
                if (status === 404) {
                    break;
                }
                if (status !== 503 || attempt >= this.removeRetryDelays.length) {
                    throw error;
                }
                await this.wait(this.removeRetryDelays[attempt]);
            }
        }
        await this.refreshPlots();
    }

    private wait(ms: number): Promise<void> {
        const signal = this.controller?.signal;
        return new Promise((resolve, reject) => {
            if (!signal || signal.aborted) {
                reject(new Error('httpgd client is disconnected'));
                return;
            }
            const done = () => {
                signal.removeEventListener('abort', aborted);
                resolve();
            };
            const aborted = () => {
                clearTimeout(timer);
                reject(new Error('httpgd client is disconnected'));
            };
            const timer = setTimeout(done, ms);
            signal.addEventListener('abort', aborted, { once: true });
        });
    }

    // httpgd 2.x answers `renderer=auto` with 404, which would read as vanished plots.
    private async checkVersion(): Promise<void> {
        let version: string | undefined;
        try {
            const value = await this.json(this.url('/info'));
            version =
                record(value) && typeof value.version === 'string' ? value.version : undefined;
        } catch (error) {
            // Only a version that /info names can rule a server out.
            if (httpgdStatus(error) === undefined && !(error instanceof SyntaxError)) {
                throw error;
            }
        }
        const major = /^httpgd (\d+)\./.exec(version ?? '')?.[1];
        if (major !== undefined && Number(major) < Number(HTTPGD_MIN_VERSION.split('.')[0])) {
            throw new HttpgdVersionError(version!);
        }
    }

    private url(path: string): URL {
        return new URL(path, this.base);
    }

    private async request(url: URL): Promise<Buffer> {
        return (await this.response(url)).body;
    }

    private async response(url: URL): Promise<HttpResponse> {
        const signal = this.controller?.signal;
        if (!signal || signal.aborted) {
            throw new Error('httpgd client is disconnected');
        }
        // Rendering and exports may be slow; preserve httpgd-js's lack of a
        // request timeout while still cancelling requests on disconnect.
        let response;
        try {
            response = await getHttpResponse(url, { headers: this.headers, signal });
        } catch (error) {
            if (
                !signal.aborted &&
                ['ECONNREFUSED', 'ECONNRESET'].includes(
                    (error as NodeJS.ErrnoException)?.code ?? '',
                )
            ) {
                this.unavailable = true;
                this.closeWebSocket();
                this.schedulePoll(this.retryInterval);
                for (const listener of this.unavailableListeners) {
                    listener();
                }
            }
            throw error;
        }
        if (response.status !== 200) {
            throw new HttpgdHttpError(response.status);
        }
        return response;
    }

    private async json(url: URL): Promise<unknown> {
        return JSON.parse((await this.request(url)).toString('utf8')) as unknown;
    }

    private async loadRenderers(): Promise<void> {
        await this.checkVersion();
        const value = await this.json(this.url('/renderers'));
        if (!record(value) || !Array.isArray(value.renderers)) {
            throw new Error('Invalid httpgd renderers');
        }
        this.renderers = value.renderers.map((renderer: unknown) => {
            if (
                !record(renderer) ||
                typeof renderer.id !== 'string' ||
                typeof renderer.name !== 'string' ||
                typeof renderer.ext !== 'string' ||
                typeof renderer.descr !== 'string'
            ) {
                throw new Error('Invalid httpgd renderer');
            }
            return {
                id: renderer.id,
                name: renderer.name,
                ext: renderer.ext,
                descr: renderer.descr,
            };
        });
        this.renderersLoaded = true;
    }

    private refreshPlots(): Promise<void> {
        this.refreshPending = true;
        if (!this.refreshTask) {
            this.refreshTask = this.drainPlots().finally(() => {
                this.refreshTask = undefined;
            });
        }
        return this.refreshTask;
    }

    private async drainPlots(): Promise<void> {
        while (this.refreshPending && this.controller) {
            this.refreshPending = false;
            const value = await this.json(this.url('/plots'));
            const plots = plotIds(value);
            this.snapshot = { state: state((value as Record<string, unknown>).state), plots };
            this.unavailable = false;
            // TODO: Revisit this notification boundary if httpgd and JGD viewer
            // updates are unified. Their transports remain separate for now.
            for (const listener of this.listeners) {
                listener(this.snapshot);
            }
        }
    }

    private async updateState(value: unknown): Promise<void> {
        const next = state(value);
        const previous = this.snapshot?.state;
        if (
            this.unavailable ||
            !previous ||
            previous.upid !== next.upid ||
            previous.hsize !== next.hsize ||
            previous.active !== next.active
        ) {
            await this.refreshPlots();
        }
    }

    private schedulePoll(delay = this.pollInterval): void {
        clearTimeout(this.pollTimer);
        if (this.controller && this.socket?.readyState !== 1) {
            this.pollTimer = setTimeout(() => {
                void this.poll();
            }, delay);
        }
    }

    private async poll(): Promise<void> {
        if (!this.controller || this.polling) {
            return;
        }
        this.polling = true;
        let delay = this.pollInterval;
        try {
            if (!this.renderersLoaded) {
                await this.loadRenderers();
            }
            await this.refreshState();
            if (!this.socket && Date.now() >= this.retryAt) {
                this.openWebSocket();
            }
        } catch (error) {
            if (error instanceof HttpgdVersionError) {
                this.refuse(error);
                return;
            }
            delay = this.retryInterval;
        } finally {
            this.polling = false;
            this.schedulePoll(delay);
        }
    }

    private openWebSocket(): void {
        if (!this.controller || this.socket) {
            return;
        }
        this.retryAt = Date.now() + this.retryInterval;
        const url = this.url('/');
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const token = this.headers['X-HTTPGD-TOKEN'];
        if (token) {
            url.searchParams.set('token', token);
        }
        try {
            const socket = new WebSocket(url);
            this.socket = socket;
            const fallback = () => {
                if (this.socket !== socket) {
                    return;
                }
                this.closeWebSocket();
                this.schedulePoll();
            };
            this.socketTimer = setTimeout(fallback, this.webSocketTimeout);
            socket.onopen = () => {
                clearTimeout(this.socketTimer);
                clearTimeout(this.pollTimer);
                // Resync after every connection: changes during reconnect may have been missed.
                void this.refreshPlots().catch(fallback);
            };
            socket.onmessage = (event) => {
                if (typeof event.data !== 'string') {
                    return;
                }
                try {
                    void this.updateState(JSON.parse(event.data) as unknown).catch(fallback);
                } catch {
                    fallback();
                }
            };
            socket.onclose = fallback;
            socket.onerror = fallback;
        } catch {
            this.schedulePoll();
        }
    }

    private closeWebSocket(): void {
        clearTimeout(this.socketTimer);
        const socket = this.socket;
        this.socket = undefined;
        if (socket) {
            socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
            socket.close();
        }
    }
}
