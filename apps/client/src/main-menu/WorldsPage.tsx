import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../app/store";
import { Thumbnail } from "../app/Thumbnail";
import { api, type Release, type Work } from "../net/api";
import { currentWorld } from "../session/openWorld";
import { priceLabel, WorkArt } from "./CatalogPage";
import { CreateSessionDialog } from "./CreateSessionDialog";
import { refreshOwned, useCatalog } from "./catalogStore";
import styles from "./MainMenu.module.css";
import m from "./Market.module.css";
import { useMainMenu } from "./store";

/** マーケットにあるワールドから、セッションのルートワールドを選ぶ（ADR 0066） */
export function WorldsPage() {
  const client = useApp((s) => s.client);
  const session = useApp((s) => s.session);
  const me = useApp((s) => s.me);
  const status = useApp((s) => s.status);
  const { queries, selected, pendingSession, sessionError } = useMainMenu();
  const [works, setWorks] = useState<Work[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** セッションを作るモーダルで使うワールド */
  const [creating, setCreating] = useState<{ releaseId: string; name: string } | null>(null);
  const waiting = useRef(false);
  /** マーケットにあるワールドの一覧か、自分のワールド（登録していない非公開のものも含む）の一覧か */
  const [view, setView] = useState<"market" | "mine">("market");

  const owned = useCatalog((c) => c.owned);
  const ownedReady = useCatalog((c) => c.ownedLoaded || c.ownedError !== null);
  const loadSeq = useRef(0);
  const reload = useCallback(() => {
    const seq = ++loadSeq.current;
    setLoadError(null);
    (view === "mine" ? myWorlds() : marketWorlds()).then(
      (list) => {
        if (seq !== loadSeq.current) return;
        setWorks(list);
        setLoaded(true);
      },
      (e: Error) => {
        if (seq !== loadSeq.current) return;
        setLoadError(e.message);
        setLoaded(true);
      },
    );
  }, [view]);
  useEffect(() => reload(), [reload]);
  // 所持一覧が読めるまで鍵の状態が決まらない。つながっていないときは、待たずに出す
  const ready = loaded && (ownedReady || status !== "online");
  useEffect(
    () =>
      client.on((msg) => {
        if (!waiting.current) return;
        if (msg.t === "error") {
          waiting.current = false;
          setActionError(msg.message);
        } else if (msg.t === "session") {
          waiting.current = false;
        }
      }),
    [client],
  );

  // マーケットで有料なら、作者か入手した人だけが開ける（無料はだれでも）
  const ownedIds = new Set(owned.map((item) => item.workId));
  const worlds = works.map((w) => ({
    ...w,
    unlocked: !w.market?.price || w.owner === me?.id || ownedIds.has(w.id),
  }));
  const query = queries.worlds.trim().toLocaleLowerCase();
  const list = worlds.filter((w) =>
    `${w.name} ${w.ownerName ?? ""} ${w.repoName ?? ""}`.toLocaleLowerCase().includes(query),
  );
  // 選んだワールドは、詳細のページで出す（検索で一覧から外れても、詳細は残す）
  const chosen = worlds.find((w) => w.id === selected.worlds);
  const backToList = () => useMainMenu.getState().select("worlds", undefined);
  // マーケットから選ばれたワールドが自分のワールドに無ければ、マーケットの一覧へ戻す
  useEffect(() => {
    if (
      view === "mine" &&
      loaded &&
      selected.worlds &&
      !works.some((w) => w.id === selected.worlds)
    )
      setView("market");
  }, [view, loaded, selected.worlds, works]);
  const open = currentWorld(session?.placements ?? []);

  const shownError = session ? actionError : (actionError ?? sessionError);
  // 自分のワールドは最新のリリースを、マーケットのワールドは公開中の版を開く
  const releaseOf = (w: Work) => (view === "mine" ? w.latest : w.market?.release) ?? null;
  const choose = (next: "market" | "mine") => {
    if (next === view) return;
    setView(next);
    setLoaded(false);
    setWorks([]);
  };
  const changeWorld = (releaseId: string) => {
    setActionError(null);
    waiting.current = true;
    client.send({ t: "session.openWorld", releaseId });
  };

  if (chosen)
    return (
      <>
        <button type="button" className={styles.backLink} onClick={backToList}>
          ← ワールドの一覧へ戻る
        </button>
        {session?.worldChange && (
          <p className={styles.notice} role="status">
            {`${session.worldChange.byName} が、ワールドを「${session.worldChange.worldName}」に変えるところです。`}
          </p>
        )}
        {shownError && (
          <p role="alert" className={styles.error}>
            {shownError}
          </p>
        )}
        <div className={styles.detailPage}>
          <WorldDetail
            work={chosen}
            release={releaseOf(chosen)}
            mine={view === "mine"}
            inSession={!!session}
            opened={
              releaseOf(chosen)?.id !== undefined && open?.releaseId === releaseOf(chosen)?.id
            }
            changing={session?.worldChange?.releaseId === releaseOf(chosen)?.id}
            canUse={chosen.perms.use || chosen.owner === me?.id}
            locked={!chosen.unlocked}
            offline={status !== "online"}
            pending={pendingSession}
            onChange={() => {
              const releaseId = releaseOf(chosen)?.id;
              if (releaseId) changeWorld(releaseId);
            }}
            onCreate={() => {
              const releaseId = releaseOf(chosen)?.id;
              if (releaseId) setCreating({ releaseId, name: chosen.name });
            }}
          />
        </div>
        {creating && <CreateSessionDialog world={creating} onClose={() => setCreating(null)} />}
      </>
    );

  return (
    <>
      {view === "mine" && (
        <button type="button" className={styles.backLink} onClick={() => choose("market")}>
          ← マーケットのワールドへ戻る
        </button>
      )}
      {/* 「ワールド」の見出しはタイトルバーと重なるので、自分のワールドのときだけ出す */}
      {view === "mine" && (
        <div className={styles.pageHeader}>
          <div>
            <h1>自分のワールド</h1>
            <p className={styles.muted}>
              自分が作ったワールドです。マーケットに出していない非公開のワールドは、ここだけに出て、自分だけが開けます。
              {session
                ? " 変える前に、セッションの全員へ3秒のカウントダウンが出ます。"
                : " 選んだワールドで、新しいセッションを開けます。"}
            </p>
          </div>
        </div>
      )}
      {session?.worldChange && (
        <p className={styles.notice} role="status">
          {`${session.worldChange.byName} が、ワールドを「${session.worldChange.worldName}」に変えるところです。`}
        </p>
      )}
      <div
        className={`${styles.toolbar} ${view === "market" && !session?.worldChange ? styles.toolbarTop : styles.toolbarWrap}`}
      >
        <input
          aria-label="ワールドを検索"
          placeholder="ワールド名・作者で検索"
          value={queries.worlds}
          onChange={(e) => useMainMenu.getState().setQuery("worlds", e.target.value)}
        />
        <button
          className={styles.button}
          type="button"
          onClick={() => {
            reload();
            void refreshOwned();
          }}
        >
          更新
        </button>
        {view === "market" && (
          <>
            <button className={styles.button} type="button" onClick={() => choose("mine")}>
              自分のワールド
            </button>
            <button className={styles.button} type="button" onClick={() => openMarket()}>
              マーケットで探す
            </button>
          </>
        )}
      </div>
      {loadError && (
        <p role="alert" className={styles.error}>
          {loadError}
        </p>
      )}
      {status !== "online" && (
        <p role="status" className={styles.notice}>
          接続を確認しています。表示内容は最後に受け取ったものです。
        </p>
      )}
      {shownError && (
        <p role="alert" className={styles.error}>
          {shownError}
        </p>
      )}
      {!ready ? (
        <p role="status">ワールドを読み込んでいます…</p>
      ) : (
        <div>
          <div className={styles.list}>
            {list.length === 0 && (
              <p className={styles.empty}>
                {query
                  ? "検索に一致するワールドはありません。"
                  : view === "mine"
                    ? "リリースした自分のワールドはまだありません。プロジェクトでワールドをリリースすると、ここに出ます。"
                    : "マーケットにワールドはまだありません。"}
              </p>
            )}
            <div className={m.grid}>
              {list.map((w) => {
                const release = releaseOf(w);
                const opened = !!release && open?.releaseId === release.id;
                const pending = !!release && session?.worldChange?.releaseId === release.id;
                const price = w.market?.price ?? 0;
                return (
                  <button
                    type="button"
                    key={w.id}
                    className={m.card}
                    aria-label={w.name}
                    onClick={() => useMainMenu.getState().select("worlds", w.id)}
                  >
                    <span className={m.cardArt} data-kind="world">
                      <WorkArt work={w} size={40} />
                      <span className={m.kindTag}>
                        {opened
                          ? "開いています"
                          : pending
                            ? "まもなく変わります"
                            : view === "mine" && !w.market
                              ? "非公開"
                              : "ワールド"}
                      </span>
                      {view === "market" && w.unlocked && price > 0 && w.owner !== me?.id && (
                        <span className={m.ownedTag}>✓ 入手済み</span>
                      )}
                    </span>
                    <span className={m.cardCopy}>
                      <b>{w.name}</b>
                      <span className={m.author}>
                        {w.ownerName ?? "作者"}
                        {release ? ` · v${release.version}` : ""}
                      </span>
                      <span
                        className={m.price}
                        data-free={(!!w.market && price === 0) || undefined}
                      >
                        {!w.unlocked && <LockIcon />}{" "}
                        {w.market
                          ? view === "mine"
                            ? `マーケット · ${priceLabel(price)}`
                            : priceLabel(price)
                          : "自分だけ"}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function WorldDetail({
  work,
  release,
  mine,
  inSession,
  opened,
  changing,
  canUse,
  locked,
  offline,
  pending,
  onChange,
  onCreate,
}: {
  work: Work;
  /** 開く版。自分のワールドは最新のリリース、マーケットのワールドは公開中の版 */
  release: Release | null;
  /** 自分のワールドの一覧から選んだ */
  mine: boolean;
  inSession: boolean;
  opened: boolean;
  changing: boolean;
  canUse: boolean;
  /** マーケットで有料で、まだ入手していない */
  locked: boolean;
  offline: boolean;
  pending: boolean;
  onChange(): void;
  onCreate(): void;
}) {
  const releaseId = release?.id;
  return (
    <aside className={styles.detail} aria-label="ワールドの詳細">
      {work.thumbnail && (
        <div className={`${styles.itemArt} ${styles.itemArtImage}`}>
          <Thumbnail id={work.thumbnail} name={work.name} />
        </div>
      )}
      <span className={styles.eyebrow}>
        {mine && !work.market ? "非公開のワールド" : "ワールド"}
      </span>
      <h2>{work.name}</h2>
      <p className={styles.muted}>
        {work.ownerName ?? "作者"} / {work.repoName}
        {release ? ` · v${release.version}` : ""}
      </p>
      {!canUse && <p className={styles.muted}>利用の権限がありません。</p>}
      {canUse && locked ? (
        <>
          <p className={styles.notice}>
            <LockIcon /> 有料のワールドです（{priceLabel(work.market?.price ?? 0)}
            ）。マーケットで購入すると開けます。
          </p>
          <button type="button" className={styles.primary} onClick={() => openMarket(work.id)}>
            マーケットで購入する
          </button>
        </>
      ) : (
        <div className={styles.detailActions}>
          {inSession &&
            (opened ? (
              <p>このワールドを開いています。</p>
            ) : (
              <button
                type="button"
                className={styles.primary}
                disabled={!releaseId || !canUse || offline || pending || changing}
                title={canUse ? "3秒後に、セッションの全員のワールドが変わります" : undefined}
                onClick={onChange}
              >
                {changing ? "まもなく変わります" : "このワールドに変える"}
              </button>
            ))}
          <button
            type="button"
            className={inSession ? styles.button : styles.primary}
            aria-haspopup="dialog"
            disabled={!releaseId || !canUse || offline || pending}
            title={canUse ? "このワールドで、新しいセッションを作ります" : undefined}
            onClick={onCreate}
          >
            このワールドで新しいセッションを作る
          </button>
        </div>
      )}
    </aside>
  );
}

/** マーケットに登録されたワールドを、すべて読む（一覧は数十件ずつ返る） */
async function marketWorlds(): Promise<Work[]> {
  const all: Work[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await api.market("", offset, undefined, [], "world");
    all.push(...page.items);
    offset = page.nextOffset;
  }
  return all;
}

/** 自分がリリースしたワールドを、マーケットに出しているかに関わらず、すべて読む */
async function myWorlds(): Promise<Work[]> {
  const mine = await api.myMarket();
  return [...mine.listed, ...mine.unlisted].filter((w) => w.outputKind === "world" && w.latest);
}

/** マーケットを、ワールドだけの表示で開く。workId を渡すと、その作品を選ぶ */
function openMarket(workId?: string) {
  const menu = useMainMenu.getState();
  useCatalog.setState({ marketKind: "world", marketTags: [] });
  menu.setQuery("market", "");
  menu.select("market", workId);
  menu.selectPage("market");
}

function LockIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      role="img"
      aria-label="鍵"
      style={{ verticalAlign: "-2px" }}
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}
