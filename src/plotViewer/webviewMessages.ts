export interface VsCode {
    postMessage: (msg: OutMessage) => void;
    setState: (state: string) => void;
}
/**
 * Function declared by VS Code in Webview
 */
export const acquireVsCodeApi: () => VsCode =
    (globalThis as { acquireVsCodeApi?: () => VsCode }).acquireVsCodeApi || (() => ({}) as VsCode);

export interface IMessage {
    message: string;
}

export interface ResizeMessage extends IMessage {
    message: 'resize';
    // Plot area in CSS pixels
    height: number;
    width: number;
    dpr: number;
    userTriggered: boolean;
}
export interface LogMessage extends IMessage {
    message: 'log';
    body: any;
}

export type OutMessage = ResizeMessage | LogMessage;

export interface UpdatePlotMessage extends IMessage {
    message: 'updatePlot';
    html: string;
    plotId: string;
}

export interface FocusPlotMessage extends IMessage {
    message: 'focusPlot';
    plotId: string;
}

export interface ToggleStyleMessage extends IMessage {
    message: 'toggleStyle';
    useOverwrites: boolean;
}

export interface ToggleFullWindowMessage extends IMessage {
    message: 'toggleFullWindow';
    useFullWindow: boolean;
}

export type PreviewPlotLayout = 'multirow' | 'scroll' | 'hidden';
export interface PreviewPlotLayoutMessage extends IMessage {
    message: 'togglePreviewPlotLayout';
    style: PreviewPlotLayout;
}

export interface HidePlotMessage extends IMessage {
    message: 'hidePlot';
    plotId: string;
}

export interface AddPlotMessage extends IMessage {
    message: 'addPlot';
    html: string;
}

export type InMessage =
    | UpdatePlotMessage
    | FocusPlotMessage
    | ToggleStyleMessage
    | HidePlotMessage
    | AddPlotMessage
    | PreviewPlotLayoutMessage
    | ToggleFullWindowMessage;
