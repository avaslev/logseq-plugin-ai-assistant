import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  animatePanelIn,
  animatePanelOut,
  applyPanelGeometry,
  getPanelWidth,
  hidePanelFrame,
  onPanelToggle,
  PANEL_OPEN_DELAY_MS,
  PANEL_SLIDE_MS,
  persistPanelWidth,
  preparePanelFrame,
  resizePanel,
} from "../panel";
import {
  closeRightSidebar,
  getParentWindow,
  isRightSidebarOpen,
  onRightSidebarChange,
  whenRightSidebarClosed,
} from "../sidebar";
import { syncThemeVars } from "../theme";

export type PanelPhase = "closed" | "waiting" | "opening" | "open" | "closing";

interface PanelCallbacks {
  onOpened?: () => void;
  onClosed?: () => void;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

export function useAssistantPanel(callbacks: PanelCallbacks = {}) {
  const [phase, setPhase] = useState<PanelPhase>("closed");
  const phaseRef = useRef<PanelPhase>("closed");
  const mountedRef = useRef(true);
  const opRef = useRef(0);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const setPhaseSafe = (next: PanelPhase): void => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  };

  const open = useCallback(async () => {
    if (phaseRef.current !== "closed") return;
    const op = ++opRef.current;
    syncThemeVars();

    if (isRightSidebarOpen()) {
      setPhaseSafe("waiting");
      closeRightSidebar();
      await whenRightSidebarClosed();
      if (
        !mountedRef.current ||
        op !== opRef.current ||
        (phaseRef.current as PanelPhase) !== "waiting"
      ) {
        return;
      }
      if (isRightSidebarOpen()) {
        // The sidebar did not close in time; do not cover it.
        setPhaseSafe("closed");
        return;
      }
    }

    setPhaseSafe("opening");
    preparePanelFrame();
    await delay(PANEL_OPEN_DELAY_MS);
    if (
      !mountedRef.current ||
      op !== opRef.current ||
      (phaseRef.current as PanelPhase) !== "opening"
    ) {
      return;
    }
    animatePanelIn();
    await delay(PANEL_SLIDE_MS);
    if (!mountedRef.current || op !== opRef.current) return;
    if ((phaseRef.current as PanelPhase) !== "opening") return;
    setPhaseSafe("open");
    callbacksRef.current.onOpened?.();
  }, []);

  const close = useCallback(async () => {
    const current = phaseRef.current;
    if (current === "closed" || current === "closing") return;
    opRef.current += 1;
    if (current === "waiting") {
      setPhaseSafe("closed");
      return;
    }
    setPhaseSafe("closing");
    await animatePanelOut();
    if (!mountedRef.current || phaseRef.current !== "closing") return;
    hidePanelFrame();
    setPhaseSafe("closed");
    callbacksRef.current.onClosed?.();
  }, []);

  const toggle = useCallback(() => {
    const current = phaseRef.current;
    if (current === "closed") void open();
    else if (current === "open" || current === "opening") void close();
    else if (current === "waiting") {
      opRef.current += 1;
      setPhaseSafe("closed");
    }
  }, [open, close]);

  // Drag the left edge of the drawer. Listeners live on both documents so the
  // drag keeps working when the pointer leaves the plugin iframe.
  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (phaseRef.current !== "open" && phaseRef.current !== "opening") return;
      event.preventDefault();
      const handle = event.currentTarget;
      const startX = event.screenX;
      const startWidth = getPanelWidth();
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // pointer capture is optional
      }

      const documents: Document[] = [document];
      const parent = getParentWindow();
      if (parent?.document && parent.document !== document) {
        documents.push(parent.document);
      }
      const bodies = documents
        .map((doc) => doc.body)
        .filter((body): body is HTMLElement => Boolean(body))
        .map((body) => ({
          body,
          userSelect: body.style.userSelect,
          cursor: body.style.cursor,
        }));

      for (const { body } of bodies) {
        body.style.userSelect = "none";
        body.style.cursor = "col-resize";
      }

      let finished = false;
      const onMove = (moveEvent: PointerEvent) => {
        moveEvent.preventDefault();
        resizePanel(startWidth + (startX - moveEvent.screenX));
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        for (const doc of documents) {
          doc.removeEventListener("pointermove", onMove, true);
          doc.removeEventListener("pointerup", finish, true);
          doc.removeEventListener("pointercancel", finish, true);
          doc.removeEventListener("blur", finish, true);
        }
        try {
          handle.releasePointerCapture(event.pointerId);
        } catch {
          // the capture may already be released
        }
        for (const item of bodies) {
          item.body.style.userSelect = item.userSelect;
          item.body.style.cursor = item.cursor;
        }
        persistPanelWidth(getPanelWidth());
      };

      for (const doc of documents) {
        doc.addEventListener("pointermove", onMove, true);
        doc.addEventListener("pointerup", finish, true);
        doc.addEventListener("pointercancel", finish, true);
        doc.addEventListener("blur", finish, true);
      }
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => onPanelToggle(toggle), [toggle]);

  // Opening the native sidebar always wins: the assistant slides away.
  useEffect(
    () =>
      onRightSidebarChange(() => {
        if (!isRightSidebarOpen()) return;
        const current = phaseRef.current;
        if (
          current === "open" ||
          current === "opening" ||
          current === "waiting"
        ) {
          void close();
        }
      }),
    [close]
  );

  useEffect(() => {
    const onResize = () => {
      syncThemeVars();
      if (phaseRef.current === "open" || phaseRef.current === "opening") {
        applyPanelGeometry();
      }
    };
    let resizeTarget: Window = window;
    try {
      resizeTarget = getParentWindow() ?? window;
    } catch {
      // keep the iframe window
    }
    resizeTarget.addEventListener("resize", onResize);
    return () => resizeTarget.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    syncThemeVars();
    const offs: Array<() => void> = [];
    try {
      const off = window.logseq.App.onThemeChanged(() => syncThemeVars());
      if (typeof off === "function") offs.push(off);
    } catch {
      // older Logseq builds
    }
    try {
      const off = window.logseq.App.onThemeModeChanged(() =>
        syncThemeVars()
      );
      if (typeof off === "function") offs.push(off);
    } catch {
      // older Logseq builds
    }
    const timer = window.setInterval(() => {
      if (phaseRef.current !== "closed") syncThemeVars();
    }, 2000);
    return () => {
      offs.forEach((off) => off());
      window.clearInterval(timer);
    };
  }, []);

  return {
    phase,
    isOpen: phase === "open" || phase === "opening",
    open,
    close,
    toggle,
    startResize,
  };
}
