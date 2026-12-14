import { HttpgdPlotId } from './httpgdClient';
import { HttpgdPlotReference } from './httpgdDevices';
import * as vscode from 'vscode';
import { HttpgdManager } from './httpgdViewer';
import type { ViewerSessionSource } from '../viewerSession';
import { PreviewPlotLayout } from './webviewMessages';

export type HttpgdPlotKind = 'svg' | 'png';

export interface HttpgdPlot<T> {
    // unique ID for this plot (w.r.t. this connection/device)
    id: HttpgdPlotId;

    // svg: SVG markup. png: base64 PNG at device pixels.
    kind: HttpgdPlotKind;
    data: T;

    // View size in CSS pixels, zoom and devicePixelRatio of the request
    height: number;
    width: number;
    zoom: number;
    dpr: number;

    // The drawing is not at the size above: httpgd answered with the stored size
    // while R was busy, or the server was unreachable. Render again.
    storedSize?: boolean;
}

/** Received images persist independently of device servers; credentials remain in SecretStorage. */
export interface HttpgdHistoryState {
    source?: ViewerSessionSource;
    plots: Array<HttpgdPlot<string> & { reference: HttpgdPlotReference }>;
}

export interface HttpgdSelectionState {
    activePlot?: string;
    hiddenPlots: string[];
}

export interface HttpgdViewerOptions {
    historyId?: string;
    history?: HttpgdHistoryState;
    selection?: HttpgdSelectionState;
    connections?: Array<{ origin: string; token?: string }>;
    plotOrder?: HttpgdPlotReference[];
    restoring?: boolean;
    parent: HttpgdManager;
    token?: string;
    preserveFocus?: boolean;
    viewColumn?: vscode.ViewColumn;
    htmlRoot: string;
    stripStyles?: boolean;
    fullWindow?: boolean;
    previewPlotLayout?: PreviewPlotLayout;
    resizeTimeoutLength?: number;
    refreshTimeoutLength?: number;
    source?: ViewerSessionSource;
}
