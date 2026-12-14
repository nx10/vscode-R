import { acquireVsCodeApi, ResizeMessage, InMessage, PreviewPlotLayout } from '../webviewMessages';
import { initializeViewerSession } from '../../viewerSession';
const vscode = acquireVsCodeApi() as { postMessage: (msg: any) => void };
initializeViewerSession(vscode);

// globals
let oldHeight = -1;
let oldWidth = -1;
let oldDpr = -1;

const handler = document.querySelector('#handler') as HTMLDivElement;
const largePlotDiv = document.querySelector('#largePlot') as HTMLDivElement;
const cssLink = document.querySelector('link.overwrites') as HTMLLinkElement;
const smallPlotDiv = document.querySelector('#smallPlots') as HTMLDivElement;

function getSmallPlots(): HTMLAnchorElement[] {
    const smallPlots: HTMLAnchorElement[] = [];
    document.querySelectorAll('a.focusPlot').forEach((elm) => {
        smallPlots.push(elm as HTMLAnchorElement);
    });
    return smallPlots;
}

let isHandlerDragging = false;
let dragStartY = 0;
let dragStartHeight = 0;

let isFullWindow = false;

function postResizeMessage(userTriggered: boolean = false) {
    // The plot fills the content box, so PNGs map 1:1 to device pixels.
    const style = getComputedStyle(largePlotDiv);
    const paddingX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const paddingY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const newHeight = Math.max(1, largePlotDiv.clientHeight - paddingY);
    const newWidth = Math.max(
        1,
        (isFullWindow ? window.innerWidth : largePlotDiv.clientWidth) - paddingX,
    );
    const newDpr = window.devicePixelRatio || 1;
    if (userTriggered || newHeight !== oldHeight || newWidth !== oldWidth || newDpr !== oldDpr) {
        const msg: ResizeMessage = {
            message: 'resize',
            height: newHeight,
            width: newWidth,
            dpr: newDpr,
            userTriggered: userTriggered,
        };
        vscode.postMessage(msg);
        oldHeight = newHeight;
        oldWidth = newWidth;
        oldDpr = newDpr;
    }
}

// Browser zoom and moving to another screen change devicePixelRatio.
let dprQuery: MediaQueryList | undefined;
function watchDpr(): void {
    dprQuery?.removeEventListener('change', onDprChange);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener('change', onDprChange);
}
function onDprChange(): void {
    watchDpr();
    postResizeMessage(true);
}
watchDpr();

window.addEventListener('message', (ev: MessageEvent<InMessage>) => {
    const msg = ev.data;
    if (msg.message === 'updatePlot') {
        updatePlot(String(msg.plotId), msg.html);
    } else if (msg.message === 'focusPlot') {
        focusPlot(String(msg.plotId));
    } else if (msg.message === 'toggleStyle') {
        toggleStyle(msg.useOverwrites);
    } else if (msg.message === 'hidePlot') {
        hidePlot(msg.plotId);
    } else if (msg.message === 'addPlot') {
        addPlot(msg.html);
    } else if (msg.message === 'togglePreviewPlotLayout') {
        togglePreviewPlotLayout(msg.style);
    } else if (msg.message === 'toggleFullWindow') {
        toggleFullWindowMode(msg.useFullWindow);
    }
});

function addPlot(html: string) {
    const wrapper = document.createElement('div');
    wrapper.classList.add('wrapper');
    wrapper.innerHTML = html;
    smallPlotDiv.appendChild(wrapper);
}

function focusPlot(plotId: string): void {
    const smallPlots = getSmallPlots();

    const ind = findIndex(plotId, smallPlots);
    if (ind < 0) {
        return;
    }

    for (const elm of smallPlots) {
        elm.classList.remove('active');
    }

    const smallPlot = smallPlots[ind];

    smallPlot.classList.add('active');

    largePlotDiv.innerHTML = smallPlot.innerHTML;
}

function updatePlot(plotId: string, html: string): void {
    const smallPlots = getSmallPlots();

    const ind = findIndex(plotId, smallPlots);
    if (ind < 0) {
        return;
    }

    smallPlots[ind].innerHTML = html;

    if (smallPlots[ind].classList.contains('active')) {
        largePlotDiv.innerHTML = html;
    }
}

function hidePlot(plotId: string): void {
    const smallPlots = getSmallPlots();

    const ind = findIndex(plotId, smallPlots);
    if (ind < 0) {
        return;
    }

    if (smallPlots[ind].classList.contains('active')) {
        largePlotDiv.innerHTML = '';
    }

    smallPlots[ind].parentElement?.remove();
}

function findIndex(plotId: string, smallPlots?: Element[]): number {
    smallPlots ||= getSmallPlots();
    const ind = smallPlots.findIndex((elm) => elm.getAttribute('plotId') === String(plotId));
    if (ind < 0) {
        console.warn(`plotId not found: ${plotId}`);
    }
    return ind;
}

function toggleStyle(useOverwrites: boolean): void {
    cssLink.disabled = !useOverwrites;
}

function togglePreviewPlotLayout(newStyle: PreviewPlotLayout): void {
    smallPlotDiv.classList.remove('multirow', 'scroll', 'hidden');
    smallPlotDiv.classList.add(newStyle);
}

function toggleFullWindowMode(useFullWindow: boolean): void {
    isFullWindow = useFullWindow;
    if (useFullWindow) {
        document.body.classList.add('fullWindow');
        window.scrollTo(0, 0);
    } else {
        document.body.classList.remove('fullWindow');
    }
    postResizeMessage(true);
}

////
// On window load
////

window.onload = () => {
    postResizeMessage(true);
};

////
// Resize bar
////

document.addEventListener('mousedown', (e) => {
    // If mousedown event is fired from .handler, toggle flag to true
    if (!isFullWindow && e.target === handler) {
        isHandlerDragging = true;
        dragStartY = e.clientY;
        dragStartHeight = largePlotDiv.clientHeight;
        handler.classList.add('dragging');
        document.body.style.cursor = 'ns-resize';
    }
});

document.addEventListener('mousemove', (e) => {
    // Don't do anything if dragging flag is false
    if (isFullWindow || !isHandlerDragging) {
        return false;
    }

    // Arbitrary minimum width set on box A, otherwise its inner content will collapse to width of 0
    const largePlotMinHeight = 60;

    // Resize large plot
    const newHeight = Math.max(largePlotMinHeight, dragStartHeight + e.clientY - dragStartY);
    const newHeightString = `${newHeight}px`;

    if (largePlotDiv.style.height !== newHeightString) {
        largePlotDiv.style.height = newHeightString;
        postResizeMessage();
    }
});

window.onresize = () => postResizeMessage();

document.addEventListener('mouseup', () => {
    // Turn off dragging flag when user mouse is up
    if (isHandlerDragging) {
        postResizeMessage(true);
        document.body.style.cursor = '';
    }
    handler.classList.remove('dragging');
    isHandlerDragging = false;
});
