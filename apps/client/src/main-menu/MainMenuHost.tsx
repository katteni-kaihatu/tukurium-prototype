import { useEffect, useLayoutEffect, useRef } from "react";
import { useApp } from "../app/store";
import { PanelLayer, type PanelSpec, panelViewportInsets } from "../panels/PanelLayer";
import { LibraryPanel } from "../workspace/LibraryPanel";
import { AccountPanel } from "./AccountPanel";
import { CatalogPage } from "./CatalogPage";
import { useCatalogConnection } from "./catalogStore";
import { FriendsPage } from "./FriendsPage";
import { HomeHub } from "./HomeHub";
import styles from "./MainMenu.module.css";
import { OwnedItemsPage } from "./OwnedItemsPage";
import { ProjectBrowser } from "./ProjectBrowser";
import { SessionsPage } from "./SessionsPage";
import { StatusPanel } from "./StatusPanel";
import { useSessionLifecycle } from "./sessionActions";
import { useSocialConnection } from "./socialStore";
import { isMenuPage, isPageWindow, TOOL_WINDOWS, type ToolWindow, useMainMenu } from "./store";
import { WorldsPage } from "./WorldsPage";

/**
 * 独立したウィンドウを同じ層で扱い、前後関係・位置・入力中の内容を保つ。
 * メニューの項目のウィンドウは、最大化してページにもできる（一度に 1 つだけ）。
 */
export function MainMenuHost() {
  useSessionLifecycle();
  useCatalogConnection();
  useSocialConnection();
  const { windows, engine, open, focusRequest } = useMainMenu();
  useEffect(() => {
    const id = focusRequest?.id;
    if (!id || !useMainMenu.getState().windows[id].open) return;
    if (document.pointerLockElement) document.exitPointerLock();
    engine?.controller.clearInput();
    document
      .querySelector<HTMLElement>(`[data-tool-window="${id}"]`)
      ?.closest<HTMLElement>('[role="dialog"]')
      ?.focus();
  }, [focusRequest, engine]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("[data-workspace-popover]")) return;
      const id = useMainMenu.getState().activeWindow;
      if (!id) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (id) useMainMenu.getState().close(id);
      document.querySelector<HTMLButtonElement>(`[data-window-button="${id}"]`)?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);
  const insets = panelViewportInsets();
  const panels: PanelSpec[] = TOOL_WINDOWS.map(([id, title], index) => ({
    id: `tool-${id}`,
    title,
    containKeys: true,
    hidden: !windows[id].open,
    initial: {
      x: insets.left + index * 20,
      y: insets.top + index * 10,
      width:
        id === "status" || id === "account"
          ? 600
          : id === "friends"
            ? 720
            : id === "projects" || id === "market"
              ? 1080
              : 920,
      height:
        id === "status" || id === "account"
          ? undefined
          : id === "items"
            ? 740
            : id === "projects" || id === "market"
              ? 720
              : 620,
    },
    maximized: windows[id].maximized,
    onToggleMaximize: isPageWindow(id)
      ? () => {
          const menu = useMainMenu.getState();
          if (menu.windows[id].maximized) menu.restore(id);
          else menu.maximize(id);
        }
      : undefined,
    recallKey: windows[id].recall,
    focusKey: windows[id].focus,
    onActivate: () => useMainMenu.getState().activate(id),
    onClose: () => useMainMenu.getState().close(id),
    render: () => (windows[id].focus > 0 ? <ToolContent id={id} /> : null),
  }));
  return <PanelLayer engine={engine} panels={panels} />;
}

function ToolContent({ id }: { id: ToolWindow }) {
  const owner = useApp((s) => s.me?.id);
  const session = useApp((s) => s.session);
  const visible = useMainMenu((s) => s.windows[id].open);
  const path = useMainMenu((s) => s.projectPath);
  const projectHome = id === "projects" && (path === null || path.startsWith("/u/"));
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (isMenuPage(id) && content.current)
      content.current.scrollTop = useMainMenu.getState().scroll[id] ?? 0;
  }, [id]);
  if (id === "status")
    return (
      <div className={styles.menu} data-tool-window={id}>
        <StatusPanel key={owner} active={visible} />
      </div>
    );
  if (id === "account")
    return (
      <div className={styles.menu} data-tool-window={id}>
        <AccountPanel key={owner} />
      </div>
    );
  return (
    <div className={styles.menu} data-tool-window={id}>
      {id === "home" && (
        <div className={styles.windowContext}>
          <span>{session?.name ?? "セッション未参加"}</span>
          <button type="button" onClick={() => useMainMenu.getState().showProject("/workspaces")}>
            制作を始める
          </button>
        </div>
      )}
      <div
        className={projectHome ? `${styles.content} ${styles.contentBare}` : styles.content}
        ref={content}
        onScroll={(event) => {
          if (isMenuPage(id))
            useMainMenu.setState((s) => ({
              scroll: { ...s.scroll, [id]: event.currentTarget.scrollTop },
            }));
        }}
      >
        {id === "home" ? (
          <HomeHub key={owner} active={visible} />
        ) : id === "friends" ? (
          <FriendsPage key={owner} active={visible} />
        ) : id === "items" ? (
          <OwnedItemsPage />
        ) : id === "market" ? (
          <CatalogPage key={owner} active={visible} />
        ) : id === "sessions" ? (
          <SessionsPage />
        ) : id === "worlds" ? (
          <WorldsPage />
        ) : id === "library" ? (
          <>
            <div className={styles.pageHeader}>
              <div>
                <h1>ライブラリ</h1>
                <p className={styles.muted}>リリースを、制作やセッションで使う。</p>
              </div>
            </div>
            <LibraryPanel active={visible} />
          </>
        ) : (
          <ProjectBrowser
            key={owner}
            path={id === "workspaces" ? "/workspaces" : (path ?? "/u/me")}
          />
        )}
      </div>
    </div>
  );
}
